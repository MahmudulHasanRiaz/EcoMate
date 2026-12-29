//! Central AuditLog write path (console cycle 2/3 root fix):
//! operator mutations previously ran through `state.write` with a
//! purpose string that only reached the external audit sink — no
//! "AuditLog" row was ever inserted, so /api/audit and tenant
//! Activity froze at the last Node-written row. `PlatformState`
//! now records one row inside the same tx as every successful
//! operator write; tenant-scoped call sites pass tenant/entity
//! via `write_audited` so Activity (tenantId filter) sees them.

use serde_json::{Value, json};
use sqlx::PgConnection;

use crate::error::ApiError;
use crate::rowjson::{db_err, new_id};

/// One audit event beyond the purpose string.
#[derive(Debug, Clone, Default)]
pub struct AuditEvent {
    pub tenant_id: Option<String>,
    pub entity: Option<String>,
    pub entity_id: Option<String>,
    pub after: Option<Value>,
    /// Session display identity, stamped by PlatformState so the
    /// Actor column never degrades to System/hash when the central
    /// user has no mirrored PlatformUser row to join.
    pub actor_name: Option<String>,
    pub actor_email: Option<String>,
    /// Actor is a tenant user (website lifecycle), not a
    /// platform operator: actorType prefers USER and the
    /// actorId column must never FK-depend on PlatformUser.
    pub tenant_actor: bool,
}

impl AuditEvent {
    pub fn tenant(
        tenant_id: impl Into<String>,
        entity: &str,
        entity_id: impl Into<String>,
    ) -> Self {
        Self {
            tenant_id: Some(tenant_id.into()),
            entity: Some(entity.to_string()),
            entity_id: Some(entity_id.into()),
            after: None,
            actor_name: None,
            actor_email: None,
            tenant_actor: false,
        }
    }
    pub fn entity(entity: &str, entity_id: impl Into<String>) -> Self {
        Self {
            entity: Some(entity.to_string()),
            entity_id: Some(entity_id.into()),
            ..Self::default()
        }
    }
    pub fn with_after(mut self, after: Value) -> Self {
        self.after = Some(after);
        self
    }
}

/// Entity label from the purpose prefix (console grouping).
pub fn entity_for_purpose(purpose: &str) -> &'static str {
    let head = purpose.split(['.', '-']).next().unwrap_or("");
    match head {
        "tenants" | "tenant" => "Tenant",
        "billing" => "Invoice",
        "pricing" => "Pricing",
        "plans" | "plan" => "Plan",
        "features" | "feature" => "Feature",
        "settings" => "PlatformSetting",
        "users" | "user" => "PlatformUser",
        "blog" => "BlogPost",
        "case" => "CaseStudy",
        "client" => "ClientReview",
        "landing" => "LandingContent",
        "media" => "MediaAsset",
        "leads" | "lead" => "Lead",
        "jobs" | "job" => "Job",
        "usage" => "Usage",
        "domains" | "domain" => "TenantDomain",
        "auth" => "PlatformUser",
        "balances" => "Balance",
        "ad" => "AdDispatch",
        _ => "Platform",
    }
}

/// Human label for an action string. Never singularises by
/// chopping a trailing "s" off words like "status" (the console
/// "Tenant Statu" typo came from exactly that in the FE).
pub fn action_label(action: &str) -> String {
    let mut words: Vec<String> = Vec::new();
    for raw in action.split(['.', '_', '-', ' ']).filter(|w| !w.is_empty()) {
        // camelCase split.
        let mut cur = String::new();
        for ch in raw.chars() {
            if ch.is_ascii_uppercase() && !cur.is_empty() {
                words.push(cur.clone());
                cur.clear();
            }
            cur.push(ch);
        }
        if !cur.is_empty() {
            words.push(cur);
        }
    }
    words
        .iter()
        .map(|w| {
            let lower = w.to_lowercase();
            match lower.as_str() {
                "tenants" => "Tenant".to_string(),
                "sms" => "SMS".to_string(),
                "api" => "API".to_string(),
                "tls" => "TLS".to_string(),
                "mfa" => "MFA".to_string(),
                _ => {
                    let mut chars = lower.chars();
                    match chars.next() {
                        Some(first) => first.to_ascii_uppercase().to_string() + chars.as_str(),
                        None => String::new(),
                    }
                }
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// Purposes that are reads/guards inside a write tx, or dry runs:
/// not mutations, no audit row.
pub fn is_auditable(purpose: &str) -> bool {
    !purpose.ends_with(".read")
        && !purpose.ends_with(".guard")
        && !purpose.ends_with(".prepare")
        && !purpose.contains("dry-run")
        && !purpose.contains("heartbeat")
        // Machine chatter, not operator mutations: external-store
        // sync reports and pricing basket fetch-records flooded
        // the log and buried real actions (cycle-console-14).
        && !purpose.contains("sync-report")
        && !purpose.contains("basket.fetch")
}

/// Insert one AuditLog row in the caller's tx. actorType label is
/// resolved from pg_enum so an enum-label guess can never fail
/// every write. createdAt uses the column default.
///
/// FK safety (staging 2026-12-29, website create 500): legacy
/// "AuditLog"."actorId" carries an FK to "PlatformUser", but
/// tenant actors (website lifecycle) and central operators
/// without a mirrored PlatformUser row are not in that table —
/// binding their id raw FK-failed the whole mutation tx. The
/// heal migration drops that FK (actor is polymorphic), and
/// this writer stays safe on a not-yet-healed DB: while the FK
/// exists and the actor has no PlatformUser row, the column is
/// NULL and the true actor id is stamped into `after.actorId`
/// (display already falls back to after.actorName/Email).
pub async fn record(
    conn: &mut PgConnection,
    actor_id: &str,
    action: &str,
    event: &AuditEvent,
) -> Result<(), ApiError> {
    let labels: Vec<String> = sqlx::query_scalar(
        "SELECT e.enumlabel FROM pg_enum e \
         JOIN pg_type t ON t.oid = e.enumtypid \
         WHERE t.typname = 'AuditActorType' ORDER BY e.enumsortorder",
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let preferred: &[&str] = if event.tenant_actor {
        &["USER", "ADMIN", "PLATFORM_USER", "SYSTEM"]
    } else {
        &[
            "PLATFORM_USER",
            "OPERATOR",
            "PLATFORM",
            "USER",
            "ADMIN",
            "SYSTEM",
        ]
    };
    let actor_type = preferred
        .iter()
        .find(|want| labels.iter().any(|l| l == *want))
        .map(|s| s.to_string())
        .or_else(|| labels.first().cloned())
        .unwrap_or_else(|| "SYSTEM".to_string());
    // (actor has PlatformUser row, actorId FK still present)
    let (is_platform_user, actor_fk): (bool, bool) = sqlx::query_as(
        "SELECT EXISTS (SELECT 1 FROM \"PlatformUser\" pu \
                        WHERE pu.id::text = $1::text), \
                EXISTS (SELECT 1 FROM pg_constraint c \
                        JOIN pg_attribute a \
                          ON a.attrelid = c.conrelid \
                         AND a.attnum = ANY (c.conkey) \
                        WHERE c.conrelid = to_regclass('\"AuditLog\"') \
                          AND c.contype = 'f' \
                          AND a.attname = 'actorId')",
    )
    .bind(actor_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let stored_actor_id: Option<&str> =
        if actor_id.is_empty() || (actor_fk && !is_platform_user) {
            None
        } else {
            Some(actor_id)
        };
    let entity = event
        .entity
        .clone()
        .unwrap_or_else(|| entity_for_purpose(action).to_string());
    let mut after = event
        .after
        .clone()
        .unwrap_or_else(|| json!({ "purpose": action }));
    if let Some(obj) = after.as_object_mut() {
        obj.entry("purpose").or_insert_with(|| json!(action));
        if !actor_id.is_empty() {
            obj.insert("actorId".into(), json!(actor_id));
        }
        if let Some(name) = event.actor_name.as_deref().filter(|s| !s.is_empty()) {
            obj.insert("actorName".into(), json!(name));
        }
        if let Some(email) = event.actor_email.as_deref().filter(|s| !s.is_empty()) {
            obj.insert("actorEmail".into(), json!(email));
        }
        if let Some(tid) = event.tenant_id.as_deref() {
            obj.insert("tenantId".into(), json!(tid));
        }
    }
    sqlx::query(
        "INSERT INTO \"AuditLog\" (\"id\", \"actorType\", \"actorId\", \"tenantId\", \
         \"action\", \"entity\", \"entityId\", \"before\", \"after\", \"ip\", \"userAgent\") \
         VALUES ($1, $2::\"AuditActorType\", $3, \
         (SELECT t.id::text FROM \"Tenant\" t WHERE t.id::text = $4::text), \
         $5, $6, $7, NULL, $8::jsonb, NULL, NULL)",
    )
    .bind(new_id())
    .bind(&actor_type)
    .bind(stored_actor_id)
    .bind(event.tenant_id.as_deref())
    .bind(action)
    .bind(&entity)
    .bind(event.entity_id.as_deref())
    .bind(after.to_string())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn label_never_chops_status() {
        assert_eq!(
            action_label("tenants.status.update"),
            "Tenant Status Update"
        );
        assert_eq!(action_label("tenant.status"), "Tenant Status");
        assert_eq!(
            action_label("billing.credit_note.create"),
            "Billing Credit Note Create"
        );
        assert!(!action_label("tenants.status.update").contains("Statu "));
    }

    #[test]
    fn auditable_filter() {
        assert!(is_auditable("tenants.status.update"));
        assert!(!is_auditable("tenants.impersonate.guard"));
        assert!(!is_auditable("features.convert-to-addon.dry-run"));
        assert_eq!(entity_for_purpose("billing.coupon.create"), "Invoice");
    }

    /// Real-PG: legacy AuditLog.actorId FK -> PlatformUser.
    /// Tenant actor (no PlatformUser row) must record without
    /// FK-failing the mutation tx; heal migration then drops
    /// the FK and the actor id lands in the column itself.
    #[tokio::test]
    #[ignore = "needs ECOMATE_MIGRATE_TEST_DATABASE_URL throwaway Postgres"]
    async fn pg_auditlog_tenant_actor_fk_heal() {
        use sqlx::Connection;
        let url = std::env::var("ECOMATE_MIGRATE_TEST_DATABASE_URL")
            .expect("ECOMATE_MIGRATE_TEST_DATABASE_URL must point at a throwaway Postgres");
        let mut conn = sqlx::PgConnection::connect(&url).await.expect("connect");
        for stmt in [
            "CREATE TYPE pg_temp.\"AuditActorType\" AS ENUM \
             ('PLATFORM_USER','USER','SYSTEM')",
            "CREATE TEMP TABLE \"PlatformUser\" (id text PRIMARY KEY)",
            "CREATE TEMP TABLE \"Tenant\" (id text PRIMARY KEY)",
            "CREATE TEMP TABLE \"AuditLog\" (id text, \"actorType\" \"AuditActorType\", \
             \"actorId\" text REFERENCES \"PlatformUser\"(id), \"tenantId\" text, \
             action text, entity text, \"entityId\" text, before jsonb, \
             after jsonb, ip text, \"userAgent\" text)",
            "INSERT INTO \"PlatformUser\" VALUES ('op-central-1')",
            "INSERT INTO \"Tenant\" VALUES ('t1')",
        ] {
            sqlx::query(stmt).execute(&mut conn).await.expect("setup");
        }
        // Tenant owner: central id, no PlatformUser row, FK live.
        let mut event = AuditEvent::tenant("t1", "Website", "w1");
        event.tenant_actor = true;
        event.actor_name = Some("Owner".into());
        event.actor_email = Some("owner@example.com".into());
        record(&mut conn, "tenant-central-9", "websites.create", &event)
            .await
            .expect("tenant actor must not FK-fail");
        let row: (Option<String>, String, serde_json::Value) = sqlx::query_as(
            "SELECT \"actorId\", \"actorType\"::text, after FROM \"AuditLog\" \
             WHERE action = 'websites.create'",
        )
        .fetch_one(&mut conn)
        .await
        .expect("row");
        assert_eq!(row.0, None, "FK live: column NULL, id in after");
        assert_eq!(row.1, "USER");
        assert_eq!(row.2["actorId"], "tenant-central-9");
        assert_eq!(row.2["actorEmail"], "owner@example.com");
        // Operator with PlatformUser row keeps column id.
        record(
            &mut conn,
            "op-central-1",
            "tenants.status.update",
            &AuditEvent::tenant("t1", "Tenant", "t1"),
        )
        .await
        .expect("operator record");
        let op: Option<String> = sqlx::query_scalar(
            "SELECT \"actorId\" FROM \"AuditLog\" \
             WHERE action = 'tenants.status.update'",
        )
        .fetch_one(&mut conn)
        .await
        .expect("op row");
        assert_eq!(op.as_deref(), Some("op-central-1"));
        // Heal migration drops the FK (idempotent second run too).
        let heal = include_str!(
            "../../../ecomate-migrate/migrations/platform-api/\
             20261229140000_auditlog_actor_fk_heal/migration.sql"
        );
        for _ in 0..2 {
            sqlx::raw_sql(heal).execute(&mut conn).await.expect("heal");
        }
        record(&mut conn, "tenant-central-9", "websites.disable", &event)
            .await
            .expect("post-heal tenant actor");
        let kept: Option<String> = sqlx::query_scalar(
            "SELECT \"actorId\" FROM \"AuditLog\" \
             WHERE action = 'websites.disable'",
        )
        .fetch_one(&mut conn)
        .await
        .expect("healed row");
        assert_eq!(kept.as_deref(), Some("tenant-central-9"));
    }
}
