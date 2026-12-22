//! BA handlers: filter validation then honest 501.
use super::dto::*;
use axum::Json;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use ecomate_db::DbPool;
use serde_json::{Value, json};
use std::sync::Arc;
#[derive(Clone)]
pub struct BusinessAnalyticsState {
    pub db: Arc<DbPool>,
}
pub(super) async fn not_yet() -> (StatusCode, Json<Value>) {
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(
            json!({"message":"not yet ported (wave 9 business-analytics: composed money service leg)"}),
        ),
    )
}
pub async fn validated(
    State(_s): State<BusinessAnalyticsState>,
    Query(q): Query<FilterQuery>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    validate(&q)?;
    Ok(not_yet().await)
}
