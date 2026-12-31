//! Synchronous provisioning run (Node ProvisioningService):
//! owner central identity FIRST (user + org id === tenant id +
//! owner member), then tenant-backend bootstrap seed, final
//! status, domain activation, registry refresh, ready probe.
//! A failed run leaves the tenant PROVISIONING with a FAILED job
//! (error truncated to 2,000 chars) so the operator can retry;
//! partial seeds are rolled back, platform rows are reused.
//! Secrets: the owner password and signup hash travel only in
//! internal service-token request bodies; never logged/returned.

use std::time::Duration;

use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::config::DomainConfig;
use super::external;
use super::pure::{now_ms, wall_ms};
use super::repo::{db_err, setting_value};
use crate::error::ApiError;
use crate::operator::OperatorContext;
use crate::proxy;
use crate::state::PlatformState;
use ecomate_core::error::HttpError;

/// Tenant facts the run needs (loaded fresh per run).
#[derive(Clone)]
pub struct TenantRef {
    pub id: Uuid,
    pub slug: String,
    pub name: String,
    pub owner_email: String,
    pub owner_phone: Option<String>,
}

/// Hard ceiling for the seeding legs (identity + bootstrap).
/// Legs are individually bounded (auth 10s each, bootstrap
/// 120s); this caps their sum so a hung leg can never pin
/// the job RUNNING/seeding forever.
pub const SEEDING_TIMEOUT: Duration = Duration::from_secs(240);

/// A RUNNING job untouched for this long is orphaned (process
/// died / request dropped mid-run): reclaimable by retry. Must
/// stay above SEEDING_TIMEOUT + probe so a live run is never stolen.
pub const STALE_RUNNING_MS: i64 = 10 * 60 * 1000;

type JobRow = (
    String,
    String,
    String,
    String,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
);

type RepairRow = (String, String, String, Option<String>, Option<String>);

struct JobLoad {
    tenant: TenantRef,
    signup_email: String,
    signup_phone: Option<String>,
    password_hash: String,
    primary_domain: String,
}

fn job_json_sql(where_clause: &str) -> String {
    format!(
        r#"SELECT jsonb_build_object(
             'id', j.id, 'tenantId', j."tenantId", 'signupId', j."signupId",
             'status', j.status, 'step', j.step, 'error', j.error,
             'attempts', j.attempts,
             'createdAt', to_char(j."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'updatedAt', to_char(j."updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS j
           FROM "ProvisioningJob" j WHERE {where_clause}"#
    )
}

async fn job_by_id(conn: &mut PgConnection, job_id: Uuid) -> Result<Option<Value>, ApiError> {
    let sql = job_json_sql("j.id::text = $1::text");
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(job_id.to_string())
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}

/// Synthetic VERIFIED signup + PENDING job for an operator-created
/// tenant (Node create-with-ownerPassword), in the caller's tx so
/// tenant + signup + job land atomically. The hash is the BA
/// scrypt hash of the owner password; the plaintext never rests.
pub async fn insert_signup_and_job(
    conn: &mut PgConnection,
    tenant: &TenantRef,
    password_hash: &str,
    now: i64,
) -> Result<(Uuid, Uuid), ApiError> {
    let signup_id = Uuid::new_v4();
    sqlx::query(
        r#"INSERT INTO "SignupRequest" (id, "tenantName", slug, "ownerEmail",
             "ownerPhone", "passwordHash", intent, status, "verifiedAt",
             "createdAt", "updatedAt")
           VALUES ($1::uuid,$2,$3,$4,$5,$6,'trial','VERIFIED'::"SignupStatus",
             $7::timestamp,$7::timestamp,$7::timestamp)"#,
    )
    .bind(signup_id.to_string())
    .bind(&tenant.name)
    .bind(&tenant.slug)
    .bind(&tenant.owner_email)
    .bind(&tenant.owner_phone)
    .bind(password_hash)
    .bind(wall_ms(now))
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    let job_id = Uuid::new_v4();
    sqlx::query(
        r#"INSERT INTO "ProvisioningJob" (id, "tenantId", "signupId", status,
             step, error, attempts, "createdAt", "updatedAt")
           VALUES ($1::uuid,$2::uuid,$3::uuid,'PENDING','tenant_created',NULL,0,
             $4::timestamp,$4::timestamp)"#,
    )
    .bind(job_id.to_string())
    .bind(tenant.id.to_string())
    .bind(signup_id.to_string())
    .bind(wall_ms(now))
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok((signup_id, job_id))
}

async fn load_job(
    state: &PlatformState,
    op: &OperatorContext,
    job_id: Uuid,
) -> Result<Option<JobLoad>, ApiError> {
    state
        .read(op, "tenants.provisioning.load", |conn| {
            Box::pin(async move {
                let row: Option<JobRow> = sqlx::query_as(
                    r#"SELECT t.id::text, t.slug, t.name, t."ownerEmail", t."ownerPhone",
                              s."ownerEmail", s."ownerPhone", s."passwordHash"
                       FROM "ProvisioningJob" j
                       JOIN "Tenant" t ON t.id::text = j."tenantId"::text
                       LEFT JOIN "SignupRequest" s ON s.id::text = j."signupId"::text
                       WHERE j.id::text = $1::text LIMIT 1"#,
                )
                .bind(job_id.to_string())
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_err)?;
                let Some(row) = row else { return Ok(None) };
                let stored = setting_value(conn, "domains").await?;
                let config = DomainConfig::load(Some(&stored));
                Ok::<_, ApiError>(Some(JobLoad {
                    tenant: TenantRef {
                        id: row.0.parse().unwrap_or(Uuid::nil()),
                        slug: row.1,
                        name: row.2,
                        owner_email: row.3,
                        owner_phone: row.4,
                    },
                    signup_email: row.5.unwrap_or_default(),
                    signup_phone: row.6,
                    password_hash: row.7.unwrap_or_default(),
                    primary_domain: config.primary_domain,
                }))
            })
        })
        .await
}

async fn set_job(
    state: &PlatformState,
    op: &OperatorContext,
    job_id: Uuid,
    status: Option<&str>,
    step: &str,
    error: Option<&str>,
) -> Result<Value, ApiError> {
    let step = step.to_string();
    let status = status.map(str::to_string);
    let error = error.map(|e| e.chars().take(2000).collect::<String>());
    state
        .write(op, "tenants.provisioning.job", |conn| {
            Box::pin(async move {
                // $2 binds as text; status is the ProvisioningStatus
                // enum — uncast COALESCE(text, enum) fails type
                // resolution (42804) on every job update, leaving
                // the job stuck RUNNING with no recorded outcome.
                sqlx::query(
                    r#"UPDATE "ProvisioningJob" SET
                         status = COALESCE($2::"ProvisioningStatus", status),
                         step = $3, error = $4,
                         "updatedAt" = $5::timestamp
                       WHERE id::text = $1::text"#,
                )
                .bind(job_id.to_string())
                .bind(status.as_deref())
                .bind(&step)
                .bind(error.as_deref())
                .bind(wall_ms(now_ms()))
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
                job_by_id(conn, job_id)
                    .await?
                    .ok_or_else(|| ApiError(HttpError::not_found("Provisioning job")))
            })
        })
        .await
}

/// Atomically fail a stale RUNNING job so retry can re-run it.
/// Returns true when this call reclaimed the job; a fresh
/// RUNNING job (live run) is left untouched.
pub async fn reclaim_stale_running(
    state: &PlatformState,
    op: &OperatorContext,
    job_id: Uuid,
) -> Result<bool, ApiError> {
    state
        .write(op, "tenants.provisioning.reclaim", |conn| {
            Box::pin(async move {
                let done = sqlx::query(
                    r#"UPDATE "ProvisioningJob" SET status = 'FAILED', step = 'failed',
                         error = 'Provisioning run was interrupted (stale RUNNING); retry to run again',
                         "updatedAt" = $2::timestamp
                       WHERE id::text = $1::text AND status = 'RUNNING'
                         AND "updatedAt" < $3::timestamp"#,
                )
                .bind(job_id.to_string())
                .bind(wall_ms(now_ms()))
                .bind(wall_ms(now_ms() - STALE_RUNNING_MS))
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
                Ok::<_, ApiError>(done.rows_affected() > 0)
            })
        })
        .await
}

/// Run one provisioning job synchronously (Node run()): claim,
/// identity, bootstrap, final status TRIAL (trial intent),
/// domain ACTIVE, registry refresh, ready probe, complete.
/// Failure is recorded on the job and returned as the job —
/// never thrown — so create/retry callers see the outcome.
pub async fn run_job(
    state: &PlatformState,
    op: &OperatorContext,
    job_id: Uuid,
    owner_password: Option<&str>,
) -> Result<Value, ApiError> {
    // Detached: seeding can outlive the create/retry HTTP
    // request (proxy/client timeout, tab close). Awaiting the
    // run inline meant a dropped request cancelled the future
    // mid-leg and orphaned the job RUNNING/seeding forever.
    // Spawned, the run always reaches a recorded outcome; a
    // caller that stays still gets the post-run job.
    let state = state.clone();
    let op = op.clone();
    let owner_password = owner_password.map(str::to_string);
    match tokio::spawn(async move {
        run_job_inner(&state, &op, job_id, owner_password.as_deref()).await
    })
    .await
    {
        Ok(result) => result,
        Err(join_error) => Err(ApiError(HttpError::new(
            500,
            format!("provisioning run task failed: {join_error}"),
        ))),
    }
}

async fn run_job_inner(
    state: &PlatformState,
    op: &OperatorContext,
    job_id: Uuid,
    owner_password: Option<&str>,
) -> Result<Value, ApiError> {
    let claimed = state
        .write(op, "tenants.provisioning.claim", |conn| {
            Box::pin(async move {
                let done = sqlx::query(
                    r#"UPDATE "ProvisioningJob" SET status = 'RUNNING', step = 'seeding',
                         error = NULL, attempts = attempts + 1, "updatedAt" = $2::timestamp
                       WHERE id::text = $1::text
                         AND (status IN ('PENDING','FAILED')
                              OR (status = 'RUNNING'
                                  AND "updatedAt" < $3::timestamp))"#,
                )
                .bind(job_id.to_string())
                .bind(wall_ms(now_ms()))
                .bind(wall_ms(now_ms() - STALE_RUNNING_MS))
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
                Ok::<_, ApiError>(done.rows_affected())
            })
        })
        .await?;
    if claimed == 0 {
        return state
            .read(op, "tenants.provisioning.load", |conn| {
                Box::pin(async move { job_by_id(conn, job_id).await })
            })
            .await?
            .ok_or_else(|| ApiError(HttpError::not_found("Provisioning job")));
    }
    let Some(load) = load_job(state, op, job_id).await? else {
        return set_job(
            state,
            op,
            job_id,
            Some("FAILED"),
            "failed",
            Some("Signup request is missing for this job"),
        )
        .await;
    };
    if load.signup_email.is_empty() {
        return set_job(
            state,
            op,
            job_id,
            Some("FAILED"),
            "failed",
            Some("Signup request is missing for this job"),
        )
        .await;
    }
    if proxy::internal_secret().is_none() {
        return set_job(
            state,
            op,
            job_id,
            Some("FAILED"),
            "failed",
            Some("INTERNAL_SERVICE_SECRET is not configured; tenant bootstrap is unavailable"),
        )
        .await;
    }
    let tenant = load.tenant.clone();
    let host = format!("{}.{}", tenant.slug, load.primary_domain);
    let outcome: Result<(), String> = async {
        // Seeding legs (identity + bootstrap) under one hard
        // ceiling: a hung leg fails the job instead of pinning
        // it RUNNING/seeding forever. Later steps are bounded
        // separately (probe 90s) and must not roll back a seed.
        match tokio::time::timeout(SEEDING_TIMEOUT, async {
            // Per-leg step + log: a hang must name its leg in
            // the console and in saas-api logs, not just
            // "seeding".
            let leg_started = std::time::Instant::now();
            tracing::info!(slug = %tenant.slug, leg = "identity", "provisioning leg started");
            let _ = set_job(state, op, job_id, None, "identity", None).await;
            super::provisioning_legs::ensure_owner_identity(
                &tenant,
                &load.signup_email,
                owner_password,
                false,
            )
            .await?;
            tracing::info!(
                slug = %tenant.slug, leg = "identity",
                elapsed_ms = leg_started.elapsed().as_millis() as u64,
                "provisioning leg done"
            );
            let leg_started = std::time::Instant::now();
            tracing::info!(slug = %tenant.slug, leg = "bootstrap", "provisioning leg started");
            let _ = set_job(state, op, job_id, None, "bootstrap", None).await;
            let seeded = super::provisioning_legs::bootstrap(
                &tenant,
                &load.signup_email,
                load.signup_phone.as_deref(),
                &load.password_hash,
                &host,
            )
            .await;
            tracing::info!(
                slug = %tenant.slug, leg = "bootstrap",
                elapsed_ms = leg_started.elapsed().as_millis() as u64,
                ok = seeded.is_ok(),
                "provisioning leg done"
            );
            seeded
        })
        .await
        {
            Ok(result) => result?,
            Err(_) => {
                return Err(format!(
                    "Provisioning seeding timed out after {}s; \
                     partial seed rolled back, retry to run again",
                    SEEDING_TIMEOUT.as_secs()
                ));
            }
        }
        set_job(state, op, job_id, None, "seeded", None)
            .await
            .map_err(|e| {
                e.0.message
                    .as_str()
                    .unwrap_or("provisioning write failed")
                    .to_string()
            })?;
        // Final status + domain activation in one platform tx.
        let tenant_id = tenant.id;
        state
            .write(op, "tenants.provisioning.activate", |conn| {
                Box::pin(async move {
                    sqlx::query(
                        r#"UPDATE "Tenant" SET status = 'TRIAL'::"TenantStatus",
                             "updatedAt" = $2::timestamp WHERE id::text = $1::text"#,
                    )
                    .bind(tenant_id.to_string())
                    .bind(wall_ms(now_ms()))
                    .execute(&mut *conn)
                    .await
                    .map_err(db_err)?;
                    sqlx::query(
                        r#"UPDATE "TenantDomain" SET status = 'ACTIVE'::"TenantDomainStatus",
                             "verifiedAt" = COALESCE("verifiedAt", $2::timestamp),
                             "updatedAt" = $2::timestamp
                           WHERE "tenantId"::text = $1::text AND "isPrimary" = true"#,
                    )
                    .bind(tenant_id.to_string())
                    .bind(wall_ms(now_ms()))
                    .execute(&mut *conn)
                    .await
                    .map_err(db_err)?;
                    Ok::<_, ApiError>(())
                })
            })
            .await
            .map_err(|e| {
                e.0.message
                    .as_str()
                    .unwrap_or("provisioning write failed")
                    .to_string()
            })?;
        external::notify_registry_refresh(&tenant.slug).await;
        set_job(state, op, job_id, None, "preparing", None)
            .await
            .map_err(|e| {
                e.0.message
                    .as_str()
                    .unwrap_or("provisioning write failed")
                    .to_string()
            })?;
        super::provisioning_legs::probe_ready(&host).await?;
        Ok(())
    }
    .await;
    match outcome {
        Ok(()) => {
            // Welcome mail: platform mail transport is a named
            // seam in this crate; record the honest step.
            tracing::warn!(
                slug = %tenant.slug,
                "welcome email not sent: platform mail transport seam not ported"
            );
            set_job(
                state,
                op,
                job_id,
                Some("SUCCEEDED"),
                "completed_without_welcome_email",
                None,
            )
            .await
        }
        Err(message) => {
            tracing::error!(slug = %tenant.slug, error = %message, "provisioning failed");
            if let Some(rest) = message.strip_prefix("TENANT_NOT_READY: ") {
                return set_job(
                    state,
                    op,
                    job_id,
                    Some("FAILED"),
                    "failed",
                    Some(&format!(
                        "{rest}; workspace seeded, retry to finish preparing"
                    )),
                )
                .await;
            }
            let rollback_error = super::provisioning_legs::rollback_seed(&tenant).await;
            let error = match rollback_error {
                Some(e) => format!("{message}; tenant rollback failed: {e}"),
                None => format!("{message}; partial tenant seed rolled back"),
            };
            set_job(state, op, job_id, Some("FAILED"), "failed", Some(&error)).await
        }
    }
}

/// Operator repair (Node repairOwner): ensure central identity
/// (password set when supplied), re-run the idempotent bootstrap
/// so the owner profile links, reactivate the domain, refresh
/// the registry, probe. Returns the identity outcome.
pub async fn repair_owner(
    state: &PlatformState,
    op: &OperatorContext,
    tenant_id: Uuid,
    owner_password: Option<&str>,
) -> Result<Value, ApiError> {
    let loaded = state
        .read(op, "tenants.repair_owner.load", |conn| {
            Box::pin(async move {
                let row: Option<RepairRow> = sqlx::query_as(
                    r#"SELECT t.slug, t.name, t."ownerEmail", t."ownerPhone",
                                  (SELECT s."passwordHash" FROM "SignupRequest" s
                                    WHERE s.slug = t.slug AND s."ownerEmail" = t."ownerEmail"
                                    ORDER BY s."createdAt" DESC LIMIT 1)
                           FROM "Tenant" t WHERE t.id::text = $1::text LIMIT 1"#,
                )
                .bind(tenant_id.to_string())
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_err)?;
                let stored = setting_value(conn, "domains").await?;
                let config = DomainConfig::load(Some(&stored));
                Ok::<_, ApiError>(row.map(|r| (r, config.primary_domain)))
            })
        })
        .await?;
    let Some(((slug, name, owner_email, owner_phone, signup_hash), primary_domain)) = loaded else {
        return Err(ApiError(HttpError::conflict("Tenant not found")));
    };
    if proxy::internal_secret().is_none() {
        return Err(ApiError(HttpError::conflict(
            "INTERNAL_SERVICE_SECRET is not configured",
        )));
    }
    let tenant = TenantRef {
        id: tenant_id,
        slug: slug.clone(),
        name,
        owner_email: owner_email.clone(),
        owner_phone: owner_phone.clone(),
    };
    let conflict = |m: String| ApiError(HttpError::conflict(m));
    let (user_id, organization_id) = super::provisioning_legs::ensure_owner_identity(
        &tenant,
        &owner_email,
        owner_password,
        owner_password.is_some(),
    )
    .await
    .map_err(conflict)?;
    let host = format!("{slug}.{primary_domain}");
    // Bootstrap ignores the hash (identity is central); reuse the
    // signup hash when present, else a shape-valid placeholder.
    let hash = signup_hash.unwrap_or_else(|| {
        "$2b$12$repairrepairrepairrepairrepairrepairrepairrepairrepai".to_string()
    });
    super::provisioning_legs::bootstrap(
        &tenant,
        &owner_email,
        owner_phone.as_deref(),
        &hash,
        &host,
    )
    .await
    .map_err(conflict)?;
    state
        .write(op, "tenants.repair_owner.activate", |conn| {
            Box::pin(async move {
                sqlx::query(
                    r#"UPDATE "TenantDomain" SET status = 'ACTIVE'::"TenantDomainStatus",
                         "verifiedAt" = COALESCE("verifiedAt", $2::timestamp),
                         "updatedAt" = $2::timestamp
                       WHERE "tenantId"::text = $1::text AND "isPrimary" = true"#,
                )
                .bind(tenant_id.to_string())
                .bind(wall_ms(now_ms()))
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
                Ok::<_, ApiError>(())
            })
        })
        .await?;
    external::notify_registry_refresh(&slug).await;
    super::provisioning_legs::probe_ready(&host)
        .await
        .map_err(|m| {
            conflict(
                m.strip_prefix("TENANT_NOT_READY: ")
                    .unwrap_or(&m)
                    .to_string(),
            )
        })?;
    Ok(json!({
        "tenantId": tenant_id.to_string(),
        "slug": slug,
        "userId": user_id,
        "organizationId": organization_id,
        "ready": true,
    }))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn stale_threshold_above_run_timeout() {
        assert!(STALE_RUNNING_MS > SEEDING_TIMEOUT.as_millis() as i64 + 90_000);
    }

    #[test]
    fn job_sql_shape() {
        let sql = job_json_sql("j.id::text = $1::text");
        assert!(sql.contains("\"ProvisioningJob\""));
        assert!(sql.contains("attempts"));
    }
}
