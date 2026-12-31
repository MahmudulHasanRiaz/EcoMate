//! Per-tenant inbox analytics configuration (P1 audit fix):
//! business hours, idle session boundary, timezone and SLA
//! targets. Stored as one JSON document in `SystemSetting`
//! under [`ANALYTICS_CONFIG_KEY`] (tenant scope, GeneralOnly).
//!
//! Missing/invalid config is a normal state: every field falls
//! back to the stated default (Asia/Dhaka, 09:00-21:00 daily,
//! 6h idle, 60m first-reply SLA, 24 business-hour resolution
//! SLA) — never a silent 24x7 wall-clock. Writes are strict:
//! [`normalize_analytics_config`] rejects malformed input so a
//! bad save can never poison the metrics; reads are lenient
//! ([`analytics_config_or_default`]) so a legacy/hand-edited
//! row degrades to defaults instead of breaking the report.

use serde_json::{Value, json};

pub const ANALYTICS_CONFIG_KEY: &str = "inbox_analytics_config";
pub const DEFAULT_TIMEZONE: &str = "Asia/Dhaka";
pub const DEFAULT_IDLE_TIMEOUT_HOURS: f64 = 6.0;
pub const DEFAULT_SLA_FIRST_REPLY_MINUTES: f64 = 60.0;
pub const DEFAULT_SLA_RESOLUTION_MINUTES: f64 = 1440.0;

const DAYS: [&str; 7] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

/// The full default document. Weekly hours are local
/// `[open, close]` "HH:MM" pairs, `null` = closed that day.
#[must_use]
pub fn default_analytics_config() -> Value {
    let day = json!(["09:00", "21:00"]);
    json!({
        "timezone": DEFAULT_TIMEZONE,
        "weeklyHours": {
            "mon": day, "tue": day, "wed": day, "thu": day,
            "fri": day, "sat": day, "sun": day,
        },
        "holidays": [],
        "idleTimeoutHours": DEFAULT_IDLE_TIMEOUT_HOURS,
        "slaFirstReplyMinutes": DEFAULT_SLA_FIRST_REPLY_MINUTES,
        "slaResolutionMinutes": DEFAULT_SLA_RESOLUTION_MINUTES,
    })
}

fn valid_hhmm(s: &str) -> Option<u32> {
    let (h, m) = s.split_once(':')?;
    if h.len() != 2 || m.len() != 2 {
        return None;
    }
    let h: u32 = h.parse().ok()?;
    let m: u32 = m.parse().ok()?;
    (h < 24 && m < 60).then_some(h * 60 + m)
}

fn valid_date(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && s[..4].parse::<i64>().is_ok()
        && matches!(s[5..7].parse::<u32>(), Ok(1..=12))
        && matches!(s[8..10].parse::<u32>(), Ok(1..=31))
}

/// Timezone names are validated against a conservative shape
/// here; PostgreSQL resolves the real zone in the business-
/// seconds function and an unknown zone falls back to
/// Asia/Dhaka there, so a typo can never break the report.
fn valid_timezone(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '_' | '-' | '+'))
}

fn positive_number(v: &Value, max: f64) -> Option<f64> {
    v.as_f64().filter(|n| *n > 0.0 && *n <= max)
}

/// Strict write-path validation + normalization. Absent
/// fields take defaults; present-but-invalid fields error.
pub fn normalize_analytics_config(input: &Value) -> Result<Value, Vec<String>> {
    let mut errors = Vec::new();
    let mut out = default_analytics_config();
    let Some(obj) = input.as_object() else {
        return Err(vec!["config must be an object".into()]);
    };
    if let Some(tz) = obj.get("timezone") {
        match tz.as_str().filter(|s| valid_timezone(s)) {
            Some(tz) => out["timezone"] = json!(tz),
            None => errors.push("timezone is invalid".into()),
        }
    }
    if let Some(hours) = obj.get("weeklyHours") {
        match hours.as_object() {
            Some(map) => {
                for day in DAYS {
                    match map.get(day) {
                        None => {}
                        Some(Value::Null) => out["weeklyHours"][day] = Value::Null,
                        Some(Value::Array(pair)) if pair.len() == 2 => {
                            let open = pair[0].as_str().and_then(valid_hhmm);
                            let close = pair[1].as_str().and_then(valid_hhmm);
                            match (open, close) {
                                (Some(o), Some(c)) if o < c => {
                                    out["weeklyHours"][day] = json!(pair);
                                }
                                _ => errors.push(format!(
                                    "weeklyHours.{day} must be [open, close] HH:MM with open before close"
                                )),
                            }
                        }
                        Some(_) => {
                            errors.push(format!("weeklyHours.{day} must be [open, close] or null"))
                        }
                    }
                }
            }
            None => errors.push("weeklyHours must be an object".into()),
        }
    }
    if let Some(holidays) = obj.get("holidays") {
        match holidays.as_array() {
            Some(list) if list.len() <= 366 => {
                let mut clean: Vec<String> = Vec::new();
                for h in list {
                    match h.as_str().filter(|s| valid_date(s)) {
                        Some(d) => {
                            if !clean.iter().any(|x| x == d) {
                                clean.push(d.to_string());
                            }
                        }
                        None => errors.push("holidays must be YYYY-MM-DD dates".into()),
                    }
                }
                clean.sort();
                out["holidays"] = json!(clean);
            }
            _ => errors.push("holidays must be an array of at most 366 dates".into()),
        }
    }
    for (key, max) in [
        ("idleTimeoutHours", 24.0 * 30.0),
        ("slaFirstReplyMinutes", 60.0 * 24.0 * 30.0),
        ("slaResolutionMinutes", 60.0 * 24.0 * 30.0),
    ] {
        if let Some(v) = obj.get(key) {
            match positive_number(v, max) {
                Some(n) => out[key] = json!(n),
                None => errors.push(format!("{key} must be a positive number")),
            }
        }
    }
    if errors.is_empty() {
        Ok(out)
    } else {
        Err(errors)
    }
}

/// Lenient read path: stored JSON (or nothing) -> effective
/// config, defaults filling every gap.
#[must_use]
pub fn analytics_config_or_default(stored: Option<&str>) -> Value {
    stored
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .and_then(|v| normalize_analytics_config(&v).ok())
        .unwrap_or_else(default_analytics_config)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn missing_config_uses_stated_defaults() {
        let cfg = analytics_config_or_default(None);
        assert_eq!(cfg["timezone"], "Asia/Dhaka");
        assert_eq!(cfg["weeklyHours"]["fri"], json!(["09:00", "21:00"]));
        assert_eq!(cfg["idleTimeoutHours"], 6.0);
        assert_eq!(cfg["slaFirstReplyMinutes"], 60.0);
        // Garbage stored value degrades to defaults, never errors.
        assert_eq!(analytics_config_or_default(Some("{nope")), cfg);
        assert_eq!(analytics_config_or_default(Some("\"x\"")), cfg);
    }

    #[test]
    fn partial_config_fills_defaults_and_keeps_overrides() {
        let cfg = normalize_analytics_config(&json!({
            "weeklyHours": {"fri": null, "sat": ["10:00", "22:00"]},
            "holidays": ["2026-12-25", "2026-12-25"],
            "slaFirstReplyMinutes": 30,
        }))
        .unwrap();
        assert_eq!(cfg["weeklyHours"]["fri"], Value::Null);
        assert_eq!(cfg["weeklyHours"]["sat"], json!(["10:00", "22:00"]));
        assert_eq!(cfg["weeklyHours"]["mon"], json!(["09:00", "21:00"]));
        assert_eq!(cfg["holidays"], json!(["2026-12-25"]));
        assert_eq!(cfg["slaFirstReplyMinutes"], 30.0);
        assert_eq!(cfg["timezone"], "Asia/Dhaka");
    }

    #[test]
    fn invalid_config_is_rejected_on_write() {
        for bad in [
            json!({"weeklyHours": {"mon": ["21:00", "09:00"]}}),
            json!({"weeklyHours": {"mon": ["9am", "21:00"]}}),
            json!({"holidays": ["25-12-2026"]}),
            json!({"idleTimeoutHours": 0}),
            json!({"slaFirstReplyMinutes": -5}),
            json!({"timezone": "Dhaka; DROP"}),
            json!("nope"),
        ] {
            assert!(normalize_analytics_config(&bad).is_err(), "{bad}");
        }
    }
}
