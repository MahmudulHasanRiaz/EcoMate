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

/// Metrics overview: Node MetricsOverview contract (generatedAt,
/// windowDays, revenue/subscriptions/tenants/trials/churn/
/// conversion/collections/series/topPlans — semantics ported from
/// Node metrics.service.ts + metrics.compute.ts on main) merged
/// over the legacy aggregate keys the Prometheus exposition reads
/// (tenants.byStatus, invoices, operators, leads, domains, jobs,
/// auditLast24h). Extra keys are ignored by the FE normaliser.
pub async fn overview(conn: &mut PgConnection, window_days: i64) -> Result<Value, ApiError> {
    let sql = format!(
        r#"SELECT jsonb_build_object(
          'tenants', jsonb_build_object(
            'total', (SELECT count(*) FROM "Tenant" WHERE "isSystem" = false),
            'byStatus', COALESCE((SELECT jsonb_object_agg(status, n) FROM
              (SELECT status::text AS status, count(*) AS n FROM "Tenant"
               WHERE "isSystem" = false
               GROUP BY status) s), '{{}}'::jsonb)),
          'subscriptions', jsonb_build_object(
            'total', (SELECT count(*) FROM "Subscription" s
              LEFT JOIN "Tenant" t ON t.id = s."tenantId"
              WHERE COALESCE(t."isSystem", false) = false),
            'byStatus', COALESCE((SELECT jsonb_object_agg(status, n) FROM
              (SELECT s.status::text AS status, count(*) AS n
               FROM "Subscription" s
               LEFT JOIN "Tenant" t ON t.id = s."tenantId"
               WHERE COALESCE(t."isSystem", false) = false
               GROUP BY s.status) s), '{{}}'::jsonb)),
          'invoices', jsonb_build_object(
            'open', (SELECT count(*) FROM "Invoice" WHERE status::text = 'OPEN'),
            'openTotal', (SELECT {MONEY_SUM} FROM "Invoice" WHERE status::text = 'OPEN'),
            'paidTotal', (SELECT {MONEY_SUM} FROM "Invoice" WHERE status::text = 'PAID'),
            'overdue', (SELECT count(*) FROM "Invoice"
                        WHERE status::text = 'OPEN' AND "dueAt" IS NOT NULL
                          AND "dueAt" < CURRENT_TIMESTAMP)),
          'operators', jsonb_build_object(
            'total', (SELECT count(*) FROM "PlatformUser"),
            'active', (SELECT count(*) FROM "PlatformUser"
                       WHERE status::text = 'ACTIVE')),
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
    let legacy = shape_overview(row.unwrap_or_else(|| json!({})));
    overview_contract(conn, legacy, window_days).await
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
                // Stored spellings drift (lowercase, CANCELED):
                // fold into the canonical bucket so buckets always
                // sum to the total the console renders.
                let key = match k.trim().to_uppercase().as_str() {
                    "CANCELED" => "CANCELLED".to_string(),
                    other => other.to_string(),
                };
                let entry = map.entry(key).or_insert(json!(0));
                *entry = json!(entry.as_i64().unwrap_or(0) + count(v));
            }
        }
        for status in statuses {
            map.entry((*status).to_string()).or_insert(json!(0));
        }
        Value::Object(map)
    };
    let bucket_sum = |by_status: &Value| -> i64 {
        by_status
            .as_object()
            .map(|m| m.values().map(&count).sum())
            .unwrap_or(0)
    };
    let tenant_by_status = by_status(&overview["tenants"], &TENANT_STATUSES);
    let subscription_by_status = by_status(&overview["subscriptions"], &SUBSCRIPTION_STATUSES);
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
            // Total IS the bucket sum (single source): a separate
            // count query could disagree with the breakdown.
            "total": bucket_sum(&tenant_by_status),
            "byStatus": tenant_by_status,
        },
        "subscriptions": {
            "total": bucket_sum(&subscription_by_status),
            "byStatus": subscription_by_status,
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
        'active', count(*) FILTER (WHERE status::text = 'ACTIVE'),
        'pending', count(*) FILTER (WHERE status::text = 'PENDING'),
        'failed', count(*) FILTER (WHERE status::text = 'FAILED'),
        'tlsActive', count(*) FILTER (WHERE "tlsStatus"::text = 'ACTIVE'),
        'tlsFailed', count(*) FILTER (WHERE "tlsStatus"::text = 'FAILED')
      ) AS j FROM "TenantDomain""#;
    Ok(fetch_json_one(conn, sql, &[])
        .await?
        .unwrap_or_else(|| json!({})))
}

/// Console search over the 4 real types + destinations, Node
/// contract {q, groups, total} (dto::search_groups).
/// Fuzzy entity match: every query token (split on space/-/_)
/// must match some field, OR the compact query matches the
/// compact field ("canarytest", "canary-test", "test canary"
/// all find "Canary Test Store" — whole-string ILIKE missed
/// reordered/joined terms and ⌘K showed false-empty).
/// `type_filter`: None/"all" = every type; a known type = that
/// group only; "destination" = pages/settings only; anything
/// else = empty groups (never an error). `status` narrows via
/// status::text and skips types whose vocabulary lacks it.
/// Tenant system row excluded.
pub async fn search(
    conn: &mut PgConnection,
    q: &str,
    type_filter: Option<&str>,
    status: Option<&str>,
    limit: i64,
) -> Result<Value, ApiError> {
    let tokens: Vec<String> = q
        .split(|c: char| c.is_whitespace() || c == '-' || c == '_')
        .filter(|t| !t.is_empty())
        .take(5)
        .map(str::to_string)
        .collect();
    let compact: String = q.chars().filter(|c| c.is_alphanumeric()).collect();
    // Binds: $1..$n token patterns, then compact pattern,
    // status, limit, prefix pattern.
    let mut binds: Vec<Option<String>> = tokens.iter().map(|t| some(&like_pattern(t))).collect();
    let compact_idx = binds.len() + 1;
    // Empty compact (punctuation-only q) must match nothing,
    // never %% = everything.
    let compact_pattern = if compact.len() >= 2 {
        like_pattern(&compact)
    } else {
        "%\u{1}%".to_string()
    };
    binds.push(some(&compact_pattern));
    let status_idx = binds.len() + 1;
    binds.push(status.map(str::to_string));
    let limit_idx = binds.len() + 1;
    binds.push(some(&limit.to_string()));
    let prefix_idx = binds.len() + 1;
    binds.push(some(&format!("{}%", like_pattern(q).trim_matches('%'))));

    let wanted = |type_id: &str, statuses: &[&str]| -> bool {
        let type_ok = match type_filter {
            None | Some("all") => true,
            Some(t) => t == type_id,
        };
        let status_ok = match status {
            None => true,
            Some(st) => statuses.contains(&st),
        };
        type_ok && status_ok
    };
    // (select json, from, fields, status expr, extra where, title expr, order col)
    let specs: [(&str, &str, &[&str], &str, &str); 4] = [
        (
            "jsonb_build_object('id', id::text, 'title', name, \
               'subtitle', slug, 'status', status::text)",
            "\"Tenant\"",
            &["name", "slug", "\"ownerEmail\""],
            "status::text",
            "AND COALESCE(\"isSystem\", false) = false",
        ),
        (
            "jsonb_build_object('id', id::text, 'title', COALESCE(name, ''), \
               'subtitle', COALESCE(email, ''), 'status', status::text)",
            "\"PlatformUser\"",
            &["name", "email"],
            "status::text",
            "",
        ),
        (
            "jsonb_build_object('id', i.id::text, 'title', i.number, \
               'subtitle', i.currency || ' ' || \
                 regexp_replace(regexp_replace(i.total::text, \
                   '(\\.[0-9]*[1-9])0+$', '\\1'), '\\.0+$', ''), \
               'status', i.status::text)",
            "\"Invoice\" i",
            &["i.number"],
            "i.status::text",
            "",
        ),
        (
            "jsonb_build_object('id', id::text, 'title', name, \
               'subtitle', COALESCE(NULLIF(contact, ''), source, ''), \
               'status', status::text)",
            "\"Lead\"",
            &["name", "contact"],
            "status::text",
            "",
        ),
    ];
    let mut rows_by_type: Vec<(&str, Vec<Value>)> = Vec::new();
    for ((type_id, _label, statuses), (select, from, fields, status_expr, extra)) in
        super::dto::SEARCH_TYPES.iter().zip(specs.iter())
    {
        if !wanted(type_id, statuses) {
            continue;
        }
        let field_match = |idx: usize| -> String {
            fields
                .iter()
                .map(|f| format!("COALESCE({f}, '') ILIKE ${idx} ESCAPE '\\'"))
                .collect::<Vec<_>>()
                .join(" OR ")
        };
        let token_clauses: Vec<String> = (1..=tokens.len())
            .map(|i| format!("({})", field_match(i)))
            .collect();
        let compact_clause = fields
            .iter()
            .map(|f| {
                format!(
                    "regexp_replace(COALESCE({f}, ''), '[^a-zA-Z0-9]', '', 'g') \
                     ILIKE ${compact_idx} ESCAPE '\\'"
                )
            })
            .collect::<Vec<_>>()
            .join(" OR ");
        let match_sql = if token_clauses.is_empty() {
            format!("({compact_clause})")
        } else {
            format!("(({}) OR ({compact_clause}))", token_clauses.join(" AND "))
        };
        let title_expr = fields[0];
        let created = if *type_id == "invoice" {
            "i.\"createdAt\""
        } else {
            "\"createdAt\""
        };
        let sql = format!(
            "SELECT {select} AS j FROM {from} \
             WHERE {match_sql} \
               AND (${status_idx}::text IS NULL OR {status_expr} = ${status_idx}) \
               {extra} \
             ORDER BY (COALESCE({title_expr}, '') ILIKE ${prefix_idx} ESCAPE '\\') DESC, \
               {created} DESC LIMIT ${limit_idx}::int"
        );
        rows_by_type.push((type_id, fetch_json(conn, &sql, &binds).await?));
    }
    let destinations =
        if status.is_none() && matches!(type_filter, None | Some("all") | Some("destination")) {
            super::dto::match_destinations(q, limit.clamp(1, 8) as usize)
        } else {
            Vec::new()
        };
    Ok(super::dto::search_groups(q, &rows_by_type, destinations))
}

/// Days from civil date (Howard Hinnant algorithm), for ISO
/// timestamp -> epoch-ms without a date crate dependency here.
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// Parse the SQL to_char UTC format 'YYYY-MM-DDTHH24:MI:SS.MSZ'
/// (also accepts a bare 'YYYY-MM-DD' day) to epoch ms.
fn iso_ms(s: &str) -> Option<i64> {
    let num = |a: usize, b: usize| s.get(a..b)?.parse::<i64>().ok();
    let (y, mo, d) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
    let days = days_from_civil(y, mo, d);
    if s.len() < 19 {
        return Some(days * 86_400_000);
    }
    let (h, mi, sec) = (num(11, 13)?, num(14, 16)?, num(17, 19)?);
    let ms = if s.len() >= 23 && s.as_bytes().get(19) == Some(&b'.') {
        num(20, 23).unwrap_or(0)
    } else {
        0
    };
    Some(((days * 24 + h) * 60 + mi) * 60_000 + sec * 1000 + ms)
}

/// Asia/Dhaka (UTC+6, no DST) month key 'YYYY-MM' for epoch ms —
/// Node monthKey() via Intl Asia/Dhaka.
fn dhaka_month(ms: i64) -> String {
    let shifted = ms + 6 * 3_600_000;
    let (y, m, _d) = civil_from_days(shifted.div_euclid(86_400_000));
    format!("{y:04}-{m:02}")
}

fn round_money(v: f64) -> Value {
    let r = if v.is_finite() {
        (v * 100.0).round() / 100.0
    } else {
        0.0
    };
    serde_json::Number::from_f64(r).map_or(json!(0), Value::Number)
}

fn money_f64(v: &Value) -> f64 {
    match v {
        Value::Number(n) => n.as_f64().unwrap_or(0.0),
        Value::String(s) => s.parse().unwrap_or(0.0),
        _ => 0.0,
    }
}

/// Node monthlyEquivalentCents: YEARLY/12, CUSTOM normalised to
/// 30 days (no day count = monthly), ONE_TIME = 0.
fn monthly_cents(price: &Value, interval: &str, interval_days: Option<i64>) -> i64 {
    let v = money_f64(price);
    if !v.is_finite() || v < 0.0 {
        return 0;
    }
    let cents = (v * 100.0).round() as i64;
    if cents == 0 {
        return 0;
    }
    match interval {
        "ONE_TIME" => 0,
        "YEARLY" => (cents as f64 / 12.0).round() as i64,
        "CUSTOM" => match interval_days {
            Some(days) if days > 0 => (cents as f64 * 30.0 / days as f64).round() as i64,
            _ => cents,
        },
        _ => cents,
    }
}

/// Node revenueState: terminal subscription = none; ACTIVE
/// subscription = paying; else tenant ACTIVE = paying; else
/// PAST_DUE (subscription, then tenant) = at-risk.
/// Returns (state, source): state 2=paying 1=at-risk 0=none.
fn revenue_state(status: &str, tenant_status: &str) -> (u8, &'static str) {
    let status = &status.trim().to_uppercase();
    let tenant_status = &tenant_status.trim().to_uppercase();
    let (status, tenant_status) = (status.as_str(), tenant_status.as_str());
    // Both spellings occur in stored data (legacy enum CANCELED,
    // console CANCELLED); either is terminal, never revenue.
    if matches!(status, "CANCELLED" | "CANCELED" | "EXPIRED" | "SUSPENDED") {
        return (0, "");
    }
    if status == "ACTIVE" {
        return (2, "subscription");
    }
    if tenant_status == "ACTIVE" {
        return (2, "tenant");
    }
    if status == "PAST_DUE" {
        return (1, "subscription");
    }
    if tenant_status == "PAST_DUE" {
        return (1, "tenant");
    }
    (0, "")
}

/// Subscription-count bucket index for a stored status, or None
/// for a status the console does not bucket. PAYMENT_PENDING is
/// a real billing state (manual-payment gate) — omitting it made
/// live subscriptions vanish from Metrics while Billing listed
/// them. CANCELED folds into the CANCELLED bucket.
fn count_bucket(status: &str) -> Option<usize> {
    match status.trim().to_uppercase().as_str() {
        "ACTIVE" => Some(0),
        "TRIAL" => Some(1),
        "PAST_DUE" => Some(2),
        "SUSPENDED" => Some(3),
        "CANCELLED" | "CANCELED" => Some(4),
        "EXPIRED" => Some(5),
        "PAYMENT_PENDING" => Some(6),
        _ => None,
    }
}

/// A trial is live when either leg says so: the subscription row
/// or the tenant row (operator-activated tenants can carry a
/// non-TRIAL subscription while the tenant is still trialling,
/// and vice versa). Counting only the subscription leg reported
/// 0 active trials beside a TRIAL tenant.
fn is_trial(status: &str, tenant_status: &str) -> bool {
    status.trim().eq_ignore_ascii_case("TRIAL")
        || tenant_status.trim().eq_ignore_ascii_case("TRIAL")
}

/// Monthly-equivalent cents for one billed add-on row: effective
/// price (tenant override already coalesced in SQL) normalised
/// like plan prices, times quantity. Trial-unconfirmed rows are
/// filtered in SQL (never billed); one-time add-ons contribute 0.
fn billed_addon_cents(
    price: &Value,
    interval: &str,
    interval_days: Option<i64>,
    quantity: i64,
) -> i64 {
    monthly_cents(price, interval, interval_days) * quantity.max(1)
}

/// Index of the currency row, creating it on first sight. Billed
/// add-ons can introduce a currency no paying plan row created
/// (trial tenant paying only for add-ons).
fn currency_row_idx(rows: &mut Vec<Value>, idx: &mut Vec<String>, currency: &str) -> usize {
    match idx.iter().position(|c| c == currency) {
        Some(i) => i,
        None => {
            idx.push(currency.to_string());
            rows.push(json!({
                "currency": currency, "mrrCents": 0, "addOnMrrCents": 0,
                "subscriptions": 0, "atRiskCents": 0,
            }));
            rows.len() - 1
        }
    }
}

const TS_FMT: &str = "'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'";

/// Node MetricsOverview contract computed from real rows:
/// subscriptions (+tenant/plan), payments in window, open
/// invoices, tenant/subscription creation + payment days for the
/// 6-month Dhaka series. Merged over the legacy aggregate.
async fn overview_contract(
    conn: &mut PgConnection,
    legacy: Value,
    window_days: i64,
) -> Result<Value, ApiError> {
    let subs_sql = format!(
        "SELECT jsonb_build_object( \
           'id', s.id::text, \
           'tenantId', s.\"tenantId\"::text, 'tenantName', t.name, \
           'tenantSlug', t.slug, 'tenantStatus', t.status::text, \
           'status', s.status::text, 'planName', p.name, \
           'planVersionId', pv.id::text, 'planVersion', pv.version, \
           'price', pv.price::text, \
           'currency', COALESCE(pv.currency, 'BDT'), \
           'interval', COALESCE(pv.interval::text, 'MONTHLY'), \
           'intervalDays', pv.\"intervalDays\", \
           'startedAt', to_char(s.\"startedAt\" AT TIME ZONE 'UTC', {TS_FMT}), \
           'trialEndsAt', to_char(s.\"trialEndsAt\" AT TIME ZONE 'UTC', {TS_FMT}), \
           'endedAt', to_char(s.\"endedAt\" AT TIME ZONE 'UTC', {TS_FMT}), \
           'canceledAt', to_char(s.\"canceledAt\" AT TIME ZONE 'UTC', {TS_FMT})) AS j \
         FROM \"Subscription\" s \
         LEFT JOIN \"Tenant\" t ON t.id = s.\"tenantId\" \
         LEFT JOIN \"PlanVersion\" pv ON pv.id = s.\"planVersionId\" \
         LEFT JOIN \"Plan\" p ON p.id = pv.\"planId\" \
         WHERE COALESCE(t.\"isSystem\", false) = false"
    );
    let subs = fetch_json(conn, &subs_sql, &[]).await?;
    // Billed add-ons are recurring revenue billing actually
    // charges (tenant billing preview), even on a trial plan —
    // plan-price-only MRR reported ৳0 beside ৳2,045/mo of billed
    // add-ons. Same live/billed definition as the tenant
    // add-ons section: started, not ended, not trial-unconfirmed.
    // Effective price/interval = tenant override else catalogue.
    let now_text = crate::rowjson::wall_now();
    let billed_addons = fetch_json(
        conn,
        "SELECT jsonb_build_object( \
           'subscriptionId', sa.\"subscriptionId\"::text, \
           'status', s.status::text, 'tenantStatus', t.status::text, \
           'price', COALESCE(sa.\"priceOverride\", a.price)::text, \
           'currency', COALESCE(a.currency, 'BDT'), \
           'interval', COALESCE(sa.\"intervalOverride\", a.interval::text, 'MONTHLY'), \
           'intervalDays', COALESCE(sa.\"intervalDaysOverride\", a.\"intervalDays\"), \
           'quantity', COALESCE(sa.quantity, 1)) AS j \
         FROM \"SubscriptionAddOn\" sa \
         JOIN \"AddOn\" a ON a.id = sa.\"addOnId\" \
         JOIN \"Subscription\" s ON s.id = sa.\"subscriptionId\" \
         LEFT JOIN \"Tenant\" t ON t.id = s.\"tenantId\" \
         WHERE sa.\"startedAt\" <= $1::timestamp \
           AND (sa.\"endedAt\" IS NULL OR sa.\"endedAt\" > $1::timestamp) \
           AND NOT (sa.\"trialGranted\" = true AND sa.\"confirmedAt\" IS NULL)",
        &[some(&now_text)],
    )
    .await?;
    // Collections share Billing's source (every Payment row);
    // the window keys on receivedAt, falling back to createdAt
    // so a payment recorded without receivedAt still counts in
    // the window it was recorded in instead of vanishing.
    let collected = fetch_json(
        conn,
        "SELECT jsonb_build_object('currency', COALESCE(currency, 'BDT'), \
           'amount', COALESCE(sum(amount), 0)::text, 'payments', count(*)) AS j \
         FROM \"Payment\" \
         WHERE COALESCE(\"receivedAt\", \"createdAt\") >= \
               CURRENT_TIMESTAMP - ($1::int * interval '1 day') \
         GROUP BY currency",
        &[some(&window_days.to_string())],
    )
    .await?;
    let outstanding = fetch_json(
        conn,
        "SELECT jsonb_build_object('currency', COALESCE(currency, 'BDT'), \
           'openCount', count(*), 'openAmount', COALESCE(sum(total), 0)::text, \
           'overdueCount', count(*) FILTER (WHERE \"dueAt\" IS NOT NULL \
             AND \"dueAt\" < CURRENT_TIMESTAMP), \
           'overdueAmount', COALESCE(sum(total) FILTER (WHERE \"dueAt\" IS NOT NULL \
             AND \"dueAt\" < CURRENT_TIMESTAMP), 0)::text) AS j \
         FROM \"Invoice\" WHERE status::text = 'OPEN' GROUP BY currency",
        &[],
    )
    .await?;
    // Series inputs bucketed by UTC day in SQL, Dhaka month in Rust.
    let payment_days = fetch_json(
        conn,
        "SELECT jsonb_build_object( \
           'day', to_char(COALESCE(\"receivedAt\", \"createdAt\") AT TIME ZONE 'UTC', 'YYYY-MM-DD'), \
           'currency', COALESCE(currency, 'BDT'), \
           'amount', COALESCE(sum(amount), 0)::text) AS j \
         FROM \"Payment\" \
         WHERE COALESCE(\"receivedAt\", \"createdAt\") >= CURRENT_TIMESTAMP - interval '200 days' \
         GROUP BY 1, currency",
        &[],
    )
    .await?;
    let tenant_days = fetch_json(
        conn,
        "SELECT jsonb_build_object( \
           'day', to_char(\"createdAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD'), \
           'n', count(*)) AS j \
         FROM \"Tenant\" \
         WHERE \"isSystem\" = false \
           AND \"createdAt\" >= CURRENT_TIMESTAMP - interval '200 days' \
         GROUP BY 1",
        &[],
    )
    .await?;

    let now = time::OffsetDateTime::now_utc();
    let now_ms = now.unix_timestamp() * 1000;
    let window_start_ms = now_ms - window_days * 86_400_000;
    let generated_at = now
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_string());

    // Revenue (Node buildRevenue) + counts + trials + churn +
    // topPlans + series subscription legs, one pass over subs.
    let mut by_currency: Vec<Value> = Vec::new();
    let mut currency_idx: Vec<String> = Vec::new();
    // Paying = distinct subscriptions paying for the plan OR for
    // billed add-ons (a trial-plan tenant with billed add-ons is
    // paying, whatever the plan leg says).
    let mut paying_ids: Vec<String> = Vec::new();
    let mut at_risk = 0i64;
    let mut basis = [0i64; 4]; // paySub, payTenant, riskSub, riskTenant
    // ACTIVE TRIAL PAST_DUE SUSPENDED CANCELLED EXPIRED PAYMENT_PENDING OTHER
    let mut counts = [0i64; 8];
    let (mut trial_active, mut trial_soon, mut trial_expired) = (0i64, 0i64, 0i64);
    let (mut churned, mut churn_base) = (0i64, 0i64);
    let mut churn_tenants: Vec<(String, Value)> = Vec::new();
    let mut plan_rows: Vec<Value> = Vec::new();
    let mut plan_keys: Vec<String> = Vec::new();
    // Series months: last 6 Dhaka months ending current.
    let mut month_keys: Vec<String> = Vec::new();
    {
        let (y, m, _d) = civil_from_days((now_ms + 6 * 3_600_000).div_euclid(86_400_000));
        for back in (0..6).rev() {
            let total = y * 12 + (m - 1) - back;
            month_keys.push(format!("{:04}-{:02}", total / 12, total % 12 + 1));
        }
    }
    let month_pos = |key: &str| month_keys.iter().position(|k| k == key);
    let mut series_new_subs = [0i64; 6];
    let mut series_churned = [0i64; 6];

    for sub in &subs {
        let status = sub["status"].as_str().unwrap_or_default();
        let tenant_status = sub["tenantStatus"].as_str().unwrap_or_default();
        // Unknown stored statuses land in OTHER so bucket sum
        // always equals total (cycle-11: total 3, every bucket 0).
        counts[count_bucket(status).unwrap_or(7)] += 1;
        let cents = monthly_cents(
            &sub["price"],
            sub["interval"].as_str().unwrap_or("MONTHLY"),
            sub["intervalDays"].as_i64(),
        );
        let (state, source) = revenue_state(status, tenant_status);
        if state != 0 {
            let currency = sub["currency"].as_str().unwrap_or("BDT").to_string();
            let idx = currency_row_idx(&mut by_currency, &mut currency_idx, &currency);
            if state == 2 {
                let sub_id = sub["id"].as_str().unwrap_or_default().to_string();
                if !paying_ids.contains(&sub_id) {
                    paying_ids.push(sub_id);
                }
                by_currency[idx]["subscriptions"] =
                    json!(by_currency[idx]["subscriptions"].as_i64().unwrap_or(0) + 1);
                by_currency[idx]["mrrCents"] =
                    json!(by_currency[idx]["mrrCents"].as_i64().unwrap_or(0) + cents);
                basis[if source == "subscription" { 0 } else { 1 }] += 1;
                // topPlans (paying only).
                let plan = sub["planName"].as_str().unwrap_or("No plan");
                let version = sub["planVersion"].as_i64().unwrap_or(1);
                let key = format!(
                    "{plan}#{version}#{}",
                    sub["currency"].as_str().unwrap_or("BDT")
                );
                let pidx = match plan_keys.iter().position(|k| *k == key) {
                    Some(i) => i,
                    None => {
                        plan_keys.push(key);
                        plan_rows.push(json!({
                            "plan": plan, "version": version,
                            "currency": sub["currency"].as_str().unwrap_or("BDT"),
                            "tenants": 0, "mrrCents": 0,
                        }));
                        plan_rows.len() - 1
                    }
                };
                plan_rows[pidx]["tenants"] =
                    json!(plan_rows[pidx]["tenants"].as_i64().unwrap_or(0) + 1);
                plan_rows[pidx]["mrrCents"] =
                    json!(plan_rows[pidx]["mrrCents"].as_i64().unwrap_or(0) + cents);
            } else {
                at_risk += 1;
                by_currency[idx]["atRiskCents"] =
                    json!(by_currency[idx]["atRiskCents"].as_i64().unwrap_or(0) + cents);
                basis[if source == "subscription" { 2 } else { 3 }] += 1;
            }
        }
        if is_trial(status, tenant_status) {
            trial_active += 1;
            if let Some(ends) = sub["trialEndsAt"].as_str().and_then(iso_ms) {
                if ends < now_ms {
                    trial_expired += 1;
                } else if ends <= now_ms + 7 * 86_400_000 {
                    trial_soon += 1;
                }
            }
        }
        let started = sub["startedAt"].as_str().and_then(iso_ms);
        let ended_raw = sub["endedAt"]
            .as_str()
            .or_else(|| sub["canceledAt"].as_str());
        let ended = ended_raw.and_then(iso_ms);
        // Node churnStats base: started <= end && (no end || end >= start).
        if started.is_some_and(|s| s <= now_ms) && ended.is_none_or(|e| e >= window_start_ms) {
            churn_base += 1;
        }
        if let Some(e) = ended {
            if e >= window_start_ms && e <= now_ms {
                churned += 1;
                let ended_at = ended_raw.unwrap_or_default().to_string();
                churn_tenants.push((
                    ended_at.clone(),
                    json!({
                        "tenantId": sub["tenantId"].as_str().unwrap_or_default(),
                        "tenantSlug": sub["tenantSlug"].as_str().unwrap_or_default(),
                        "tenantName": sub["tenantName"].as_str()
                            .unwrap_or_else(|| sub["tenantId"].as_str().unwrap_or_default()),
                        "tenantStatus": tenant_status,
                        "planVersionId": sub["planVersionId"],
                        "planName": sub["planName"],
                        "endedAt": ended_at,
                        "cause": if sub["endedAt"].is_string() { "ended" } else { "canceled" },
                    }),
                ));
            }
            if let Some(i) = month_pos(&dhaka_month(e)) {
                series_churned[i] += 1;
            }
        }
        if let Some(i) = started.and_then(|s| month_pos(&dhaka_month(s))) {
            series_new_subs[i] += 1;
        }
    }
    churn_tenants.sort_by(|a, b| a.0.cmp(&b.0));

    // Billed add-on MRR leg (see query above): past-due legs are
    // at-risk like plan price; terminal subscriptions bill
    // nothing; every other live billed add-on is MRR and makes
    // its subscription a paying subscription.
    for addon in &billed_addons {
        let status = addon["status"].as_str().unwrap_or_default();
        let tenant_status = addon["tenantStatus"].as_str().unwrap_or_default();
        let (state, _) = revenue_state(status, tenant_status);
        if matches!(status, "CANCELLED" | "CANCELED" | "EXPIRED" | "SUSPENDED") {
            continue;
        }
        let cents = billed_addon_cents(
            &addon["price"],
            addon["interval"].as_str().unwrap_or("MONTHLY"),
            addon["intervalDays"].as_i64(),
            addon["quantity"].as_i64().unwrap_or(1),
        );
        if cents <= 0 {
            continue;
        }
        let currency = addon["currency"].as_str().unwrap_or("BDT").to_string();
        let idx = currency_row_idx(&mut by_currency, &mut currency_idx, &currency);
        if state == 1 {
            by_currency[idx]["atRiskCents"] =
                json!(by_currency[idx]["atRiskCents"].as_i64().unwrap_or(0) + cents);
        } else {
            by_currency[idx]["mrrCents"] =
                json!(by_currency[idx]["mrrCents"].as_i64().unwrap_or(0) + cents);
            by_currency[idx]["addOnMrrCents"] =
                json!(by_currency[idx]["addOnMrrCents"].as_i64().unwrap_or(0) + cents);
            let sub_id = addon["subscriptionId"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            if !paying_ids.contains(&sub_id) {
                paying_ids.push(sub_id);
                by_currency[idx]["subscriptions"] =
                    json!(by_currency[idx]["subscriptions"].as_i64().unwrap_or(0) + 1);
            }
        }
    }
    let paying = paying_ids.len() as i64;

    by_currency.sort_by(|a, b| {
        a["currency"]
            .as_str()
            .unwrap_or_default()
            .cmp(b["currency"].as_str().unwrap_or_default())
    });
    let revenue_rows: Vec<Value> = by_currency
        .iter()
        .map(|r| {
            let mrr_cents = r["mrrCents"].as_i64().unwrap_or(0);
            json!({
                "currency": r["currency"],
                "mrr": round_money(mrr_cents as f64 / 100.0),
                "arr": round_money(mrr_cents as f64 * 12.0 / 100.0),
                // The billed add-on share of MRR, named so the
                // console never presents it as plan revenue.
                "addOnMrr": round_money(
                    r["addOnMrrCents"].as_i64().unwrap_or(0) as f64 / 100.0
                ),
                "subscriptions": r["subscriptions"],
                "atRiskMrr": round_money(r["atRiskCents"].as_i64().unwrap_or(0) as f64 / 100.0),
            })
        })
        .collect();

    // Collections + outstanding (Node sorting/primary rules).
    let mut collected_rows: Vec<Value> = collected
        .iter()
        .map(|r| {
            json!({
                "currency": r["currency"].as_str().unwrap_or("BDT"),
                "amount": round_money(money_f64(&r["amount"])),
                "payments": r["payments"].as_i64().unwrap_or(0),
            })
        })
        .collect();
    collected_rows.sort_by(|a, b| {
        money_f64(&b["amount"])
            .partial_cmp(&money_f64(&a["amount"]))
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                a["currency"]
                    .as_str()
                    .unwrap_or_default()
                    .cmp(b["currency"].as_str().unwrap_or_default())
            })
    });
    let collected_count: i64 = collected_rows
        .iter()
        .map(|r| r["payments"].as_i64().unwrap_or(0))
        .sum();
    let mut outstanding_rows: Vec<Value> = outstanding
        .iter()
        .map(|r| {
            json!({
                "currency": r["currency"].as_str().unwrap_or("BDT"),
                "openCount": r["openCount"].as_i64().unwrap_or(0),
                "openAmount": round_money(money_f64(&r["openAmount"])),
                "overdueCount": r["overdueCount"].as_i64().unwrap_or(0),
                "overdueAmount": round_money(money_f64(&r["overdueAmount"])),
            })
        })
        .collect();
    outstanding_rows.sort_by(|a, b| {
        money_f64(&b["openAmount"])
            .partial_cmp(&money_f64(&a["openAmount"]))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    // Node: primaryCurrency = revenue.byCurrency[0] (currency-sorted)
    // ?? outstanding[0] ?? 'BDT'.
    let primary_currency = revenue_rows
        .first()
        .and_then(|r| r["currency"].as_str())
        .or_else(|| {
            outstanding_rows
                .first()
                .and_then(|r| r["currency"].as_str())
        })
        .unwrap_or("BDT")
        .to_string();
    let primary_outstanding = outstanding_rows.first().cloned().unwrap_or_else(|| {
        json!({"currency": primary_currency.clone(), "openCount": 0, "openAmount": 0,
               "overdueCount": 0, "overdueAmount": 0})
    });

    // Series collected (primary currency) + new tenants.
    let mut series_collected = [0f64; 6];
    for row in &payment_days {
        if row["currency"].as_str().unwrap_or("BDT") != primary_currency {
            continue;
        }
        if let Some(ms) = row["day"].as_str().and_then(iso_ms) {
            // Day bucket is UTC midnight; +12h lands inside the same
            // Dhaka day for month attribution of that UTC day's sum.
            if let Some(i) = month_pos(&dhaka_month(ms + 12 * 3_600_000)) {
                series_collected[i] += money_f64(&row["amount"]);
            }
        }
    }
    let mut series_new_tenants = [0i64; 6];
    for row in &tenant_days {
        if let Some(i) = row["day"]
            .as_str()
            .and_then(iso_ms)
            .and_then(|ms| month_pos(&dhaka_month(ms + 12 * 3_600_000)))
        {
            series_new_tenants[i] += row["n"].as_i64().unwrap_or(0);
        }
    }
    let months: Vec<Value> = month_keys
        .iter()
        .enumerate()
        .map(|(i, month)| {
            json!({
                "month": month,
                "collected": round_money(series_collected[i]),
                "newTenants": series_new_tenants[i],
                "newSubscriptions": series_new_subs[i],
                "churned": series_churned[i],
            })
        })
        .collect();

    plan_rows.sort_by(|a, b| {
        b["mrrCents"]
            .as_i64()
            .unwrap_or(0)
            .cmp(&a["mrrCents"].as_i64().unwrap_or(0))
            .then_with(|| {
                a["plan"]
                    .as_str()
                    .unwrap_or_default()
                    .cmp(b["plan"].as_str().unwrap_or_default())
            })
    });
    let top_plans: Vec<Value> = plan_rows
        .iter()
        .map(|r| {
            json!({
                "plan": r["plan"], "version": r["version"],
                "currency": r["currency"], "tenants": r["tenants"],
                "mrr": round_money(r["mrrCents"].as_i64().unwrap_or(0) as f64 / 100.0),
            })
        })
        .collect();

    let by_status = &legacy["tenants"]["byStatus"];
    let tcount = |k: &str| by_status[k].as_i64().unwrap_or(0);
    let total_subs = subs.len() as i64;
    let mut out = legacy.clone();
    out["generatedAt"] = json!(generated_at);
    out["windowDays"] = json!(window_days);
    out["revenue"] = json!({
        "byCurrency": revenue_rows,
        "paying": paying,
        "atRisk": at_risk,
        "primaryCurrency": primary_currency.clone(),
        "basis": {
            "payingFromSubscription": basis[0],
            "payingFromTenant": basis[1],
            "atRiskFromSubscription": basis[2],
            "atRiskFromTenant": basis[3],
        },
    });
    out["subscriptions"] = json!({
        "total": total_subs,
        "counts": {
            "ACTIVE": counts[0], "TRIAL": counts[1], "PAST_DUE": counts[2],
            "SUSPENDED": counts[3], "CANCELLED": counts[4], "EXPIRED": counts[5],
            "PAYMENT_PENDING": counts[6], "OTHER": counts[7],
        },
        "byStatus": legacy["subscriptions"]["byStatus"].clone(),
    });
    let tenant_total = legacy["tenants"]["total"].as_i64().unwrap_or(0);
    let tenant_known = tcount("ACTIVE")
        + tcount("TRIAL")
        + tcount("PAST_DUE")
        + tcount("SUSPENDED")
        + tcount("PENDING_VERIFICATION")
        + tcount("PROVISIONING")
        + tcount("PAYMENT_PENDING")
        + tcount("CANCELLED")
        + tcount("DELETED");
    out["tenants"] = json!({
        "total": tenant_total,
        "byStatus": legacy["tenants"]["byStatus"].clone(),
        "active": tcount("ACTIVE"),
        "trial": tcount("TRIAL"),
        "pastDue": tcount("PAST_DUE"),
        "suspended": tcount("SUSPENDED"),
        "pending": tcount("PENDING_VERIFICATION") + tcount("PROVISIONING")
            + tcount("PAYMENT_PENDING"),
        "cancelled": tcount("CANCELLED"),
        "deleted": tcount("DELETED"),
        // Breakdown fields + other always sum to total.
        "other": (tenant_total - tenant_known).max(0),
    });
    out["trials"] = json!({
        "active": trial_active, "endingSoon": trial_soon, "expired": trial_expired,
    });
    out["churn"] = json!({
        "churned": churned,
        "base": churn_base,
        "rate": if churn_base > 0 {
            json!((churned as f64 / churn_base as f64 * 100.0).round() as i64)
        } else {
            Value::Null
        },
        "tenants": churn_tenants.into_iter().map(|(_, v)| v).collect::<Vec<_>>(),
    });
    out["conversion"] = json!({
        "paying": paying,
        "total": total_subs,
        "rate": if total_subs > 0 {
            json!((paying as f64 / total_subs as f64 * 100.0).round() as i64)
        } else {
            Value::Null
        },
    });
    out["collections"] = json!({
        "windowDays": window_days,
        "payments": collected_count,
        "byCurrency": collected_rows,
        "outstanding": {
            "open": {
                "count": primary_outstanding["openCount"].clone(),
                "amount": primary_outstanding["openAmount"].clone(),
                "currency": primary_outstanding["currency"].clone(),
            },
            "overdue": {
                "count": primary_outstanding["overdueCount"].clone(),
                "amount": primary_outstanding["overdueAmount"].clone(),
                "currency": primary_outstanding["currency"].clone(),
            },
            "byCurrency": outstanding_rows,
        },
    });
    out["series"] = json!({ "primaryCurrency": primary_currency, "months": months });
    out["topPlans"] = json!(top_plans);
    Ok(out)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use serde_json::json;

    use super::{
        billed_addon_cents, count_bucket, currency_row_idx, dhaka_month, is_trial, iso_ms,
        monthly_cents, revenue_state, shape_overview,
    };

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
        assert_eq!(iso_ms("1970-01-02"), Some(86_400_000));
        assert_eq!(iso_ms("2026-12-27T00:00:00.000Z"), Some(1_798_329_600_000));
        // 2026-12-31 20:00 UTC = 2027-01-01 02:00 Dhaka.
        assert_eq!(dhaka_month(1_798_747_200_000), "2027-01");
        assert_eq!(monthly_cents(&json!("1200"), "YEARLY", None), 10_000);
        assert_eq!(monthly_cents(&json!("500"), "ONE_TIME", None), 0);
        assert_eq!(revenue_state("TRIAL", "ACTIVE"), (2, "tenant"));
        assert_eq!(revenue_state("CANCELLED", "ACTIVE"), (0, ""));
        // Metrics-vs-billing truth (2026-12-27): PAYMENT_PENDING
        // subscriptions and CANCELED spelling must not vanish,
        // a TRIAL tenant counts as an active trial, and billed
        // add-ons carry monthly-equivalent MRR.
        assert_eq!(revenue_state("CANCELED", "ACTIVE"), (0, ""));
        assert_eq!(count_bucket("PAYMENT_PENDING"), Some(6));
        assert_eq!(count_bucket("CANCELED"), count_bucket("CANCELLED"));
        assert_eq!(count_bucket("WHATEVER"), None);
        assert_eq!(count_bucket("active"), Some(0));
        assert_eq!(count_bucket(" Payment_Pending "), Some(6));
        // Totals are bucket sums, CANCELED folds into CANCELLED.
        let shaped = shape_overview(json!({
            "tenants": {"total": 99, "byStatus": {"ACTIVE": 2, "canceled": 1, "TRIAL": 1}},
            "subscriptions": {"total": 99, "byStatus": {"active": 3}}
        }));
        assert_eq!(shaped["tenants"]["total"], json!(4));
        assert_eq!(shaped["tenants"]["byStatus"]["CANCELLED"], json!(1));
        assert_eq!(shaped["subscriptions"]["total"], json!(3));
        assert_eq!(shaped["subscriptions"]["byStatus"]["ACTIVE"], json!(3));
        assert!(is_trial("PAYMENT_PENDING", "TRIAL"));
        assert!(is_trial("TRIAL", "ACTIVE"));
        assert!(!is_trial("ACTIVE", "ACTIVE"));
        assert_eq!(
            billed_addon_cents(&json!("499"), "MONTHLY", None, 1),
            49_900
        );
        assert_eq!(
            billed_addon_cents(&json!("1200"), "YEARLY", None, 2),
            20_000
        );
        assert_eq!(billed_addon_cents(&json!("999"), "ONE_TIME", None, 1), 0);
        let mut rows = Vec::new();
        let mut idx = Vec::new();
        assert_eq!(currency_row_idx(&mut rows, &mut idx, "BDT"), 0);
        assert_eq!(currency_row_idx(&mut rows, &mut idx, "BDT"), 0);
        assert_eq!(rows[0]["addOnMrrCents"], json!(0));
        let empty = shape_overview(json!(null));
        assert_eq!(empty["tenants"]["total"], json!(0));
        assert_eq!(empty["jobs"]["outboxPending"], json!(0));
    }
}
