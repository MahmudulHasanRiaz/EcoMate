//! Ops pure rules (Node search.controller.ts + metrics shaping).

use serde_json::{Value, json};

/// Search q: required, 2–100 chars (Node contract comment).
pub fn validate_search_q(q: Option<&str>) -> Result<String, &'static str> {
    let q = q.unwrap_or("").trim();
    if q.chars().count() < 2 || q.chars().count() > 100 {
        return Err("q must be 2-100 characters");
    }
    Ok(q.to_string())
}

/// Search limit: Node default 5; task contract clamps 1..=50.
pub fn clamp_search_limit(raw: Option<&str>) -> i64 {
    raw.and_then(|v| v.trim().parse::<i64>().ok())
        .unwrap_or(5)
        .clamp(1, 50)
}

/// Metrics window: Node windowDays() — default 30, clamp 1..=365.
pub fn clamp_window_days(raw: Option<&str>) -> i64 {
    raw.and_then(|v| v.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite())
        .map(|v| v.floor() as i64)
        .unwrap_or(30)
        .clamp(1, 365)
}

/// Searchable types (the 4 real ones) with console labels, in
/// palette order. Status vocabularies mirror the backend enums
/// (Node TYPE_DEFS / FE TYPE_STATUSES).
pub const SEARCH_TYPES: [(&str, &str, &[&str]); 4] = [
    (
        "tenant",
        "Tenants",
        &[
            "PENDING_VERIFICATION",
            "PROVISIONING",
            "TRIAL",
            "ACTIVE",
            "PAST_DUE",
            "SUSPENDED",
            "CANCELLED",
            "DELETED",
        ],
    ),
    ("user", "Users", &["ACTIVE", "DISABLED"]),
    (
        "invoice",
        "Invoices",
        &["DRAFT", "OPEN", "PAID", "VOID", "UNCOLLECTIBLE"],
    ),
    (
        "lead",
        "Leads",
        &[
            "NEW",
            "CONTACTED",
            "QUALIFIED",
            "DEMO_SCHEDULED",
            "WON",
            "LOST",
            "CLOSED",
        ],
    ),
];

/// Console destinations served by the search API itself, so ⌘K
/// finds pages/settings even if the frontend catalogue drifts.
/// Announcements has no console surface or table yet — it is
/// deliberately absent rather than a dead link (gap, cycle-15/16).
pub const DESTINATIONS: &[(&str, &str, &str)] = &[
    ("Overview", "/", "dashboard home"),
    ("Tenants", "/tenants", "stores clients"),
    ("Leads", "/leads", "sales pipeline"),
    ("Inbox", "/inbox", "messages support sales chat"),
    ("Billing", "/billing", "invoices payments coupons proofs"),
    ("Plans", "/plans", "pricing packages"),
    ("Features", "/features", "catalogue flags"),
    ("Add-ons", "/add-ons", "modules extras"),
    ("Rate cards", "/pricing/rate-cards", "pricing rates costs"),
    ("Margin", "/pricing/margin", "pricing profit floor"),
    ("What-if", "/pricing/what-if", "pricing simulation simulate"),
    ("Approvals", "/pricing/approvals", "pricing approve publish"),
    ("Domains", "/domains", "dns tls ssl custom domain"),
    ("Usage", "/usage", "limits meters"),
    ("Metrics", "/metrics", "stats health revenue"),
    ("Landing", "/landing", "website homepage"),
    ("Media", "/media", "files images uploads library"),
    ("Case studies", "/case-studies", "website stories"),
    ("Blog", "/blog", "posts articles website"),
    ("Client Reviews", "/client-reviews", "reviews website"),
    ("Users", "/users", "operators team roles invites"),
    ("Audit", "/audit", "log history actions activity"),
    ("Account", "/account", "profile password"),
    (
        "Help & tutorials",
        "/help",
        "help tutorial guide documentation",
    ),
    ("Settings", "/settings", "config platform"),
    (
        "Settings · Branding",
        "/settings/branding",
        "settings logo name colour",
    ),
    (
        "Settings · Trial defaults",
        "/settings/trial",
        "settings trial days grace",
    ),
    (
        "Settings · Payment methods",
        "/settings/payment-methods",
        "settings bkash nagad bank gateway",
    ),
    ("Settings · Tax", "/settings/tax", "settings vat"),
    (
        "Settings · Platform email (SMTP)",
        "/settings/smtp",
        "settings smtp mail email",
    ),
    (
        "Settings · Tenant email pricing",
        "/settings/saas-smtp",
        "settings email price expiry",
    ),
    (
        "Settings · Platform SMS gateway",
        "/settings/sms-gateway",
        "settings sms provider sender",
    ),
    (
        "Settings · Tenant SMS pricing",
        "/settings/saas-sms",
        "settings sms price expiry",
    ),
    (
        "Settings · OAuth",
        "/settings/oauth",
        "settings google github facebook login",
    ),
    (
        "Settings · Security",
        "/settings/security",
        "settings mfa two factor 2fa policy",
    ),
    (
        "Settings · Inbox channels",
        "/settings/inbox-channels",
        "settings messenger whatsapp instagram meta",
    ),
    (
        "Settings · Sales & support inbox",
        "/settings/console-inbox",
        "settings console inbox channels",
    ),
    (
        "Settings · Maintenance",
        "/settings/maintenance",
        "settings maintenance mode",
    ),
    (
        "Settings · Media storage",
        "/settings/media",
        "settings storage driver r2 volume",
    ),
];

fn is_subsequence(needle: &str, haystack: &str) -> bool {
    let mut chars = haystack.chars();
    needle.chars().all(|n| chars.any(|h| h == n))
}

/// Fuzzy destination match: every query token must appear in
/// label+keywords, or the compact query is a subsequence of the
/// compact label ("smtp", "whatif", "ratecard" all land).
/// Prefix matches rank first.
pub fn match_destinations(q: &str, limit: usize) -> Vec<Value> {
    let query = q.trim().to_lowercase();
    if query.is_empty() {
        return Vec::new();
    }
    let tokens: Vec<&str> = query
        .split(|c: char| c.is_whitespace() || c == '-' || c == '_')
        .filter(|t| !t.is_empty())
        .collect();
    let compact_q: String = query.chars().filter(|c| c.is_alphanumeric()).collect();
    let mut scored: Vec<(i64, Value)> = Vec::new();
    for (label, link, keywords) in DESTINATIONS {
        let haystack = format!("{} {}", label.to_lowercase(), keywords);
        let compact_label: String = label
            .to_lowercase()
            .chars()
            .filter(|c| c.is_alphanumeric())
            .collect();
        let token_hit = !tokens.is_empty() && tokens.iter().all(|t| haystack.contains(t));
        let fuzzy_hit = compact_q.len() >= 3 && is_subsequence(&compact_q, &compact_label);
        if !token_hit && !fuzzy_hit {
            continue;
        }
        let score = if label.to_lowercase().starts_with(&query) {
            0
        } else if token_hit {
            1
        } else {
            2
        };
        scored.push((
            score,
            json!({
                "type": "destination",
                "id": link,
                "title": label,
                "subtitle": "Console page",
                "status": "",
                "link": link,
            }),
        ));
    }
    scored.sort_by_key(|(score, _)| *score);
    scored.into_iter().take(limit).map(|(_, v)| v).collect()
}

/// Pure shape builder: raw rows ({id,title,subtitle,status}) per
/// type -> Node contract {q, groups:[{type,label,items:[{type,id,
/// title,subtitle,status,link}]}], total}. Empty groups omitted
/// (Node parity); unknown types in the input are ignored.
pub fn search_groups(
    q: &str,
    rows_by_type: &[(&str, Vec<Value>)],
    destinations: Vec<Value>,
) -> Value {
    let mut groups: Vec<Value> = Vec::new();
    let mut total: i64 = 0;
    for (type_id, label, _statuses) in SEARCH_TYPES {
        let Some((_, rows)) = rows_by_type.iter().find(|(t, _)| *t == type_id) else {
            continue;
        };
        if rows.is_empty() {
            continue;
        }
        let items: Vec<Value> = rows
            .iter()
            .map(|row| {
                let id = row["id"].as_str().unwrap_or_default();
                let link = match type_id {
                    "tenant" => format!("/tenants/{id}"),
                    "user" => "/users".to_string(),
                    "invoice" => "/billing?tab=invoices".to_string(),
                    _ => "/leads".to_string(),
                };
                json!({
                    "type": type_id,
                    "id": id,
                    "title": row["title"].as_str().unwrap_or_default(),
                    "subtitle": row["subtitle"].as_str().unwrap_or_default(),
                    "status": row["status"].as_str().unwrap_or_default(),
                    "link": link,
                })
            })
            .collect();
        total += items.len() as i64;
        groups.push(json!({ "type": type_id, "label": label, "items": items }));
    }
    if !destinations.is_empty() {
        total += destinations.len() as i64;
        groups.push(json!({
            "type": "destination", "label": "Pages & settings",
            "items": destinations,
        }));
    }
    json!({ "q": q, "groups": groups, "total": total })
}

fn label_value(v: &str) -> String {
    // Status vocabularies are enum-shaped; strip anything that
    // could break the exposition format regardless.
    v.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect()
}

fn gauge(out: &mut String, name: &str, help: &str, labels: &[(&str, &str)], value: &Value) {
    if !out.contains(&format!("# TYPE {name} ")) {
        out.push_str(&format!("# HELP {name} {help}\n# TYPE {name} gauge\n"));
    }
    let rendered = match value {
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        _ => "0".to_string(),
    };
    if labels.is_empty() {
        out.push_str(&format!("{name} {rendered}\n"));
    } else {
        let pairs: Vec<String> = labels
            .iter()
            .map(|(k, v)| format!("{k}=\"{}\"", label_value(v)))
            .collect();
        out.push_str(&format!("{name}{{{}}} {rendered}\n", pairs.join(",")));
    }
}

/// Prometheus text exposition from the overview aggregate.
/// Money gauges carry exact decimal text, never float rounding.
pub fn prometheus_text(overview: &Value) -> String {
    let mut out = String::new();
    gauge(
        &mut out,
        "ecomate_platform_tenants",
        "Tenants by status",
        &[],
        &overview["tenants"]["total"],
    );
    if let Some(map) = overview["tenants"]["byStatus"].as_object() {
        for (status, n) in map {
            gauge(
                &mut out,
                "ecomate_platform_tenants_by_status",
                "Tenants by status",
                &[("status", status)],
                n,
            );
        }
    }
    if let Some(map) = overview["subscriptions"]["byStatus"].as_object() {
        for (status, n) in map {
            gauge(
                &mut out,
                "ecomate_platform_subscriptions_by_status",
                "Subscriptions by status",
                &[("status", status)],
                n,
            );
        }
    }
    gauge(
        &mut out,
        "ecomate_platform_invoices_open",
        "Open invoices",
        &[],
        &overview["invoices"]["open"],
    );
    gauge(
        &mut out,
        "ecomate_platform_invoices_overdue",
        "Overdue open invoices",
        &[],
        &overview["invoices"]["overdue"],
    );
    gauge(
        &mut out,
        "ecomate_platform_invoice_open_total_bdt",
        "Open invoice total (BDT, exact)",
        &[],
        &overview["invoices"]["openTotal"],
    );
    gauge(
        &mut out,
        "ecomate_platform_invoice_paid_total_bdt",
        "Paid invoice total (BDT, exact)",
        &[],
        &overview["invoices"]["paidTotal"],
    );
    gauge(
        &mut out,
        "ecomate_platform_operators_active",
        "Active platform operators",
        &[],
        &overview["operators"]["active"],
    );
    gauge(
        &mut out,
        "ecomate_platform_leads",
        "Leads total",
        &[],
        &overview["leads"]["total"],
    );
    gauge(
        &mut out,
        "ecomate_platform_provisioning_pending",
        "Pending provisioning jobs",
        &[],
        &overview["jobs"]["provisioningPending"],
    );
    gauge(
        &mut out,
        "ecomate_platform_outbox_pending",
        "Unprocessed outbox events",
        &[],
        &overview["jobs"]["outboxPending"],
    );
    gauge(
        &mut out,
        "ecomate_platform_audit_events_24h",
        "Audit events in the last 24 hours",
        &[],
        &overview["auditLast24h"],
    );
    out
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn search_q_bounds() {
        assert!(validate_search_q(Some("ab")).is_ok());
        assert!(validate_search_q(Some("a")).is_err());
        assert!(validate_search_q(None).is_err());
        assert!(validate_search_q(Some(&"x".repeat(101))).is_err());
    }

    #[test]
    fn search_shape_and_clamps() {
        let out = search_groups(
            "ab",
            &[
                (
                    "tenant",
                    vec![json!({"id": "t1", "title": "Acme", "subtitle": "acme",
                                "status": "ACTIVE"})],
                ),
                ("user", vec![]),
                (
                    "invoice",
                    vec![json!({"id": "i1", "title": "INV-1",
                                "subtitle": "BDT 499", "status": "OPEN"})],
                ),
                ("bogus", vec![json!({"id": "x"})]),
            ],
            match_destinations("smtp", 5),
        );
        assert_eq!(out["q"], json!("ab"));
        assert_eq!(out["groups"][2]["type"], json!("destination"));
        assert!(out["total"].as_i64().unwrap() > 2);
        assert_eq!(out["groups"][0]["label"], json!("Tenants"));
        assert_eq!(out["groups"][0]["items"][0]["link"], json!("/tenants/t1"));
        assert_eq!(
            out["groups"][1]["items"][0]["link"],
            json!("/billing?tab=invoices")
        );
        assert_eq!(clamp_search_limit(None), 5);
        assert_eq!(clamp_search_limit(Some("0")), 1);
        assert_eq!(clamp_search_limit(Some("999")), 50);
        assert_eq!(clamp_window_days(None), 30);
        assert_eq!(clamp_window_days(Some("7")), 7);
        assert_eq!(clamp_window_days(Some("9999")), 365);
        assert_eq!(clamp_window_days(Some("junk")), 30);
    }

    #[test]
    fn destinations_fuzzy() {
        let hits = match_destinations("smtp", 5);
        assert!(hits.iter().any(|h| h["link"] == "/settings/smtp"));
        let hits = match_destinations("whatif", 5);
        assert!(hits.iter().any(|h| h["link"] == "/pricing/what-if"));
        let hits = match_destinations("margin", 5);
        assert_eq!(hits[0]["link"], json!("/pricing/margin"));
        assert!(match_destinations("zzzzqq", 5).is_empty());
        assert!(match_destinations("announcements", 5).is_empty());
    }

    #[test]
    fn prometheus_shape() {
        let overview = json!({
            "tenants": {"total": 3, "byStatus": {"ACTIVE": 2, "TRIAL": 1}},
            "subscriptions": {"byStatus": {"ACTIVE": 2}},
            "invoices": {"open": 1, "overdue": 0,
                         "openTotal": "499.5", "paidTotal": "1000"},
            "operators": {"active": 2},
            "leads": {"total": 5},
            "jobs": {"provisioningPending": 0, "outboxPending": 4},
            "auditLast24h": 9
        });
        let text = prometheus_text(&overview);
        assert!(text.contains("ecomate_platform_tenants 3\n"));
        assert!(text.contains("ecomate_platform_tenants_by_status{status=\"ACTIVE\"} 2\n"));
        assert!(text.contains("ecomate_platform_invoice_paid_total_bdt 1000\n"));
    }
}
