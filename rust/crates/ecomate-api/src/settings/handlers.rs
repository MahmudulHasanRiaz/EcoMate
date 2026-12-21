//! Thin handlers. Pure validation real; DB legs honest 501
//! until SQL parity lands (SETTINGS-COVERAGE.md).

use axum::{Json, http::StatusCode};
use ecomate_domain::settings::{
    auth_secret_should_persist, validate_block_minimum, validate_landing_create,
    validate_landing_slug, validate_wp_mode,
};
use serde_json::{Value, json};

use super::dto::{AuthProviderDto, BlockSettingsDto, LandingPageDto, SmtpTestDto};

/// Placeholder until parity leg lands.
pub(crate) async fn not_yet() -> (StatusCode, Json<Value>) {
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(json!({ "message": "not yet ported (wave 3 lane C skeleton)" })),
    )
}

fn bad_request(message: String) -> (StatusCode, Json<Value>) {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({ "statusCode": 400, "message": message })),
    )
}

/// Landing create: title/slug gates real, insert leg 501.
pub(crate) async fn create_landing(
    Json(dto): Json<LandingPageDto>,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    validate_landing_create(dto.title.as_deref(), dto.slug.as_deref())
        .map_err(|e| bad_request(e.to_string()))?;
    Ok(not_yet().await)
}

/// Landing update: slug shape when present, write leg 501.
pub(crate) async fn update_landing(
    Json(dto): Json<LandingPageDto>,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    if let Some(title) = &dto.title
        && title.trim().is_empty()
    {
        return Err(bad_request("Page title must not be empty".into()));
    }
    if let Some(slug) = &dto.slug {
        validate_landing_slug(slug).map_err(|e| bad_request(e.to_string()))?;
    }
    Ok(not_yet().await)
}

/// SMTP test: recipient gate real (dto.to; session-email
/// fallback is guard-lane seam), send leg 501.
pub(crate) async fn smtp_test(
    Json(dto): Json<SmtpTestDto>,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    if dto.to.as_deref().is_none_or(|t| t.trim().is_empty()) {
        return Err(bad_request(
            "No recipient for the test email — pass \"to\" or sign in with an email address".into(),
        ));
    }
    Ok(not_yet().await)
}

/// Auth provider upsert: mask=unchanged decision real,
/// encrypt+persist leg 501.
pub(crate) async fn upsert_auth_provider(
    Json(dto): Json<AuthProviderDto>,
) -> (StatusCode, Json<Value>) {
    let _persist_secret = auth_secret_should_persist(dto.client_secret.as_deref());
    let _ = (&dto.is_enabled, &dto.client_id);
    not_yet().await
}

/// Block settings update: DTO minimums/allowlist/lengths real,
/// persist leg 501.
pub(crate) async fn update_block_settings(
    Json(dto): Json<BlockSettingsDto>,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    for r in [&dto.phone_order_restriction, &dto.ip_order_restriction]
        .into_iter()
        .flatten()
    {
        for (field, value) in [
            ("maxOrders", r.max_orders),
            ("timeWindowMinutes", r.time_window_minutes),
            ("blockDurationMinutes", r.block_duration_minutes),
        ] {
            if let Some(v) = value {
                validate_block_minimum(field, v, 1).map_err(|e| bad_request(e.to_string()))?;
            }
        }
    }
    if let Some(a) = &dto.auto_block {
        for (field, value) in [
            ("failedLoginThreshold", a.failed_login_threshold),
            ("failedLoginWindowMinutes", a.failed_login_window_minutes),
        ] {
            if let Some(v) = value {
                validate_block_minimum(field, v, 1).map_err(|e| bad_request(e.to_string()))?;
            }
        }
    }
    if let Some(wp) = &dto.wordpress_companion {
        if let Some(r) = &wp.order_restriction {
            if let Some(mode) = &r.mode {
                validate_wp_mode(mode).map_err(|e| bad_request(e.to_string()))?;
            }
            for (field, value) in [
                ("maxOrders", r.max_orders),
                ("timeWindowMinutes", r.time_window_minutes),
            ] {
                if let Some(v) = value {
                    validate_block_minimum(field, v, 1).map_err(|e| bad_request(e.to_string()))?;
                }
            }
            if r.message.as_ref().is_some_and(|m| m.chars().count() > 500) {
                return Err(bad_request(
                    "message must be shorter than or equal to 500 characters".into(),
                ));
            }
            if r.support_phone
                .as_ref()
                .is_some_and(|m| m.chars().count() > 32)
            {
                return Err(bad_request(
                    "supportPhone must be shorter than or equal to 32 characters".into(),
                ));
            }
        }
        if let Some(c) = &wp.cod_ceiling
            && let Some(v) = c.max_amount
        {
            validate_block_minimum("maxAmount", v, 0).map_err(|e| bad_request(e.to_string()))?;
        }
    }
    Ok(not_yet().await)
}
