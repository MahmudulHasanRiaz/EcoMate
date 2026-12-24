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
    Ok(shape_overview(row.unwrap_or_else(|| json!({}))))
}

/// Frontend-safe metrics overview: every nested section exists,
/// byStatus zero-filled for every known status (overview reads
/// byStatus.ACTIVE etc. directly — a missing key is undefined
/// arithmetic), counts and money totals are JSON numbers (money
/// arrives as exact decimal text; `.toFixed()` on a string
/// crashes the shell).
pub fn shape_overview(overview: Value) -> Value {
    const TENANT_STATUSES: [&str; 9] = [
        "PENDING_VERIFICATION",
        "PROVISIONING",
        "TRIAL",
        "ACTIVE",
        "PAST_DUE",
        "PAYMENT_PENDING",
        "SUSPENDED",
        "CANCELLED",
        "DELETED",
    ];
    const SUBSCRIPTION_STATUSES: [&str; 7] = [
        "TRIAL",
        "ACTIVE",
        "PAST_DUE",
        "PAYMENT_PENDING",
        "SUSPENDED",
        "CANCELLED",
        "EXPIRED",
    ];
    let count = |v: &Value| v.as_i64().unwrap_or(0);
    let money = |v: &Value| {
        let n = match v {
            Value::Number(n) => n.as_f64().unwrap_or(0.0),
            Value::String(s) => s.parse().unwrap_or(0.0),
            _ => 0.0,
        };
        serde_json::Number::from_f64(n).map_or(json!(0), Value::Number)
    };
    let by_status = |section: &Value, statuses: &[&str]| {
        let mut map = serde_json::Map::new();
        if let Some(existing) = section["byStatus"].as_object() {
            for (k, v) in existing {
                map.insert(k.clone(), json!(count(v)));
            }
        }
        for status in statuses {
            map.entry((*status).to_string()).or_insert(json!(0));
        }
        Value::Object(map)
    };
    let tls = match overview["domains"]["byTlsStatus"].as_object() {
        Some(map) => Value::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), json!(count(v))))
                .collect(),
        ),
        None => json!({}),
    };
    json!({
        "tenants": {
            "total": count(&overview["tenants"]["total"]),
            "byStatus": by_status(&overview["tenants"], &TENANT_STATUSES),
        },
        "subscriptions": {
            "total": count(&overview["subscriptions"]["total"]),
            "byStatus": by_status(&overview["subscriptions"], &SUBSCRIPTION_STATUSES),
        },
        "invoices": {
            "open": count(&overview["invoices"]["open"]),
            "openTotal": money(&overview["invoices"]["openTotal"]),
            "paidTotal": money(&overview["invoices"]["paidTotal"]),
            "overdue": count(&overview["invoices"]["overdue"]),
        },
        "operators": {
            "total": count(&overview["operators"]["total"]),
            "active": count(&overview["operators"]["active"]),
        },
        "leads": {
            "total": count(&overview["leads"]["total"]),
            "new": count(&overview["leads"]["new"]),
        },
        "domains": {
            "total": count(&overview["domains"]["total"]),
            "byTlsStatus": tls,
        },
        "jobs": {
            "provisioningPending": count(&overview["jobs"]["provisioningPending"]),
            "provisioningFailed": count(&overview["jobs"]["provisioningFailed"]),
            "outboxPending": count(&overview["jobs"]["outboxPending"]),
            "adDispatchPending": count(&overview["jobs"]["adDispatchPending"]),
        },
        "auditLast24h": count(&overview["auditLast24h"]),
    })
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

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use serde_json::json;

    use super::shape_overview;

    #[test]
    fn overview_frontend_safe() {
        let out = shape_overview(json!({
            "tenants": {"total": 2, "byStatus": {"ACTIVE": 2}},
            "invoices": {"open": 1, "openTotal": "499.50", "paidTotal": "1000"}
        }));
        assert_eq!(out["tenants"]["byStatus"]["ACTIVE"], json!(2));
        assert_eq!(out["tenants"]["byStatus"]["TRIAL"], json!(0));
        assert_eq!(out["subscriptions"]["byStatus"]["EXPIRED"], json!(0));
        assert_eq!(out["invoices"]["openTotal"], json!(499.5));
        assert_eq!(out["invoices"]["paidTotal"], json!(1000.0));
        assert_eq!(out["operators"]["active"], json!(0));
        assert_eq!(out["domains"]["byTlsStatus"], json!({}));
        assert_eq!(out["auditLast24h"], json!(0));
        let empty = shape_overview(json!(null));
        assert_eq!(empty["tenants"]["total"], json!(0));
        assert_eq!(empty["jobs"]["outboxPending"], json!(0));
    }
}
