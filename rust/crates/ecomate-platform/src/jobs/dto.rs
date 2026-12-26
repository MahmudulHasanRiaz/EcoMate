//! Jobs pure rules: platform interval-job registry (Node
//! jobs/*.service.ts env contracts from inventory/env-vars.csv)
//! and X.509 validity parsing for the TLS probe.

use serde_json::{Value, json};

/// Job name: lowercase kebab identifier.
pub fn job_name_ok(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// One platform interval job.
pub struct JobSpec {
    pub name: &'static str,
    pub description: &'static str,
    /// Env var that disables the interval (`=false`); None = always on.
    pub enabled_env: Option<&'static str>,
    /// Env var carrying the interval in ms; None = fixed cadence.
    pub interval_env: Option<&'static str>,
    pub default_interval_ms: Option<i64>,
}

/// Registry mirrored from the Node interval services. `run`
/// executes the job's check/sweep leg (see repo.rs); destructive
/// lifecycle legs (tenant purge, billing transitions) report
/// findings only and never mutate from a generic run.
pub const JOBS: &[JobSpec] = &[
    JobSpec {
        name: "billing-jobs",
        description: "Billing lifecycle sweep (overdue invoices, past-due tenants)",
        enabled_env: Some("BILLING_JOBS_ENABLED"),
        interval_env: Some("BILLING_JOBS_INTERVAL_MS"),
        default_interval_ms: None,
    },
    JobSpec {
        name: "tls-health",
        description: "TLS certificate probe for tenant domains",
        enabled_env: Some("TLS_PROBE_ENABLED"),
        interval_env: Some("TLS_PROBE_INTERVAL_MS"),
        default_interval_ms: None,
    },
    JobSpec {
        name: "job-watcher",
        description: "Failed/stuck job watcher (provisioning, outbox, ad dispatch)",
        enabled_env: Some("JOB_WATCHER_ENABLED"),
        interval_env: Some("JOB_WATCHER_INTERVAL_MS"),
        default_interval_ms: None,
    },
    JobSpec {
        name: "usage-refresh",
        description: "Usage metering freshness check",
        enabled_env: None,
        interval_env: None,
        default_interval_ms: None,
    },
    JobSpec {
        name: "tenant-purge",
        description: "Soft-deleted tenant purge sweep (report only on manual run)",
        enabled_env: Some("TENANT_PURGE_ENABLED"),
        interval_env: None,
        default_interval_ms: None,
    },
    JobSpec {
        name: "provisioning-sweep",
        description: "Stale provisioning job sweep",
        enabled_env: None,
        interval_env: None,
        default_interval_ms: None,
    },
    JobSpec {
        name: "custom-domain-poll",
        description: "Custom-domain verification poll",
        enabled_env: Some("CUSTOM_DOMAIN_POLL_ENABLED"),
        interval_env: None,
        default_interval_ms: None,
    },
    JobSpec {
        name: "ad-dispatch",
        description: "Ad dispatch retry queue",
        enabled_env: Some("AD_DISPATCH_ENABLED"),
        interval_env: Some("AD_DISPATCH_INTERVAL_MS"),
        default_interval_ms: None,
    },
];

pub fn job_spec(name: &str) -> Option<&'static JobSpec> {
    JOBS.iter().find(|j| j.name == name)
}

fn env_enabled(spec: &JobSpec, env: &dyn Fn(&str) -> Option<String>) -> bool {
    match spec.enabled_env {
        None => true,
        Some(var) => env(var).map(|v| v != "false").unwrap_or(true),
    }
}

fn env_interval(spec: &JobSpec, env: &dyn Fn(&str) -> Option<String>) -> Option<i64> {
    spec.interval_env
        .and_then(env)
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|n| *n > 0)
        .or(spec.default_interval_ms)
}

/// Status view of one job (env-derived enablement/interval).
/// lastRunAt/lastResult/lastError are the console JobRun contract;
/// handlers overlay real history rows onto these defaults.
pub fn job_status(spec: &JobSpec, env: &dyn Fn(&str) -> Option<String>) -> Value {
    json!({
        "name": spec.name,
        "description": spec.description,
        "enabled": env_enabled(spec, env),
        "intervalMs": env_interval(spec, env),
        "lastRunAt": Value::Null,
        "lastResult": Value::Null,
        "lastError": Value::Null,
    })
}

/// Console run contract {counts, errors} derived from a sweep
/// result object: numeric fields become counts, a `failed` array
/// becomes error strings. (Root fix: run previously returned
/// {name,startedAt,result} and the console read result.counts /
/// result.errors off undefined — "reading 'map'" class error.)
pub fn run_counts_errors(result: &Value) -> (Value, Vec<String>) {
    let mut counts = serde_json::Map::new();
    let mut errors: Vec<String> = Vec::new();
    if let Some(obj) = result.as_object() {
        for (key, value) in obj {
            match value {
                Value::Number(n) => {
                    counts.insert(key.clone(), Value::Number(n.clone()));
                }
                Value::Array(items) if key == "failed" || key == "errors" => {
                    for item in items {
                        match item {
                            Value::String(text) => errors.push(text.clone()),
                            other => {
                                let tenant = other["tenantId"].as_str().unwrap_or("");
                                let error =
                                    other["error"].as_str().unwrap_or("failed");
                                errors.push(if tenant.is_empty() {
                                    error.to_string()
                                } else {
                                    format!("{tenant}: {error}")
                                });
                            }
                        }
                    }
                    counts.insert(
                        format!("{key}Count"),
                        json!(items.len()),
                    );
                }
                Value::Array(items) => {
                    counts.insert(format!("{key}Count"), json!(items.len()));
                }
                _ => {}
            }
        }
    }
    (Value::Object(counts), errors)
}

/// TLS expiry alert threshold (Node TLS_EXPIRY_ALERT_DAYS).
pub fn tls_alert_days(env: &dyn Fn(&str) -> Option<String>) -> i64 {
    env("TLS_EXPIRY_ALERT_DAYS")
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|n| (0..=3650).contains(n))
        .unwrap_or(14)
}

// ---- X.509 validity (DER) -------------------------------------
// Certificate ::= SEQUENCE { tbsCertificate, signatureAlgorithm,
// signatureValue }; TBSCertificate ::= SEQUENCE { [0] version
// OPTIONAL, serialNumber, signature, issuer, validity, ... };
// Validity ::= SEQUENCE { notBefore, notAfter } of
// UTCTime (0x17, YYMMDDHHMMSSZ) / GeneralizedTime (0x18,
// YYYYMMDDHHMMSSZ). Only the validity window is extracted.

fn read_tlv(data: &[u8], offset: usize) -> Option<(u8, usize, usize)> {
    // (tag, content_start, content_end)
    let tag = *data.get(offset)?;
    let first_len = *data.get(offset + 1)?;
    let (len, header) = if first_len & 0x80 == 0 {
        (first_len as usize, 2)
    } else {
        let n = (first_len & 0x7f) as usize;
        if n == 0 || n > 4 {
            return None;
        }
        let mut len = 0usize;
        for i in 0..n {
            len = (len << 8) | *data.get(offset + 2 + i)? as usize;
        }
        (len, 2 + n)
    };
    let start = offset + header;
    let end = start.checked_add(len)?;
    if end > data.len() {
        return None;
    }
    Some((tag, start, end))
}

fn parse_time(tag: u8, text: &str) -> Option<String> {
    let digits: String = text.chars().take_while(|c| c.is_ascii_digit()).collect();
    let (year, rest) = match tag {
        0x17 if digits.len() >= 12 => {
            let yy: i64 = digits.get(0..2)?.parse().ok()?;
            // RFC 5280: YY < 50 => 20YY, else 19YY.
            (if yy < 50 { 2000 + yy } else { 1900 + yy }, &digits[2..])
        }
        0x18 if digits.len() >= 14 => (digits.get(0..4)?.parse::<i64>().ok()?, &digits[4..]),
        _ => return None,
    };
    if rest.len() < 10 {
        return None;
    }
    Some(format!(
        "{year:04}-{}-{}T{}:{}:{}Z",
        &rest[0..2],
        &rest[2..4],
        &rest[4..6],
        &rest[6..8],
        &rest[8..10]
    ))
}

/// (notBefore, notAfter) ISO instants from a DER certificate.
pub fn cert_validity(der: &[u8]) -> Option<(String, String)> {
    let (tag, cert_start, _) = read_tlv(der, 0)?;
    if tag != 0x30 {
        return None;
    }
    let (tag, tbs_start, tbs_end) = read_tlv(der, cert_start)?;
    if tag != 0x30 {
        return None;
    }
    let mut offset = tbs_start;
    // Optional [0] EXPLICIT version.
    let (tag, _, end) = read_tlv(der, offset)?;
    if tag == 0xa0 {
        offset = end;
    }
    // serialNumber, signature, issuer — skip three TLVs.
    for _ in 0..3 {
        let (_, _, end) = read_tlv(der, offset)?;
        offset = end;
    }
    if offset >= tbs_end {
        return None;
    }
    let (tag, validity_start, _) = read_tlv(der, offset)?;
    if tag != 0x30 {
        return None;
    }
    let (tag_a, a_start, a_end) = read_tlv(der, validity_start)?;
    let not_before = parse_time(tag_a, std::str::from_utf8(&der[a_start..a_end]).ok()?)?;
    let (tag_b, b_start, b_end) = read_tlv(der, a_end)?;
    let not_after = parse_time(tag_b, std::str::from_utf8(&der[b_start..b_end]).ok()?)?;
    Some((not_before, not_after))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn run_shape_counts_errors() {
        let (counts, errors) = run_counts_errors(&json!({
            "total": 4, "refreshed": 3,
            "failed": [{"tenantId": "t1", "error": "boom"}],
            "note": "x", "mutated": false
        }));
        assert_eq!(counts["total"], json!(4));
        assert_eq!(counts["failedCount"], json!(1));
        assert_eq!(errors, vec!["t1: boom".to_string()]);
        let (counts, errors) = run_counts_errors(&json!({"rowsToday": 2}));
        assert_eq!(counts["rowsToday"], json!(2));
        assert!(errors.is_empty());
    }

    #[test]
    fn job_names() {
        assert!(job_name_ok("tls-health"));
        assert!(!job_name_ok("TLS Health"));
        assert!(job_spec("billing-jobs").is_some());
        assert!(job_spec("nope").is_none());
    }

    fn tlv(tag: u8, content: &[u8]) -> Vec<u8> {
        let mut out = vec![tag];
        if content.len() < 128 {
            out.push(content.len() as u8);
        } else {
            out.push(0x81);
            out.push(content.len() as u8);
        }
        out.extend_from_slice(content);
        out
    }

    #[test]
    fn cert_validity_parse() {
        let validity = tlv(
            0x30,
            &[tlv(0x17, b"260101000000Z"), tlv(0x17, b"270101000000Z")].concat(),
        );
        let tbs = tlv(
            0x30,
            &[
                tlv(0xa0, &tlv(0x02, &[2])),
                tlv(0x02, &[1, 2, 3]),
                tlv(0x30, &[]),
                tlv(0x30, &[]),
                validity,
            ]
            .concat(),
        );
        let cert = tlv(0x30, &[tbs, tlv(0x30, &[]), tlv(0x03, &[0])].concat());
        let (from, to) = cert_validity(&cert).unwrap();
        assert_eq!(from, "2026-01-01T00:00:00Z");
        assert_eq!(to, "2027-01-01T00:00:00Z");
        assert!(cert_validity(&[0x30, 0x00]).is_none());
    }
}
