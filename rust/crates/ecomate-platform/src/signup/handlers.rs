//! Thin signup handlers: Node role gate first, then honest 501
//! until the SQL leg lands (never fake). Pure rules in dto.rs.

use crate::error::{ApiError, HandlerResult};

/// Public route (no operator), then 501.
pub async fn public_np() -> HandlerResult {
    Err(ApiError::not_ported("This signup operation"))
}

use axum::Json;
use axum::extract::Query;
use ecomate_core::error::HttpError;
use serde::Deserialize;
use serde_json::json;

use super::dto::{local_availability, normalise_slug, token_shape_ok};

/// Slug query.
#[derive(Deserialize)]
pub struct SlugQuery {
    slug: Option<String>,
}

/// GET subdomain-availability: invalid/reserved answered locally
/// exactly like Node (200); valid slug taken-check leg honest 501.
pub async fn subdomain_availability(Query(q): Query<SlugQuery>) -> HandlerResult {
    let raw = q.slug.as_deref().unwrap_or("");
    match local_availability(raw) {
        Some((slug, reason)) => Ok(Json(json!({
            "slug": slug, "available": false, "reason": reason
        }))),
        None => {
            let _ = normalise_slug(raw);
            Err(ApiError::not_ported("Subdomain availability taken-check"))
        }
    }
}

/// Token query.
#[derive(Deserialize)]
pub struct TokenQuery {
    token: Option<String>,
}

/// GET verify: malformed token Node-exact 400; claim leg 501.
pub async fn verify_token(Query(q): Query<TokenQuery>) -> HandlerResult {
    if !token_shape_ok(q.token.as_deref().unwrap_or("")) {
        return Err(ApiError(HttpError::bad_request(
            "Invalid verification token",
        )));
    }
    Err(ApiError::not_ported("Signup verification claim"))
}
