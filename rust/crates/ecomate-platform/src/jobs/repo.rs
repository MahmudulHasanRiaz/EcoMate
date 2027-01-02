//! Jobs SQL legs + TLS probe. Manual `run` executes each job's
//! check/sweep leg against live platform data. Destructive
//! lifecycle transitions (billing past-due/cancel, tenant purge)
//! are deliberately report-only here: they run on the Node
//! interval with guards this generic endpoint must not bypass,
//! and the response names that instead of faking a mutation.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};
use sqlx::PgConnection;
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;
use tokio_rustls::rustls::{ClientConfig, RootCertStore};

use super::dto::cert_validity;
use crate::error::ApiError;
use crate::rowjson::{db_err, fetch_json, fetch_json_one, wall_now};

/// Registry-adjacent live counts for GET /api/jobs.
pub async fn job_counts(conn: &mut PgConnection) -> Result<Value, ApiError> {
    let row = fetch_json_one(
        conn,
        r#"SELECT jsonb_build_object(
          'provisioningPending', (SELECT count(*) FROM "ProvisioningJob"
            WHERE status::text IN ('PENDING','RUNNING','QUEUED')),
          'provisioningFailed', (SELECT count(*) FROM "ProvisioningJob"
            WHERE status::text = 'FAILED'),
          'outboxPending', (SELECT count(*) FROM "OutboxEvent"
            WHERE "processedAt" IS NULL),
          'adDispatchPending', (SELECT count(*) FROM "AdDispatch"
            WHERE status::text IN ('PENDING','QUEUED','RETRY')),
          'overdueInvoices', (SELECT count(*) FROM "Invoice"
            WHERE status = 'OPEN' AND "dueAt" IS NOT NULL
              AND "dueAt" < CURRENT_TIMESTAMP),
          'domainsTlsFailed', (SELECT count(*) FROM "TenantDomain"
            WHERE "tlsStatus" = 'FAILED'),
          'domainsPending', (SELECT count(*) FROM "TenantDomain"
            WHERE status = 'PENDING')
        ) AS j"#,
        &[],
    )
    .await?;
    Ok(row.unwrap_or_else(|| json!({})))
}

/// One sweep leg by job name (tls-health handled separately:
/// network probe outside the tx, stamp inside).
pub async fn run_sweep(
    conn: &mut PgConnection,
    name: &str,
    retention_days: i64,
) -> Result<Value, ApiError> {
    let sql = match name {
        "billing-jobs" => {
            r#"SELECT jsonb_build_object(
              'overdueInvoices', (SELECT count(*) FROM "Invoice"
                WHERE status = 'OPEN' AND "dueAt" IS NOT NULL
                  AND "dueAt" < CURRENT_TIMESTAMP),
              'overdueTotal', (SELECT regexp_replace(regexp_replace(
                  COALESCE(sum(total),0)::text,
                  '(\.[0-9]*[1-9])0+$', '\1'), '\.0+$', '')
                FROM "Invoice" WHERE status = 'OPEN'
                  AND "dueAt" IS NOT NULL AND "dueAt" < CURRENT_TIMESTAMP),
              'dueWithin3Days', (SELECT count(*) FROM "Invoice"
                WHERE status = 'OPEN' AND "dueAt" IS NOT NULL
                  AND "dueAt" >= CURRENT_TIMESTAMP
                  AND "dueAt" < CURRENT_TIMESTAMP + interval '3 days'),
              'pastDueTenants', (SELECT count(*) FROM "Tenant"
                WHERE status = 'PAST_DUE'),
              'mutated', false,
              'note', 'check leg only; past-due/cancel transitions run on the billing interval'
            ) AS j"#
        }
        "job-watcher" => {
            r#"SELECT jsonb_build_object(
              'provisioningFailed', (SELECT count(*) FROM "ProvisioningJob"
                WHERE status::text = 'FAILED'),
              'provisioningStuck', (SELECT count(*) FROM "ProvisioningJob"
                WHERE status::text IN ('PENDING','RUNNING','QUEUED')
                  AND "updatedAt" < CURRENT_TIMESTAMP - interval '1 hour'),
              'outboxPending', (SELECT count(*) FROM "OutboxEvent"
                WHERE "processedAt" IS NULL),
              'outboxStuck', (SELECT count(*) FROM "OutboxEvent"
                WHERE "processedAt" IS NULL
                  AND "createdAt" < CURRENT_TIMESTAMP - interval '1 hour'),
              'adDispatchFailed', (SELECT count(*) FROM "AdDispatch"
                WHERE status::text = 'FAILED'),
              'adDispatchRetryDue', (SELECT count(*) FROM "AdDispatch"
                WHERE status::text IN ('PENDING','QUEUED','RETRY')
                  AND ("nextRetryAt" IS NULL
                       OR "nextRetryAt" <= CURRENT_TIMESTAMP)),
              'mutated', false
            ) AS j"#
        }
        "usage-refresh" => {
            r#"SELECT jsonb_build_object(
              'latestDate', (SELECT max(date)::text FROM "UsageDaily"),
              'rowsToday', (SELECT count(*) FROM "UsageDaily"
                WHERE date = CURRENT_DATE),
              'rowsYesterday', (SELECT count(*) FROM "UsageDaily"
                WHERE date = CURRENT_DATE - 1),
              'tenantsMeteredToday', (SELECT count(DISTINCT "tenantId")
                FROM "UsageDaily" WHERE date = CURRENT_DATE),
              'mutated', false,
              'note', 'freshness check; metering recompute runs on the usage interval'
            ) AS j"#
        }
        "provisioning-sweep" => {
            r#"SELECT jsonb_build_object(
              'pending', (SELECT count(*) FROM "ProvisioningJob"
                WHERE status::text IN ('PENDING','QUEUED')),
              'running', (SELECT count(*) FROM "ProvisioningJob"
                WHERE status::text = 'RUNNING'),
              'stale', (SELECT count(*) FROM "ProvisioningJob"
                WHERE status::text IN ('PENDING','RUNNING','QUEUED')
                  AND "updatedAt" < CURRENT_TIMESTAMP - interval '1 hour'),
              'failed', (SELECT count(*) FROM "ProvisioningJob"
                WHERE status::text = 'FAILED'),
              'mutated', false,
              'note', 'stale jobs are reported, not force-failed, from a manual run'
            ) AS j"#
        }
        "custom-domain-poll" => {
            r#"SELECT jsonb_build_object(
              'pending', (SELECT count(*) FROM "TenantDomain"
                WHERE status = 'PENDING'),
              'pendingStale', (SELECT count(*) FROM "TenantDomain"
                WHERE status = 'PENDING'
                  AND ("lastCheckedAt" IS NULL
                       OR "lastCheckedAt" < CURRENT_TIMESTAMP - interval '1 hour')),
              'failed', (SELECT count(*) FROM "TenantDomain"
                WHERE status = 'FAILED'),
              'active', (SELECT count(*) FROM "TenantDomain"
                WHERE status = 'ACTIVE'),
              'mutated', false,
              'note', 'DNS verification runs on the domain poll interval'
            ) AS j"#
        }
        "ad-dispatch" => {
            r#"SELECT jsonb_build_object(
              'pending', (SELECT count(*) FROM "AdDispatch"
                WHERE status::text IN ('PENDING','QUEUED','RETRY')),
              'retryDue', (SELECT count(*) FROM "AdDispatch"
                WHERE status::text IN ('PENDING','QUEUED','RETRY')
                  AND ("nextRetryAt" IS NULL
                       OR "nextRetryAt" <= CURRENT_TIMESTAMP)),
              'failed', (SELECT count(*) FROM "AdDispatch"
                WHERE status::text = 'FAILED'),
              'sent', (SELECT count(*) FROM "AdDispatch"
                WHERE status::text = 'SENT'),
              'mutated', false,
              'note', 'provider sends run on the ad-dispatch interval'
            ) AS j"#
        }
        "tenant-purge" => {
            // retention_days is an i64 from env, formatted as a
            // literal interval (never request input).
            let sql = format!(
                r#"SELECT jsonb_build_object(
                  'softDeleted', (SELECT count(*) FROM "Tenant"
                    WHERE "deletedAt" IS NOT NULL),
                  'purgeEligible', (SELECT count(*) FROM "Tenant"
                    WHERE "deletedAt" IS NOT NULL
                      AND "deletedAt" < CURRENT_TIMESTAMP
                          - interval '{retention_days} days'),
                  'retentionDays', {retention_days},
                  'mutated', false,
                  'note', 'purge itself runs on the purge interval / per-tenant endpoint'
                ) AS j"#
            );
            let row = fetch_json_one(conn, &sql, &[]).await?;
            return Ok(row.unwrap_or_else(|| json!({})));
        }
        _ => return Ok(json!({})),
    };
    let row = fetch_json_one(conn, sql, &[]).await?;
    Ok(row.unwrap_or_else(|| json!({})))
}

/// Hosts due a TLS probe (verified/active domains, stalest first).
pub async fn tls_hosts(conn: &mut PgConnection, limit: i64) -> Result<Vec<Value>, ApiError> {
    fetch_json(
        conn,
        &format!(
            r#"SELECT jsonb_build_object(
                 'id', id::text, 'host', host,
                 'tenantId', "tenantId"::text,
                 'status', status::text, 'tlsStatus', "tlsStatus",
                 'lastCheckedAt', to_char("lastCheckedAt" AT TIME ZONE 'UTC',
                   'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS j
               FROM "TenantDomain"
               WHERE status IN ('VERIFIED', 'ACTIVE')
               ORDER BY "lastCheckedAt" ASC NULLS FIRST, host ASC
               LIMIT {limit}"#
        ),
        &[],
    )
    .await
}

/// Current TLS posture for GET /api/jobs/tls-health.
pub async fn tls_status(conn: &mut PgConnection) -> Result<Value, ApiError> {
    let summary = fetch_json_one(
        conn,
        r#"SELECT jsonb_build_object(
          'total', count(*),
          'active', count(*) FILTER (WHERE "tlsStatus" = 'ACTIVE'),
          'pending', count(*) FILTER (WHERE "tlsStatus" = 'PENDING'),
          'failed', count(*) FILTER (WHERE "tlsStatus" = 'FAILED'),
          'unknown', count(*) FILTER (
            WHERE "tlsStatus" IS NULL
               OR "tlsStatus" NOT IN ('ACTIVE','PENDING','FAILED'))
        ) AS j FROM "TenantDomain"
        WHERE status IN ('VERIFIED', 'ACTIVE')"#,
        &[],
    )
    .await?;
    let hosts = tls_hosts(conn, 100).await?;
    Ok(json!({
        "summary": summary.unwrap_or_else(|| json!({})),
        "domains": hosts,
    }))
}

/// Stamp probe results back (one write tx).
pub async fn stamp_tls_results(
    conn: &mut PgConnection,
    results: &[Value],
) -> Result<i64, ApiError> {
    let now = wall_now();
    let mut stamped = 0i64;
    for result in results {
        let (Some(id), Some(ok)) = (result["id"].as_str(), result["ok"].as_bool()) else {
            continue;
        };
        let done = sqlx::query(
            r#"UPDATE "TenantDomain"
               SET "tlsStatus" = $2, "lastCheckedAt" = $3::timestamp,
                   "updatedAt" = $3::timestamp
               WHERE id::text = $1::text"#,
        )
        .bind(id)
        .bind(if ok { "ACTIVE" } else { "FAILED" })
        .bind(&now)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        stamped += done.rows_affected() as i64;
    }
    Ok(stamped)
}

fn tls_connector() -> Option<TlsConnector> {
    let mut roots = RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let config = ClientConfig::builder_with_provider(Arc::new(
        tokio_rustls::rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .ok()?
    .with_root_certificates(roots)
    .with_no_client_auth();
    Some(TlsConnector::from(Arc::new(config)))
}

/// TLS status to persist after a real handshake probe.
/// Probe success is ACTIVE truth. A custom domain whose cert is
/// still issuing (never ACTIVE) stays PENDING on probe failure —
/// the first handshake is what triggers issuance, so one failure
/// is not proof of a broken cert. A previously ACTIVE cert that
/// now fails, and any platform subdomain (wildcard cert must
/// already serve), is FAILED truth.
pub fn tls_status_after_probe(
    previous: Option<&str>,
    is_custom: bool,
    probe_ok: bool,
) -> &'static str {
    if probe_ok {
        "ACTIVE"
    } else if is_custom && previous != Some("ACTIVE") {
        "PENDING"
    } else {
        "FAILED"
    }
}

/// Probe with the operator-configured timeout/port (same env
/// contract as the tls-health job: TLS_PROBE_TIMEOUT_MS /
/// TLS_PROBE_PORT, defaults 5000ms / 443).
pub async fn probe_host_default(host: &str) -> Value {
    let timeout_ms = std::env::var("TLS_PROBE_TIMEOUT_MS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(5_000)
        .clamp(500, 30_000);
    let port = std::env::var("TLS_PROBE_PORT")
        .ok()
        .and_then(|v| v.parse::<u16>().ok())
        .unwrap_or(443);
    probe_host(host, port, Duration::from_millis(timeout_ms)).await
}

/// Probe one host: TCP + verified TLS handshake, cert validity
/// window extracted from the leaf. Error text is the transport /
/// handshake failure (no secrets involved).
pub async fn probe_host(host: &str, port: u16, timeout: Duration) -> Value {
    let started = std::time::Instant::now();
    let attempt = async {
        let connector = tls_connector().ok_or_else(|| "TLS configuration failed".to_string())?;
        let server_name = tokio_rustls::rustls::pki_types::ServerName::try_from(host.to_string())
            .map_err(|_| format!("invalid host: {host}"))?;
        let tcp = TcpStream::connect((host, port))
            .await
            .map_err(|e| format!("connect failed: {e}"))?;
        let tls = connector
            .connect(server_name, tcp)
            .await
            .map_err(|e| format!("TLS handshake failed: {e}"))?;
        let (_, conn) = tls.get_ref();
        let validity = conn
            .peer_certificates()
            .and_then(|certs| certs.first())
            .and_then(|leaf| cert_validity(leaf.as_ref()));
        Ok::<_, String>(validity)
    };
    let elapsed_ms = started.elapsed().as_millis() as i64;
    match tokio::time::timeout(timeout, attempt).await {
        Ok(Ok(validity)) => {
            let (not_before, not_after) = match validity {
                Some((a, b)) => (Some(a), Some(b)),
                None => (None, None),
            };
            let days_remaining = not_after.as_deref().and_then(|iso| {
                let end = time::OffsetDateTime::parse(
                    iso,
                    &time::format_description::well_known::Rfc3339,
                )
                .ok()?;
                Some((end - time::OffsetDateTime::now_utc()).whole_days())
            });
            json!({
                "host": host, "ok": true, "error": Value::Null,
                "notBefore": not_before, "notAfter": not_after,
                "daysRemaining": days_remaining, "elapsedMs": elapsed_ms,
            })
        }
        Ok(Err(error)) => json!({
            "host": host, "ok": false, "error": error,
            "notBefore": Value::Null, "notAfter": Value::Null,
            "daysRemaining": Value::Null, "elapsedMs": elapsed_ms,
        }),
        Err(_) => json!({
            "host": host, "ok": false, "error": "probe timed out",
            "notBefore": Value::Null, "notAfter": Value::Null,
            "daysRemaining": Value::Null, "elapsedMs": elapsed_ms,
        }),
    }
}

/// Manual job-run history from AuditLog (action `jobs.run.<name>`,
/// written by the durable audit sink on the run's write tx).
/// Newest first, capped; actor is the operator display name/email.
pub async fn job_history(conn: &mut PgConnection, limit: i64) -> Result<Vec<Value>, ApiError> {
    fetch_json(
        conn,
        &format!(
            "SELECT jsonb_build_object( \
               'job', substring(a.action FROM 10), \
               'actor', COALESCE(pu.name, pu.email, a.\"actorId\"), \
               'ranAt', to_char(a.\"createdAt\" AT TIME ZONE 'UTC', \
                 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) AS j \
             FROM \"AuditLog\" a \
             LEFT JOIN \"PlatformUser\" pu ON pu.id::text = a.\"actorId\"::text \
             WHERE a.action LIKE 'jobs.run.%' \
             ORDER BY a.\"createdAt\" DESC, a.id DESC LIMIT {limit}"
        ),
        &[],
    )
    .await
}

#[cfg(test)]
mod tls_probe_tests {
    use super::tls_status_after_probe;

    #[test]
    fn probe_success_is_active_truth_for_every_domain_kind() {
        // demo.faah.net case: subdomain, never checked (NULL),
        // HTTPS loads -> ACTIVE, never "not issued".
        assert_eq!(tls_status_after_probe(None, false, true), "ACTIVE");
        assert_eq!(tls_status_after_probe(None, true, true), "ACTIVE");
        assert_eq!(
            tls_status_after_probe(Some("FAILED"), false, true),
            "ACTIVE"
        );
    }

    #[test]
    fn probe_failure_distinguishes_issuing_from_broken() {
        // Custom cert still issuing: stays PENDING.
        assert_eq!(tls_status_after_probe(None, true, false), "PENDING");
        assert_eq!(
            tls_status_after_probe(Some("PENDING"), true, false),
            "PENDING"
        );
        // Was serving, now fails: FAILED. Subdomain wildcard
        // must already serve: FAILED.
        assert_eq!(
            tls_status_after_probe(Some("ACTIVE"), true, false),
            "FAILED"
        );
        assert_eq!(tls_status_after_probe(None, false, false), "FAILED");
    }
}
