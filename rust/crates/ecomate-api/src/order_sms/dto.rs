//! DTOs + error + template/status pure logic (Node
//! dto/order-sms.dto.ts, order-sms-template.ts, service views).
use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use ecomate_core::error::HttpError;
use ecomate_db::DbError;
use serde::{Deserialize, Deserializer};
use serde_json::{Value, json};

#[derive(Debug)]
pub struct ApiError(pub HttpError);
impl From<DbError> for ApiError {
    fn from(_: DbError) -> Self {
        Self(HttpError::internal())
    }
}
#[allow(dead_code)]
impl ApiError {
    pub fn bad(m: impl Into<String>) -> Self {
        Self(HttpError::bad_request(m))
    }
    pub fn not_found(m: impl Into<String>) -> Self {
        Self(HttpError::not_found(m))
    }
    pub fn conflict(m: impl Into<String>) -> Self {
        Self(HttpError::conflict(m))
    }
    pub fn unauthorized(m: impl Into<String>) -> Self {
        Self(HttpError::unauthorized(m))
    }
    pub fn forbidden(m: impl Into<String>) -> Self {
        Self(HttpError::forbidden(m))
    }
    pub fn not_implemented(m: impl Into<String>) -> Self {
        Self(HttpError::new(501, m))
    }
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status =
            StatusCode::from_u16(self.0.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let ts = time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_else(|_| "1970-01-01T00:00:00Z".into());
        (status, Json(self.0.body("/", &ts))).into_response()
    }
}
pub type HandlerResult = Result<Json<Value>, ApiError>;

pub fn double_option<'de, D, T>(de: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(de).map(Some)
}

pub const EVENT_TYPES: [&str; 2] = ["order_confirmed", "order_status"];
pub const MAX_TEMPLATE_LENGTH: usize = 400;
pub const DEFAULT_STATUSES: [&str; 3] = ["Shipping", "Delivered", "Cancelled"];
pub const RECOMMENDED: [&str; 4] = ["Confirmed", "Shipping", "Delivered", "Cancelled"];
pub const STATUSES: [&str; 16] = [
    "Pending",
    "Payment Pending",
    "Payment Verifying",
    "Recall",
    "No Response",
    "Hold",
    "Confirmed",
    "Packed",
    "Packing Hold",
    "Shipping",
    "Delivered",
    "Partial",
    "Return Pending",
    "Returned",
    "Cancelled",
    "Damaged",
];
const VARIABLES: [&str; 6] = [
    "order_id",
    "customer_name",
    "status",
    "total",
    "store_name",
    "tracking_code",
];

pub fn default_template(event_type: &str) -> &'static str {
    match event_type {
        "order_confirmed" => {
            "{{store_name}}: Order {{order_id}} confirmed. Total BDT {{total}}. Thank you!"
        }
        _ => "{{store_name}}: Order {{order_id}} is now {{status}}. Total BDT {{total}}.",
    }
}

pub fn default_status_template(status: &str) -> &'static str {
    match status {
        "Pending" => {
            "{{store_name}}: Order {{order_id}} received. Total BDT {{total}}. Confirming shortly."
        }
        "Payment Pending" => {
            "{{store_name}}: Order {{order_id}} payment pending (BDT {{total}}). Please pay to confirm."
        }
        "Payment Verifying" => {
            "{{store_name}}: Order {{order_id}} payment verifying. Update shortly."
        }
        "Recall" => {
            "{{store_name}}: We tried to reach you re order {{order_id}}. Please contact us to confirm."
        }
        "No Response" => {
            "{{store_name}}: Could not reach you re order {{order_id}}. Please contact us."
        }
        "Hold" => "{{store_name}}: Order {{order_id}} on hold. Please contact us for details.",
        "Confirmed" => default_template("order_confirmed"),
        "Packed" => {
            "{{store_name}}: Order {{order_id}} packed, ready to ship. Total BDT {{total}}."
        }
        "Packing Hold" => "{{store_name}}: Order {{order_id}} packing on hold. Update shortly.",
        "Shipping" => {
            "{{store_name}}: Order {{order_id}} shipped. Tracking: {{tracking_code}}. Total BDT {{total}}."
        }
        "Delivered" => {
            "{{store_name}}: Order {{order_id}} delivered. Thank you for shopping with us!"
        }
        "Partial" => {
            "{{store_name}}: Order {{order_id}} partially delivered. We will contact you re the rest."
        }
        "Return Pending" => {
            "{{store_name}}: Return for order {{order_id}} in process. Update once received."
        }
        "Returned" => "{{store_name}}: Return for order {{order_id}} received. Thank you!",
        "Cancelled" => "{{store_name}}: Order {{order_id}} cancelled. Contact us if you need help.",
        "Damaged" => {
            "{{store_name}}: Sorry, order {{order_id}} reported damaged. We will contact you shortly."
        }
        _ => default_template("order_status"),
    }
}

/// Node validateOrderSmsTemplate: error string or None.
pub fn validate_template(template: Option<&str>) -> Option<String> {
    let Some(template) = template else {
        return Some("template must be a non-empty string".into());
    };
    if template.trim().is_empty() {
        return Some("template must be a non-empty string".into());
    }
    if template.chars().count() > MAX_TEMPLATE_LENGTH {
        return Some(format!(
            "template must be at most {MAX_TEMPLATE_LENGTH} characters"
        ));
    }
    // Scan {{ var }} placeholders ([a-z_]+ with optional spaces).
    let mut used: Vec<String> = Vec::new();
    let mut rest = template;
    let mut stripped = String::new();
    while let Some(start) = rest.find("{{") {
        stripped.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let inner = after.trim_start_matches([' ', '\t', '\n', '\r']);
        let name_len = inner
            .chars()
            .take_while(|c| c.is_ascii_lowercase() || *c == '_')
            .map(char::len_utf8)
            .sum::<usize>();
        let tail = inner[name_len..].trim_start_matches([' ', '\t', '\n', '\r']);
        if name_len > 0 && tail.starts_with("}}") {
            let name = inner[..name_len].to_string();
            if !used.contains(&name) {
                used.push(name);
            }
            rest = &tail[2..];
        } else {
            stripped.push_str("{{");
            rest = after;
        }
    }
    stripped.push_str(rest);
    let unknown: Vec<&String> = used
        .iter()
        .filter(|v| !VARIABLES.contains(&v.as_str()))
        .collect();
    if !unknown.is_empty() {
        let names: Vec<&str> = unknown.iter().map(|s| s.as_str()).collect();
        return Some(format!(
            "unknown template variable(s): {}. Allowed: {}",
            names.join(", "),
            VARIABLES.join(", ")
        ));
    }
    if stripped.contains("{{") || stripped.contains("}}") {
        return Some("template contains a malformed {{variable}} placeholder".into());
    }
    None
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSettingBody {
    pub event_type: Option<String>,
    pub enabled: Option<bool>,
    #[serde(default, deserialize_with = "double_option")]
    pub template: Option<Option<String>>,
    pub statuses: Option<Vec<String>>,
}

#[derive(Debug, Default, Deserialize)]
pub struct StatusItem {
    pub status: Option<String>,
    pub enabled: Option<bool>,
    #[serde(default, deserialize_with = "double_option")]
    pub template: Option<Option<String>>,
}

#[derive(Debug, Default, Deserialize)]
pub struct UpdateStatusesBody {
    pub settings: Option<Vec<StatusItem>>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogsQuery {
    pub page: Option<String>,
    pub per_page: Option<String>,
    pub status: Option<String>,
    pub order_id: Option<String>,
    pub event_type: Option<String>,
    pub search: Option<String>,
}

pub fn parse_int_js(s: &str) -> Option<i64> {
    let s = s.trim_start();
    let (sign, rest) = match s.strip_prefix('-') {
        Some(r) => (-1i64, r),
        None => (1, s.strip_prefix('+').unwrap_or(s)),
    };
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        None
    } else {
        digits.parse::<i64>().ok().map(|n| sign * n)
    }
}

/// One stored NotificationSetting row (channel=sms) as JSON.
fn row_for<'a>(rows: &'a [Value], event_type: &str) -> Option<&'a Value> {
    rows.iter()
        .find(|r| r.get("type").and_then(Value::as_str) == Some(event_type))
}
fn config_of(row: Option<&Value>) -> Value {
    row.and_then(|r| r.get("config"))
        .filter(|c| c.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}))
}

/// Node toView.
pub fn setting_view(event_type: &str, row: Option<&Value>) -> Value {
    let config = config_of(row);
    let stored_template = config
        .get("template")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string);
    let stored_statuses: Option<Vec<Value>> = config.get("statuses").and_then(|v| {
        v.as_array().map(|arr| {
            arr.iter()
                .filter(|s| s.as_str().is_some_and(|x| !x.trim().is_empty()))
                .cloned()
                .collect()
        })
    });
    json!({
        "eventType": event_type,
        "enabled": row.and_then(|r| r.get("enabled")).and_then(Value::as_bool).unwrap_or(false),
        "template": stored_template.clone().unwrap_or_else(|| default_template(event_type).to_string()),
        "statuses": if event_type == "order_status" {
            json!(stored_statuses.unwrap_or_else(|| DEFAULT_STATUSES.iter().map(|s| json!(s)).collect()))
        } else {
            Value::Null
        },
        "isDefaultTemplate": stored_template.is_none(),
    })
}

pub fn settings_views(rows: &[Value]) -> Vec<Value> {
    EVENT_TYPES
        .iter()
        .map(|e| setting_view(e, row_for(rows, e)))
        .collect()
}

/// Node resolveStatusSetting.
fn resolve_status(status: &str, rows: &[Value]) -> (bool, String) {
    let status_row = row_for(rows, "order_status");
    let config = config_of(status_row);
    if let Some(per) = config.get("perStatus").filter(|v| v.is_object())
        && per.as_object().is_some_and(|o| !o.is_empty())
    {
        let entry = per.get(status);
        let enabled = entry
            .and_then(|e| e.get("enabled"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let template = entry
            .and_then(|e| e.get("template"))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| default_status_template(status).to_string());
        return (enabled, template);
    }
    if status == "Confirmed" {
        let view = setting_view("order_confirmed", row_for(rows, "order_confirmed"));
        return (
            view["enabled"].as_bool().unwrap_or(false),
            view["template"].as_str().unwrap_or_default().to_string(),
        );
    }
    let view = setting_view("order_status", status_row);
    let in_list = view["statuses"]
        .as_array()
        .is_some_and(|a| a.iter().any(|s| s.as_str() == Some(status)));
    let template = if view["isDefaultTemplate"].as_bool().unwrap_or(true) {
        default_status_template(status).to_string()
    } else {
        view["template"].as_str().unwrap_or_default().to_string()
    };
    (
        view["enabled"].as_bool().unwrap_or(false) && in_list,
        template,
    )
}

/// Node getStatusSettings assemble.
pub fn status_views(rows: &[Value], custom_names: &[String]) -> Vec<Value> {
    let mut statuses: Vec<String> = STATUSES.iter().map(|s| s.to_string()).collect();
    for name in custom_names {
        if !name.is_empty() && !statuses.contains(name) {
            statuses.push(name.clone());
        }
    }
    let configured = !rows.is_empty();
    statuses
        .iter()
        .map(|status| {
            let (enabled, template) = resolve_status(status, rows);
            let default = default_status_template(status);
            json!({
                "status": status,
                "enabled": if configured { enabled } else { RECOMMENDED.contains(&status.as_str()) },
                "template": template,
                "defaultTemplate": default,
                "isDefaultTemplate": template == default,
                "recommended": RECOMMENDED.contains(&status.as_str()),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn template_validation() {
        assert!(validate_template(Some("Hi {{order_id}}")).is_none());
        assert!(validate_template(Some("Hi {{ order_id }}")).is_none());
        assert_eq!(
            validate_template(Some("  ")).as_deref(),
            Some("template must be a non-empty string")
        );
        assert_eq!(
            validate_template(None).as_deref(),
            Some("template must be a non-empty string")
        );
        let e = validate_template(Some("{{totla}}")).unwrap_or_default();
        assert!(e.starts_with("unknown template variable(s): totla. Allowed:"));
        assert_eq!(
            validate_template(Some("{{Order ID}}")).as_deref(),
            Some("template contains a malformed {{variable}} placeholder")
        );
        assert!(validate_template(Some(&"x".repeat(401))).is_some());
    }
    #[test]
    fn views_defaults_and_per_status() {
        let views = settings_views(&[]);
        assert_eq!(views[0]["enabled"], json!(false));
        assert_eq!(views[0]["statuses"], Value::Null);
        assert_eq!(
            views[1]["statuses"],
            json!(["Shipping", "Delivered", "Cancelled"])
        );
        // Unconfigured: recommended shown enabled.
        let sv = status_views(&[], &["Custom".to_string()]);
        assert_eq!(sv.len(), 17);
        assert_eq!(sv[6]["status"], json!("Confirmed"));
        assert_eq!(sv[6]["enabled"], json!(true));
        assert_eq!(sv[0]["enabled"], json!(false));
        // perStatus map wins.
        let rows = vec![json!({"type":"order_status","enabled":true,"config":{
            "perStatus":{"Pending":{"enabled":true,"template":"P {{order_id}}"}}
        }})];
        let sv = status_views(&rows, &[]);
        assert_eq!(sv[0]["enabled"], json!(true));
        assert_eq!(sv[0]["template"], json!("P {{order_id}}"));
        assert_eq!(sv[6]["enabled"], json!(false));
    }
    #[test]
    fn legacy_status_resolution() {
        let rows = vec![
            json!({"type":"order_confirmed","enabled":true,"config":{}}),
            json!({"type":"order_status","enabled":true,
                   "config":{"statuses":["Shipping"],"template":"S {{status}}"}}),
        ];
        let sv = status_views(&rows, &[]);
        let by = |name: &str| sv.iter().find(|v| v["status"] == json!(name)).cloned();
        assert_eq!(
            by("Confirmed").map(|v| v["enabled"].clone()),
            Some(json!(true))
        );
        assert_eq!(
            by("Shipping").map(|v| v["template"].clone()),
            Some(json!("S {{status}}"))
        );
        assert_eq!(
            by("Delivered").map(|v| v["enabled"].clone()),
            Some(json!(false))
        );
    }
}
