//! DTOs + error (Node dto/*.ts).
use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use ecomate_core::error::HttpError;
use ecomate_db::DbError;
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

use serde::Deserialize;

pub const MAX_REWARD_POISHA: i64 = 10_000_000;
pub const MAX_MIN_ORDER_POISHA: i64 = 100_000_000;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsBody {
    pub enabled: Option<bool>,
    pub reward_amount_poisha: Option<Value>,
    pub friend_reward_amount_poisha: Option<Value>,
    pub reward_trigger: Option<String>,
    pub min_order_poisha: Option<Value>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimBody {
    pub code: Option<String>,
    pub phone: Option<String>,
    pub name: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveBody {
    pub is_active: Option<bool>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageQuery {
    pub page: Option<String>,
    pub per_page: Option<String>,
}

/// Node parseSettingsValue + defaults (enabled true, rewards 0).
pub fn parse_settings(value: Option<&str>) -> Value {
    let defaults = serde_json::json!({
        "enabled": true, "rewardAmountPoisha": 0,
        "friendRewardAmountPoisha": 0, "minOrderPoisha": 0,
        "rewardTrigger": "delivered",
    });
    let Some(raw) = value else { return defaults };
    let Ok(parsed) = serde_json::from_str::<Value>(raw) else {
        return defaults;
    };
    let int_or = |k: &str, max: i64| -> i64 {
        parsed[k]
            .as_i64()
            .filter(|v| *v >= 0)
            .map(|v| v.min(max))
            .unwrap_or(0)
    };
    serde_json::json!({
        "enabled": parsed["enabled"] != Value::Bool(false),
        "rewardAmountPoisha": int_or("rewardAmountPoisha", MAX_REWARD_POISHA),
        "friendRewardAmountPoisha": int_or("friendRewardAmountPoisha", MAX_REWARD_POISHA),
        "minOrderPoisha": int_or("minOrderPoisha", MAX_MIN_ORDER_POISHA),
        "rewardTrigger": if parsed["rewardTrigger"] == "placed" { "placed" } else { "delivered" },
    })
}

/// Node randomReferralCode alphabet, 8 chars. Entropy: uuid v4 bytes
/// (CSPRNG) modulo alphabet — rejection-free bias is negligible here
/// but codes are uniqueness-checked in tx regardless.
pub fn random_code() -> String {
    const CHARS: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let bytes = uuid::Uuid::new_v4().into_bytes();
    (0..8)
        .map(|i| CHARS[(bytes[i] % 32) as usize] as char)
        .collect()
}

pub fn coupon_code_from_description(desc: Option<&str>) -> Option<String> {
    let rest = desc?.strip_prefix("coupon:")?;
    let code = rest.split(':').next()?;
    if code.is_empty() {
        None
    } else {
        Some(code.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn settings_parse() {
        let d = parse_settings(None);
        assert_eq!(d["enabled"], true);
        assert_eq!(d["rewardTrigger"], "delivered");
        let p = parse_settings(Some(
            r#"{"enabled":false,"rewardAmountPoisha":99999999,"rewardTrigger":"placed"}"#,
        ));
        assert_eq!(p["enabled"], false);
        assert_eq!(p["rewardAmountPoisha"], MAX_REWARD_POISHA);
        assert_eq!(p["rewardTrigger"], "placed");
        assert_eq!(parse_settings(Some("junk"))["enabled"], true);
    }
    #[test]
    fn code_shape() {
        let c = random_code();
        assert_eq!(c.len(), 8);
        assert!(
            c.chars()
                .all(|ch| "ABCDEFGHJKLMNPQRSTUVWXYZ23456789".contains(ch))
        );
        assert_eq!(
            coupon_code_from_description(Some("coupon:REF-X-R:referrer")).as_deref(),
            Some("REF-X-R")
        );
        assert_eq!(coupon_code_from_description(Some("other")), None);
    }
}
