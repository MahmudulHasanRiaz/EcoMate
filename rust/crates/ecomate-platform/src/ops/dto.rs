//! Ops pure rules (Node search.controller.ts + metrics shaping).

use serde_json::Value;

/// Search q: required, 2–100 chars (Node contract comment).
pub fn validate_search_q(q: Option<&str>) -> Result<String, &'static str> {
    let q = q.unwrap_or("").trim();
    if q.chars().count() < 2 || q.chars().count() > 100 {
        return Err("q must be 2-100 characters");
    }
    Ok(q.to_string())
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
