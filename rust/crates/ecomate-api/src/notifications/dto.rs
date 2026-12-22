//! DTOs + error (Node notifications/dto/*.ts).
use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use ecomate_core::error::HttpError;
use ecomate_db::DbError;
use serde::{Deserialize, Deserializer};
use serde_json::Value;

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

/// Present-vs-absent (explicit null stays Some(None), Node
/// `!== undefined` legs).
pub fn double_option<'de, D, T>(de: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(de).map(Some)
}

#[derive(Debug, Default, Deserialize)]
pub struct SettingBody {
    pub channel: Option<String>,
    #[serde(rename = "type")]
    pub setting_type: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    pub enabled: Option<Option<bool>>,
    #[serde(default, deserialize_with = "double_option")]
    pub config: Option<Option<Value>>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendBody {
    pub channel: Option<String>,
    pub event_type: Option<String>,
    pub recipient: Option<String>,
    pub subject: Option<String>,
    pub content: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogsQuery {
    pub page: Option<String>,
    pub per_page: Option<String>,
    pub channel: Option<String>,
    pub status: Option<String>,
}

/// JS parseInt: leading optional sign + digits; None = NaN.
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

fn req_string(v: &Option<String>, field: &str) -> Result<String, ApiError> {
    match v {
        None => Err(ApiError::bad(format!("{field} must be a string"))),
        Some(s) if s.is_empty() => Err(ApiError::bad(format!("{field} should not be empty"))),
        Some(s) => Ok(s.clone()),
    }
}

fn check_config(config: &Option<Option<Value>>) -> Result<(), ApiError> {
    if let Some(Some(v)) = config
        && !v.is_object()
    {
        return Err(ApiError::bad("config must be an object"));
    }
    Ok(())
}

/// Create: channel/type required; enabled/config optional.
pub fn validate_create(body: &SettingBody) -> Result<(String, String), ApiError> {
    let channel = req_string(&body.channel, "channel")?;
    if !matches!(channel.as_str(), "email" | "sms") {
        return Err(ApiError::bad(
            "channel must be one of the following values: email, sms",
        ));
    }
    let setting_type = req_string(&body.setting_type, "type")?;
    check_config(&body.config)?;
    Ok((channel, setting_type))
}

/// Update (PartialType): present fields validated as on create.
pub fn validate_update(body: &SettingBody) -> Result<(), ApiError> {
    if body.channel.is_some() {
        let channel = req_string(&body.channel, "channel")?;
        if !matches!(channel.as_str(), "email" | "sms") {
            return Err(ApiError::bad(
                "channel must be one of the following values: email, sms",
            ));
        }
    }
    if body.setting_type.is_some() {
        req_string(&body.setting_type, "type")?;
    }
    check_config(&body.config)
}

pub struct ValidSend {
    pub channel: String,
    pub event_type: String,
    pub recipient: String,
    pub subject: Option<String>,
    pub content: Option<String>,
}

pub fn validate_send(body: &SendBody) -> Result<ValidSend, ApiError> {
    let channel = req_string(&body.channel, "channel")?;
    if channel != "email" {
        return Err(ApiError::bad(
            "channel must be one of the following values: email",
        ));
    }
    Ok(ValidSend {
        channel,
        event_type: req_string(&body.event_type, "eventType")?,
        recipient: req_string(&body.recipient, "recipient")?,
        subject: body.subject.clone(),
        content: body.content.clone(),
    })
}

/// Node sendNotification branch decision (pure): missing/disabled/
/// non-email log a failed row; enabled email dispatches.
#[derive(Debug, PartialEq, Eq)]
pub enum SendBranch {
    LogFailed(&'static str),
    Dispatch,
}
pub fn send_branch(channel: &str, setting: Option<bool>) -> SendBranch {
    match setting {
        None => SendBranch::LogFailed("Notification setting not found"),
        Some(false) => SendBranch::LogFailed("Notification setting is disabled"),
        Some(true) if channel != "email" => {
            // Message carries the channel in Node; DTO bars this path.
            SendBranch::LogFailed("channel_not_implemented")
        }
        Some(true) => SendBranch::Dispatch,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn create_validation() {
        let b: SettingBody =
            serde_json::from_value(serde_json::json!({"channel":"sms","type":"x"}))
                .unwrap_or_default();
        assert!(validate_create(&b).is_ok());
        let b: SettingBody =
            serde_json::from_value(serde_json::json!({"channel":"push","type":"x"}))
                .unwrap_or_default();
        assert!(validate_create(&b).is_err());
        let b: SettingBody =
            serde_json::from_value(serde_json::json!({"channel":"sms","type":"x","config":[1]}))
                .unwrap_or_default();
        assert!(validate_create(&b).is_err());
        // Explicit null config is present (Some(None)), absent is None.
        let b: SettingBody =
            serde_json::from_value(serde_json::json!({"channel":"sms","type":"x","config":null}))
                .unwrap_or_default();
        assert_eq!(b.config, Some(None));
        let b: SettingBody =
            serde_json::from_value(serde_json::json!({"channel":"sms","type":"x"}))
                .unwrap_or_default();
        assert_eq!(b.config, None);
    }
    #[test]
    fn send_branches() {
        assert_eq!(
            send_branch("email", None),
            SendBranch::LogFailed("Notification setting not found")
        );
        assert_eq!(
            send_branch("email", Some(false)),
            SendBranch::LogFailed("Notification setting is disabled")
        );
        assert_eq!(send_branch("email", Some(true)), SendBranch::Dispatch);
    }
    #[test]
    fn parse_int() {
        assert_eq!(parse_int_js("20x"), Some(20));
        assert_eq!(parse_int_js("x"), None);
    }
}
