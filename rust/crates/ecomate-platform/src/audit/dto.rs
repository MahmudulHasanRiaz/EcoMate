//! Audit pure rules (Node audit.controller.ts): export format,
//! list filters/pagination, CSV shaping. Secret-bearing keys in
//! before/after payloads are redacted on export only — detail
//! returns the stored row to READ_ROLES; list omits before/after.

use serde::Deserialize;
use serde_json::Value;

use crate::error::ApiError;
use ecomate_core::error::HttpError;

pub fn bad(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(m))
}

/// Export format: csv (default) | json, case-insensitive.
pub fn validate_export_format(format: Option<&str>) -> Result<&'static str, &'static str> {
    match format.map(|f| f.to_lowercase()).as_deref() {
        None | Some("csv") => Ok("csv"),
        Some("json") => Ok("json"),
        Some(_) => Err("format must be csv or json"),
    }
}

/// GET /api/audit + /api/audit/export query.
#[derive(Debug, Default, Deserialize)]
pub struct AuditQuery {
    pub page: Option<String>,
    pub limit: Option<String>,
    pub action: Option<String>,
    pub entity: Option<String>,
    #[serde(rename = "entityId")]
    pub entity_id: Option<String>,
    #[serde(rename = "actorId")]
    pub actor_id: Option<String>,
    #[serde(rename = "actorType")]
    pub actor_type: Option<String>,
    #[serde(rename = "tenantId")]
    pub tenant_id: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub format: Option<String>,
    /// Free-text search: action / actor email+name / tenant
    /// name+slug (console audit filter form).
    pub search: Option<String>,
    /// Alias some console surfaces send instead of `search`.
    pub q: Option<String>,
}

impl AuditQuery {
    /// Free-text term: `search`, with `q` as accepted alias.
    pub fn search_term(&self) -> Option<&str> {
        self.search
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| self.q.as_deref().map(str::trim).filter(|s| !s.is_empty()))
    }
    pub fn page(&self) -> i64 {
        self.page
            .as_deref()
            .and_then(|v| v.parse::<i64>().ok())
            .filter(|n| *n >= 1)
            .unwrap_or(1)
    }
    pub fn limit(&self) -> i64 {
        self.limit
            .as_deref()
            .and_then(|v| v.parse::<i64>().ok())
            .filter(|n| *n >= 1)
            .unwrap_or(50)
            .min(200)
    }
    /// Tenant filter must be uuid-shaped (Node validation);
    /// platform tenantId column is TEXT, bind compares ::text.
    pub fn tenant_uuid(&self) -> Result<Option<String>, ApiError> {
        match self
            .tenant_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            None => Ok(None),
            Some(v) => uuid::Uuid::parse_str(v)
                .map(|u| Some(u.to_string()))
                .map_err(|_| bad("tenantId must be a UUID")),
        }
    }
    /// from/to must parse as ISO instants; returned as wall text.
    pub fn range(&self) -> Result<(Option<String>, Option<String>), ApiError> {
        let parse = |v: &Option<String>, name: &str| -> Result<Option<String>, ApiError> {
            match v.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                None => Ok(None),
                Some(s) => {
                    // Accept date or datetime; bind as timestamp text.
                    let ok = s.len() >= 10
                        && s.as_bytes().get(4) == Some(&b'-')
                        && s.as_bytes().get(7) == Some(&b'-');
                    if ok {
                        Ok(Some(s.trim_end_matches('Z').to_string()))
                    } else {
                        Err(bad(format!("{name} must be an ISO date")))
                    }
                }
            }
        };
        Ok((parse(&self.from, "from")?, parse(&self.to, "to")?))
    }
}

const SECRET_KEYS: &[&str] = &[
    "password",
    "currentpassword",
    "newpassword",
    "token",
    "tokenhash",
    "secret",
    "apikey",
    "authorization",
    "cookie",
    "otp",
    "code",
];

/// Deep-redact secret-bearing keys before an export leaves.
pub fn redact(value: &Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| {
                    let lowered = k.to_lowercase().replace(['-', '_'], "");
                    if SECRET_KEYS.contains(&lowered.as_str()) {
                        (k.clone(), Value::String("[redacted]".into()))
                    } else {
                        (k.clone(), redact(v))
                    }
                })
                .collect(),
        ),
        Value::Array(items) => Value::Array(items.iter().map(redact).collect()),
        other => other.clone(),
    }
}

fn csv_cell(value: &Value) -> String {
    let text = match value {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        other => other.to_string(),
    };
    if text.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", text.replace('"', "\"\""))
    } else {
        text
    }
}

/// CSV export body (header + one row per audit record).
pub fn to_csv(rows: &[Value]) -> String {
    const COLS: &[&str] = &[
        "id",
        "actorType",
        "actorId",
        "tenantId",
        "action",
        "entity",
        "entityId",
        "before",
        "after",
        "ip",
        "userAgent",
        "createdAt",
    ];
    let mut out = COLS.join(",");
    out.push('\n');
    for row in rows {
        let cells: Vec<String> = COLS
            .iter()
            .map(|c| {
                let v = &row[*c];
                if *c == "before" || *c == "after" {
                    csv_cell(&redact(v))
                } else {
                    csv_cell(v)
                }
            })
            .collect();
        out.push_str(&cells.join(","));
        out.push('\n');
    }
    out
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn export_format() {
        assert_eq!(validate_export_format(None).unwrap(), "csv");
        assert_eq!(validate_export_format(Some("JSON")).unwrap(), "json");
        assert!(validate_export_format(Some("xml")).is_err());
    }

    #[test]
    fn csv_redacts_and_escapes() {
        let rows = vec![json!({
            "id": "1", "actorType": "SYSTEM", "action": "x,y",
            "before": {"password": "hunter2", "name": "A"},
            "after": null, "createdAt": "2026-12-23T00:00:00.000Z"
        })];
        let csv = to_csv(&rows);
        assert!(csv.starts_with("id,actorType,actorId,tenantId,action"));
        assert!(csv.contains("\"x,y\""));
        assert!(!csv.contains("hunter2"));
        assert!(csv.contains("[redacted]"));
    }

    #[test]
    fn pagination_clamps() {
        let q = AuditQuery {
            page: Some("0".into()),
            limit: Some("9999".into()),
            ..Default::default()
        };
        assert_eq!(q.page(), 1);
        assert_eq!(q.limit(), 200);
    }
}
