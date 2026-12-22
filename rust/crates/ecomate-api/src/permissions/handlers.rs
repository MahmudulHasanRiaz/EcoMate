//! Thin handlers (Node permissions.service.ts getCatalogue/getKeys).
use super::repo;
use axum::Json;
use serde_json::{Value, json};

/// { groups: getCatalogueTree(), total: getAllCatalogueKeys().length }
pub async fn get_catalogue() -> Json<Value> {
    Json(json!({
        "groups": repo::catalogue_tree(),
        "total": repo::catalogue_keys().len(),
    }))
}

/// Flat key list, catalogue order.
pub async fn get_keys() -> Json<Value> {
    Json(json!(repo::catalogue_keys()))
}
