//! Tenant-DB profile/permission reads for the guard — Node
//! `CentralSessionAuthGuard` + `loadEffectivePermissions` DB legs
//! (main `69d487c`), via `with_tenant` (RLS GUC + tenant predicate).
//!
//! Table/column names follow the Prisma-model naming the other
//! Rust modules already use (`"CustomerProfile"`, camelCase
//! columns); verify against live DDL at the golden pass — the
//! guard logic does not depend on the spelling.

use std::future::Future;
use std::pin::Pin;

use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::Value;
use sqlx::Row;
use uuid::Uuid;

use super::errors::GuardError;
use super::permissions::{
    EffectivePermissionsInput, compute_effective_permissions, role_default_permissions,
};

/// Tenant `UserProfile` row fields the guard consumes.
#[derive(Debug, Clone)]
pub struct UserProfileRow {
    /// Profile id (= request userId; customer profile shares it).
    pub id: String,
    /// Account status; only `active` passes.
    pub status: String,
    /// First name.
    pub first_name: String,
    /// Last name.
    pub last_name: String,
    /// Email.
    pub email: String,
    /// Phone.
    pub phone: Option<String>,
    /// Module-access marks (raw JSON).
    pub module_access: Option<Value>,
}

/// One AdminActivityLog row (tenant activity write path,
/// cycle-16: newest log was 21 Dec — today's actions unrecorded
/// because the Node recording interceptor had no Rust twin).
#[derive(Debug, Clone)]
pub struct ActivityRecord {
    /// Actor profile id.
    pub actor_user_id: String,
    /// Actor display name.
    pub actor_name: String,
    /// Actor email.
    pub actor_email: String,
    /// Actor role wire value.
    pub actor_role: String,
    /// HTTP method.
    pub method: String,
    /// Request path.
    pub path: String,
    /// Response status code.
    pub status_code: i64,
    /// Client IP (x-forwarded-for first hop), when present.
    pub ip_address: Option<String>,
    /// User agent, when present.
    pub user_agent: Option<String>,
}

/// Everything the guard needs from the tenant DB, behind a trait so
/// the decision logic is golden-testable without Postgres.
pub trait ProfileStore: Send + Sync {
    /// Profile by central user id.
    fn find_profile<'a>(
        &'a self,
        tenant_id: Uuid,
        central_user_id: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<Option<UserProfileRow>, GuardError>> + Send + 'a>>;
    /// Staff marker: Employee row exists for this central user.
    fn has_employee_row<'a>(
        &'a self,
        tenant_id: Uuid,
        central_user_id: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<bool, GuardError>> + Send + 'a>>;
    /// Effective permissions (Node loader; error = fail closed 401).
    fn load_permissions<'a>(
        &'a self,
        tenant_id: Uuid,
        role: &'a str,
        central_user_id: &'a str,
        module_access: Option<&'a Value>,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<String>, GuardError>> + Send + 'a>>;
    /// Create profile (+settings, +customer profile when customer).
    /// Returns Err on unique race; caller re-reads (Node behaviour).
    #[allow(clippy::too_many_arguments)]
    fn create_profile<'a>(
        &'a self,
        tenant_id: Uuid,
        central_user_id: &'a str,
        first_name: &'a str,
        last_name: &'a str,
        username: &'a str,
        email: &'a str,
        email_verified: bool,
        is_staff: bool,
    ) -> Pin<Box<dyn Future<Output = Result<UserProfileRow, GuardError>> + Send + 'a>>;
    /// Upsert CustomerProfile link, return its id (Node upsert with
    /// empty update: never overwrites an existing row).
    fn ensure_customer_profile<'a>(
        &'a self,
        tenant_id: Uuid,
        profile: &'a UserProfileRow,
        central_user_id: &'a str,
        email: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<String, GuardError>> + Send + 'a>>;
    /// Stored tenant MFA policy JSON text (`SystemSetting
    /// mfa_policy`); default None = never written (optional).
    fn mfa_policy_text<'a>(
        &'a self,
        tenant_id: Uuid,
    ) -> Pin<Box<dyn Future<Output = Result<Option<String>, GuardError>> + Send + 'a>> {
        let _ = tenant_id;
        Box::pin(async move { Ok(None) })
    }
    /// Record one admin activity row. Default: no-op (test
    /// stores); PgProfileStore inserts into AdminActivityLog.
    /// Best-effort: callers log and swallow errors, never fail
    /// the recorded request.
    fn record_activity<'a>(
        &'a self,
        tenant_id: Uuid,
        record: ActivityRecord,
    ) -> Pin<Box<dyn Future<Output = Result<(), GuardError>> + Send + 'a>> {
        let _ = (tenant_id, record);
        Box::pin(async move { Ok(()) })
    }
    /// Username taken in this tenant?
    fn username_exists<'a>(
        &'a self,
        tenant_id: Uuid,
        username: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<bool, GuardError>> + Send + 'a>>;
}

/// Postgres implementation over the tenant pool.
#[derive(Clone)]
pub struct PgProfileStore {
    db: DbPool,
}

impl PgProfileStore {
    /// Wrap the tenant pool.
    pub fn new(db: DbPool) -> Self {
        Self { db }
    }
}

impl From<ecomate_db::DbError> for GuardError {
    fn from(e: ecomate_db::DbError) -> Self {
        tracing::error!(error = %e, "guard profile db error");
        GuardError::internal()
    }
}

/// Live DDL: CustomerProfile.phone NOT NULL + unique
/// (tenant_id, phone). Phoneless users need a deterministic
/// per-user placeholder: '' duplicates, NULL violates NOT NULL.
fn customer_phone(phone: Option<&str>, central_user_id: &str) -> String {
    match phone.map(str::trim).filter(|p| !p.is_empty()) {
        Some(p) => p.to_string(),
        None => format!("auth:{central_user_id}"),
    }
}

fn db_err<T: std::fmt::Display>(e: T) -> GuardError {
    tracing::error!(error = %e, "guard profile query failed");
    // DB failure is NOT an auth denial: 401 here makes the tenant
    // frontend sign the user out ("Could not load your account")
    // on a transient DB/schema error. 500 logged, session kept.
    GuardError::internal()
}

impl ProfileStore for PgProfileStore {
    fn find_profile<'a>(
        &'a self,
        tenant_id: Uuid,
        central_user_id: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<Option<UserProfileRow>, GuardError>> + Send + 'a>> {
        Box::pin(async move {
            let uid = central_user_id.to_string();
            with_tenant(
                &self.db,
                tenant_id,
                TxOptions {
                    access_mode: AccessMode::ReadOnly,
                    ..TxOptions::default()
                },
                |conn| {
                    Box::pin(async move {
                        let row = sqlx::query(
                            "SELECT id, status::text AS status, \"firstName\", \"lastName\", email, \
                         \"phoneNumber\" AS phone, to_jsonb(\"moduleAccess\") AS \"moduleAccess\" \
                         FROM \"User\" \
                         WHERE tenant_id = $1::uuid AND \"betterAuthUserId\" = $2 LIMIT 1",
                        )
                        .bind(tenant_id)
                        .bind(&uid)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(db_err)?;
                        Ok::<_, GuardError>(row.map(|r| UserProfileRow {
                            id: r.get("id"),
                            status: r.get("status"),
                            first_name: r.get("firstName"),
                            last_name: r.get("lastName"),
                            email: r.get("email"),
                            phone: r.get("phone"),
                            module_access: r.get("moduleAccess"),
                        }))
                    })
                },
            )
            .await
        })
    }

    fn has_employee_row<'a>(
        &'a self,
        tenant_id: Uuid,
        central_user_id: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<bool, GuardError>> + Send + 'a>> {
        Box::pin(async move {
            let uid = central_user_id.to_string();
            with_tenant(
                &self.db,
                tenant_id,
                TxOptions {
                    access_mode: AccessMode::ReadOnly,
                    ..TxOptions::default()
                },
                |conn| {
                    Box::pin(async move {
                        let row = sqlx::query(
                            "SELECT id FROM \"Employee\" \
                         WHERE tenant_id = $1::uuid AND \"betterAuthUserId\" = $2 LIMIT 1",
                        )
                        .bind(tenant_id)
                        .bind(&uid)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(db_err)?;
                        Ok::<_, GuardError>(row.is_some())
                    })
                },
            )
            .await
        })
    }

    fn load_permissions<'a>(
        &'a self,
        tenant_id: Uuid,
        role: &'a str,
        central_user_id: &'a str,
        module_access: Option<&'a Value>,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<String>, GuardError>> + Send + 'a>> {
        Box::pin(async move {
            // Node loader shortcuts before any DB read.
            if role == "superadmin" {
                return Ok(super::permissions::all_permissions());
            }
            if role == "customer" {
                return Ok(Vec::new());
            }
            if central_user_id.is_empty() {
                return Ok(role_default_permissions(role));
            }
            let uid = central_user_id.to_string();
            let role = role.to_string();
            let module_access = module_access.cloned();
            with_tenant(
                &self.db,
                tenant_id,
                TxOptions {
                    access_mode: AccessMode::ReadOnly,
                    ..TxOptions::default()
                },
                |conn| {
                    Box::pin(async move {
                        // text[] columns: to_jsonb or sqlx
                        // Option<Value> get panics on type
                        // mismatch for any non-NULL array.
                        let overrides = sqlx::query(
                            "SELECT to_jsonb(override_permissions) AS \"overridePermissions\", \
                         to_jsonb(denied_permissions) AS \"deniedPermissions\" \
                         FROM \"user_permission_overrides\" \
                         WHERE tenant_id = $1::uuid AND \"betterAuthUserId\" = $2 LIMIT 1",
                        )
                        .bind(tenant_id)
                        .bind(&uid)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(db_err)?;
                        let employee = sqlx::query(
                            "SELECT e.\"accessPresetId\" AS preset_id, \
                         to_jsonb(p.permissions) AS preset_permissions \
                         FROM \"Employee\" e \
                         LEFT JOIN \"AccessPreset\" p \
                           ON p.id = e.\"accessPresetId\" AND p.tenant_id = $1::uuid \
                         WHERE e.tenant_id = $1::uuid AND e.\"betterAuthUserId\" = $2 LIMIT 1",
                        )
                        .bind(tenant_id)
                        .bind(&uid)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(db_err)?;
                        let input = EffectivePermissionsInput {
                            role,
                            employee_listed: employee.is_some(),
                            access_preset_id: employee
                                .as_ref()
                                .and_then(|r| r.get::<Option<String>, _>("preset_id")),
                            preset_permissions: employee
                                .as_ref()
                                .and_then(|r| r.get::<Option<Value>, _>("preset_permissions")),
                            override_permissions: overrides
                                .as_ref()
                                .and_then(|r| r.get::<Option<Value>, _>("overridePermissions")),
                            denied_permissions: overrides
                                .as_ref()
                                .and_then(|r| r.get::<Option<Value>, _>("deniedPermissions")),
                            module_access,
                        };
                        Ok::<_, GuardError>(compute_effective_permissions(&input))
                    })
                },
            )
            .await
        })
    }

    fn create_profile<'a>(
        &'a self,
        tenant_id: Uuid,
        central_user_id: &'a str,
        first_name: &'a str,
        last_name: &'a str,
        username: &'a str,
        email: &'a str,
        email_verified: bool,
        is_staff: bool,
    ) -> Pin<Box<dyn Future<Output = Result<UserProfileRow, GuardError>> + Send + 'a>> {
        Box::pin(async move {
            let (uid, first, last, user, mail) = (
                central_user_id.to_string(),
                first_name.to_string(),
                last_name.to_string(),
                username.to_string(),
                email.to_string(),
            );
            with_tenant(&self.db, tenant_id, TxOptions::default(), |conn| {
                Box::pin(async move {
                    let id = Uuid::new_v4().to_string();
                    sqlx::query(
                        "INSERT INTO \"User\" \
                         (tenant_id, id, \"firstName\", \"lastName\", username, email, \"phoneNumber\", \
                          \"emailVerified\", \"betterAuthUserId\", status, \"createdAt\", \"updatedAt\") \
                         VALUES ($1::uuid,$2,$3,$4,$5,$6,'',$7,$8,'active',now(),now())",
                    )
                    .bind(tenant_id)
                    .bind(&id)
                    .bind(&first)
                    .bind(&last)
                    .bind(&user)
                    .bind(&mail)
                    .bind(email_verified)
                    .bind(&uid)
                    .execute(&mut *conn)
                    .await
                    .map_err(db_err)?;
                    sqlx::query(
                        "INSERT INTO \"UserSettings\" (tenant_id, id, \"userId\", \"createdAt\", \"updatedAt\") \
                         VALUES ($1::uuid,$2,$3,now(),now())",
                    )
                    .bind(tenant_id)
                    .bind(Uuid::new_v4().to_string())
                    .bind(&id)
                    .execute(&mut *conn)
                    .await
                    .map_err(db_err)?;
                    if !is_staff {
                        let name = format!("{first} {last}");
                        let name = if name.trim().is_empty() { "Customer" } else { name.trim() };
                        sqlx::query(
                            "INSERT INTO \"CustomerProfile\" \
                             (tenant_id, id, \"betterAuthUserId\", phone, email, name, \"createdAt\", \"updatedAt\") \
                             VALUES ($1::uuid,$2,$3,$6,$4,$5,now(),now()) \
                             ON CONFLICT DO NOTHING",
                        )
                        .bind(tenant_id)
                        .bind(&id)
                        .bind(&uid)
                        .bind(&mail)
                        .bind(name)
                        .bind(customer_phone(None, &uid))
                        .execute(&mut *conn)
                        .await
                        .map_err(db_err)?;
                    }
                    Ok::<_, GuardError>(UserProfileRow {
                        id,
                        status: "active".to_string(),
                        first_name: first,
                        last_name: last,
                        email: mail,
                        phone: None,
                        module_access: None,
                    })
                })
            })
            .await
        })
    }

    fn ensure_customer_profile<'a>(
        &'a self,
        tenant_id: Uuid,
        profile: &'a UserProfileRow,
        central_user_id: &'a str,
        email: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<String, GuardError>> + Send + 'a>> {
        Box::pin(async move {
            let (pid, uid, mail, phone) = (
                profile.id.clone(),
                central_user_id.to_string(),
                email.to_string(),
                customer_phone(profile.phone.as_deref(), central_user_id),
            );
            let name = format!("{} {}", profile.first_name, profile.last_name);
            let name = if name.trim().is_empty() {
                "Customer".to_string()
            } else {
                name.trim().to_string()
            };
            with_tenant(&self.db, tenant_id, TxOptions::default(), |conn| {
                Box::pin(async move {
                    let row = sqlx::query(
                        "INSERT INTO \"CustomerProfile\" \
                         (tenant_id, id, \"betterAuthUserId\", phone, email, name, \"createdAt\", \"updatedAt\") \
                         VALUES ($1::uuid,$2,$3,$6,$4,$5,now(),now()) \
                         ON CONFLICT DO NOTHING \
                         RETURNING id",
                    )
                    .bind(tenant_id)
                    .bind(&pid)
                    .bind(&uid)
                    .bind(&mail)
                    .bind(&name)
                    .bind(&phone)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(db_err)?;
                    if let Some(row) = row {
                        return Ok::<_, GuardError>(row.get::<String, _>("id"));
                    }
                    let existing = sqlx::query(
                        "SELECT id FROM \"CustomerProfile\" \
                         WHERE tenant_id = $1::uuid AND \"betterAuthUserId\" = $2 LIMIT 1",
                    )
                    .bind(tenant_id)
                    .bind(&uid)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(db_err)?;
                    if let Some(row) = existing {
                        return Ok::<_, GuardError>(row.get::<String, _>("id"));
                    }
                    // Phone already belongs to a guest CustomerProfile:
                    // link it to this central user instead of 500.
                    let row = sqlx::query(
                        "UPDATE \"CustomerProfile\" SET \"betterAuthUserId\" = $3, \"updatedAt\" = now() \
                         WHERE tenant_id = $1::uuid AND phone = $2 \
                           AND (\"betterAuthUserId\" IS NULL OR \"betterAuthUserId\" = $3) \
                         RETURNING id",
                    )
                    .bind(tenant_id)
                    .bind(&phone)
                    .bind(&uid)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(db_err)?;
                    match row {
                        Some(row) => Ok(row.get::<String, _>("id")),
                        None => Err(db_err("customer profile conflict unresolved")),
                    }
                })
            })
            .await
        })
    }

    fn mfa_policy_text<'a>(
        &'a self,
        tenant_id: Uuid,
    ) -> Pin<Box<dyn Future<Output = Result<Option<String>, GuardError>> + Send + 'a>> {
        Box::pin(async move {
            with_tenant(
                &self.db,
                tenant_id,
                TxOptions {
                    access_mode: AccessMode::ReadOnly,
                    ..TxOptions::default()
                },
                |conn| {
                    Box::pin(async move {
                        let row: Option<(String,)> = sqlx::query_as(
                            "SELECT value FROM \"SystemSetting\" \
                             WHERE tenant_id = $1::uuid AND key = 'mfa_policy' LIMIT 1",
                        )
                        .bind(tenant_id)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(db_err)?;
                        Ok::<_, GuardError>(row.map(|r| r.0))
                    })
                },
            )
            .await
        })
    }

    fn record_activity<'a>(
        &'a self,
        tenant_id: Uuid,
        record: ActivityRecord,
    ) -> Pin<Box<dyn Future<Output = Result<(), GuardError>> + Send + 'a>> {
        Box::pin(async move {
            // Category/entity from the first path segment after
            // /api/ (orders, coupons, ...); action = METHOD path.
            let entity = record
                .path
                .strip_prefix("/api/")
                .unwrap_or(&record.path)
                .split('/')
                .next()
                .unwrap_or("admin")
                .to_string();
            let entity_id = record
                .path
                .split('/')
                .find(|seg| Uuid::parse_str(seg).is_ok())
                .map(str::to_string);
            let summary = format!("{} {}", record.method, record.path);
            with_tenant(&self.db, tenant_id, TxOptions::default(), |conn| {
                Box::pin(async move {
                    sqlx::query(
                        "INSERT INTO \"AdminActivityLog\" \
                         (tenant_id, id, \"actorUserId\", \"actorName\", \
                          \"actorEmail\", \"actorRole\", action, category, \
                          \"entityType\", \"entityId\", \"entityLabel\", summary, \
                          method, path, \"statusCode\", \"ipAddress\", \
                          \"userAgent\", metadata, \"createdAt\") \
                         VALUES ($1::uuid, gen_random_uuid(), $2, $3, $4, $5, \
                          $6, $7, $7, $8, NULL, $9, $10, $11, $12, $13, $14, \
                          '{}'::jsonb, (now() AT TIME ZONE 'UTC'))",
                    )
                    .bind(tenant_id)
                    .bind(&record.actor_user_id)
                    .bind(&record.actor_name)
                    .bind(&record.actor_email)
                    .bind(&record.actor_role)
                    .bind(&summary)
                    .bind(&entity)
                    .bind(&entity_id)
                    .bind(&summary)
                    .bind(&record.method)
                    .bind(&record.path)
                    .bind(record.status_code)
                    .bind(&record.ip_address)
                    .bind(&record.user_agent)
                    .execute(&mut *conn)
                    .await
                    .map_err(db_err)?;
                    Ok::<(), GuardError>(())
                })
            })
            .await
        })
    }
    fn username_exists<'a>(
        &'a self,
        tenant_id: Uuid,
        username: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<bool, GuardError>> + Send + 'a>> {
        Box::pin(async move {
            let user = username.to_string();
            with_tenant(
                &self.db,
                tenant_id,
                TxOptions {
                    access_mode: AccessMode::ReadOnly,
                    ..TxOptions::default()
                },
                |conn| {
                    Box::pin(async move {
                        let row = sqlx::query(
                            "SELECT id FROM \"User\" \
                         WHERE tenant_id = $1::uuid AND username = $2 LIMIT 1",
                        )
                        .bind(tenant_id)
                        .bind(&user)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(db_err)?;
                        Ok::<_, GuardError>(row.is_some())
                    })
                },
            )
            .await
        })
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn phoneless_customer_gets_unique_placeholder_phone() {
        assert_eq!(super::customer_phone(None, "u1"), "auth:u1");
        assert_eq!(super::customer_phone(Some("  "), "u2"), "auth:u2");
        assert_eq!(super::customer_phone(Some(" 017 "), "u3"), "017");
        let src = include_str!("profile_store.rs");
        assert!(!src.contains(concat!("VALUES ($1::uuid,$2,$3,", "NULL")));
    }

    #[test]
    fn permission_arrays_read_as_jsonb() {
        // override/denied/permissions are text[] in DDL;
        // Option<Value> get on bare text[] panics in sqlx.
        let src = include_str!("profile_store.rs");
        assert!(src.contains("to_jsonb(override_permissions)"));
        assert!(src.contains("to_jsonb(denied_permissions)"));
        assert!(src.contains("to_jsonb(p.permissions)"));
    }
}
