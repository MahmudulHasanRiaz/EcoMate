//! Ops SQL: metrics overview aggregates + console search across
//! tenants / platform users / invoices / leads. Money sums are
//! exact decimal text (poisha-exact, BigNumber-normalised), never
//! floats. No secret columns are ever selected.

use serde_json::{Value, json};
use sqlx::PgConnection;

use crate::error::ApiError;
use crate::rowjson::{fetch_json, fetch_json_one};

fn some(s: &str) -> Option<String> {
    Some(s.to_string())
}

/// Escape LIKE wildcards in operator input.
fn like_pattern(q: &str) -> String {
    let mut out = String::with_capacity(q.len() + 2);
    out.push('%');
    for c in q.chars() {
        if matches!(c, '%' | '_' | '\\') {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('%');
    out
}

const MONEY_SUM: &str = "regexp_replace(regexp_replace(COALESCE(sum(total),0)::text, \
    '(\\.[0-9]*[1-9])0+$', '\\1'), '\\.0+$', '')";

/// One-shot overview aggregate (single read tx).
pub async fn overview(conn: &mut PgConnection) -> Result<Value, ApiError> {
    let sql = format!(
        r#"SELECT jsonb_build_object(
          'tenants', jsonb_build_object(
            'total', (SELECT count(*) FROM "Tenant"),
            'byStatus', COALESCE((SELECT jsonb_object_agg(status, n) FROM
              (SELECT status::text AS status, count(*) AS n FROM "Tenant"
               GROUP BY status) s), '{{}}'::jsonb)),
          'subscriptions', jsonb_build_object(
            'total', (SELECT count(*) FROM "Subscription"),
            'byStatus', COALESCE((SELECT jsonb_object_agg(status, n) FROM
              (SELECT status::text AS status, count(*) AS n
               FROM "Subscription" GROUP BY status) s), '{{}}'::jsonb)),
          'invoices', jsonb_build_object(
            'open', (SELECT count(*) FROM "Invoice" WHERE status = 'OPEN'),
            'openTotal', (SELECT {MONEY_SUM} FROM "Invoice" WHERE status = 'OPEN'),
            'paidTotal', (SELECT {MONEY_SUM} FROM "Invoice" WHERE status = 'PAID'),
            'overdue', (SELECT count(*) FROM "Invoice"
                        WHERE status = 'OPEN' AND "dueAt" IS NOT NULL
                          AND "dueAt" < CURRENT_TIMESTAMP)),
          'operators', jsonb_build_object(
            'total', (SELECT count(*) FROM "PlatformUser"),
            'active', (SELECT count(*) FROM "PlatformUser"
                       WHERE status = 'ACTIVE')),
          'leads', jsonb_build_object(
            'total', (SELECT count(*) FROM "Lead"),
            'new', (SELECT count(*) FROM "Lead" WHERE status::text = 'NEW')),
          'domains', jsonb_build_object(
            'total', (SELECT count(*) FROM "TenantDomain"),
            'byTlsStatus', COALESCE((SELECT jsonb_object_agg(tls, n) FROM
              (SELECT COALESCE("tlsStatus", 'UNKNOWN') AS tls, count(*) AS n
               FROM "TenantDomain" GROUP BY 1) s), '{{}}'::jsonb)),
          'jobs', jsonb_build_object(
            'provisioningPending', (SELECT count(*) FROM "ProvisioningJob"
              WHERE status::text IN ('PENDING', 'RUNNING', 'QUEUED')),
            'provisioningFailed', (SELECT count(*) FROM "ProvisioningJob"
              WHERE status::text = 'FAILED'),
            'outboxPending', (SELECT count(*) FROM "OutboxEvent"
              WHERE "processedAt" IS NULL),
            'adDispatchPending', (SELECT count(*) FROM "AdDispatch"
              WHERE status::text IN ('PENDING', 'QUEUED', 'RETRY'))),
          'auditLast24h', (SELECT count(*) FROM "AuditLog"
            WHERE "createdAt" >= CURRENT_TIMESTAMP - interval '24 hours')
        ) AS j"#
    );
    let row = fetch_json_one(conn, &sql, &[]).await?;
    Ok(row.unwrap_or_else(|| json!({})))
}

/// Domain block for /api/health (counts only, fail-soft upstream).
pub async fn domain_counts(conn: &mut PgConnection) -> Result<Value, ApiError> {
    let sql = r#"SELECT jsonb_build_object(
        'total', count(*),
        'active', count(*) FILTER (WHERE status = 'ACTIVE'),
        'pending', count(*) FILTER (WHERE status = 'PENDING'),
        'failed', count(*) FILTER (WHERE status::text = 'FAILED'),
        'tlsActive', count(*) FILTER (WHERE "tlsStatus" = 'ACTIVE'),
        'tlsFailed', count(*) FILTER (WHERE "tlsStatus" = 'FAILED')
      ) AS j FROM "TenantDomain""#;
    Ok(fetch_json_one(conn, sql, &[])
        .await?
        .unwrap_or_else(|| json!({})))
}

/// Console search: grouped, capped per group, newest first.
pub async fn search(conn: &mut PgConnection, q: &str) -> Result<Value, ApiError> {
    let pattern = like_pattern(q);
    let tenants = fetch_json(
        conn,
        r#"SELECT jsonb_build_object(
             'id', id::text, 'slug', slug, 'name', name,
             'status', status::text, 'ownerEmail', "ownerEmail") AS j
           FROM "Tenant"
           WHERE name ILIKE $1 ESCAPE '\' OR slug ILIKE $1 ESCAPE '\'
              OR "ownerEmail" ILIKE $1 ESCAPE '\'
           ORDER BY "createdAt" DESC LIMIT 10"#,
        &[some(&pattern)],
    )
    .await?;
    let users = fetch_json(
        conn,
        r#"SELECT jsonb_build_object(
             'id', id::text, 'email', email, 'name', name,
             'role', role::text, 'status', status::text) AS j
           FROM "PlatformUser"
           WHERE name ILIKE $1 ESCAPE '\' OR email ILIKE $1 ESCAPE '\'
           ORDER BY "createdAt" DESC LIMIT 10"#,
        &[some(&pattern)],
    )
    .await?;
    let invoices = fetch_json(
        conn,
        r#"SELECT jsonb_build_object(
             'id', i.id::text, 'number', i.number,
             'tenantId', i."tenantId"::text, 'status', i.status::text,
             'total', regexp_replace(regexp_replace(i.total::text,
               '(\.[0-9]*[1-9])0+$', '\1'), '\.0+$', ''),
             'currency', i.currency) AS j
           FROM "Invoice" i
           WHERE i.number ILIKE $1 ESCAPE '\'
           ORDER BY i."createdAt" DESC LIMIT 10"#,
        &[some(&pattern)],
    )
    .await?;
    let leads = fetch_json(
        conn,
        r#"SELECT jsonb_build_object(
             'id', id::text, 'name', name, 'contact', contact,
             'status', status::text, 'source', source) AS j
           FROM "Lead"
           WHERE name ILIKE $1 ESCAPE '\' OR contact ILIKE $1 ESCAPE '\'
           ORDER BY "createdAt" DESC LIMIT 10"#,
        &[some(&pattern)],
    )
    .await?;
    Ok(json!({
        "query": q,
        "tenants": tenants,
        "users": users,
        "invoices": invoices,
        "leads": leads,
    }))
}
