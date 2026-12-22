//! Thin delivery-areas handlers (Node delivery-areas.controller.ts).
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Map, Value, json};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct DeliveryAreasState {
    pub db: Arc<DbPool>,
}

fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}

/// Node getDistricts: static list sorted by name (localeCompare;
/// ASCII names, byte sort matches), charge from the tenant's
/// `district_charges` JSON setting or null, thanaCount. A bad
/// charges JSON propagates as 500 in Node (never silent {}).
pub async fn get_districts(
    State(s): State<DeliveryAreasState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let raw = with_tenant(
        &s.db,
        t,
        TxOptions {
            access_mode: AccessMode::ReadOnly,
            ..Default::default()
        },
        |conn| Box::pin(async move { repo::district_charges_raw(conn, t).await }),
    )
    .await?;
    let charges: Map<String, Value> = match raw {
        None => Map::new(),
        Some(v) => match serde_json::from_str::<Value>(&v) {
            Ok(Value::Object(m)) => m,
            _ => return Err(ApiError(HttpError::internal())),
        },
    };
    let mut districts: Vec<&repo::District> = repo::BD_DISTRICTS.iter().collect();
    districts.sort_by(|a, b| a.name.cmp(b.name));
    let out: Vec<Value> = districts
        .into_iter()
        .map(|d| {
            let mut o = Map::new();
            o.insert("name".into(), json!(d.name));
            // Node nameBn undefined is dropped by JSON serialisation.
            if let Some(bn) = d.name_bn {
                o.insert("nameBn".into(), json!(bn));
            }
            o.insert(
                "charge".into(),
                charges.get(d.name).cloned().unwrap_or(Value::Null),
            );
            o.insert("thanaCount".into(), json!(d.thanas.len()));
            Value::Object(o)
        })
        .collect();
    Ok(Json(Value::Array(out)))
}

/// Node getThanas: case-insensitive district match (axum already
/// percent-decoded the segment; Node decodeURIComponent again),
/// 404 'District not found', thanas sorted by name.
pub async fn get_thanas(
    State(_s): State<DeliveryAreasState>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let found = repo::BD_DISTRICTS
        .iter()
        .find(|d| d.name.eq_ignore_ascii_case(&p1))
        .ok_or_else(|| ApiError::not_found("District not found"))?;
    let mut thanas: Vec<&(&str, Option<&str>)> = found.thanas.iter().collect();
    thanas.sort_by(|a, b| a.0.cmp(b.0));
    let out: Vec<Value> = thanas
        .into_iter()
        .map(|(name, name_bn)| {
            let mut o = Map::new();
            o.insert("name".into(), json!(name));
            if let Some(bn) = name_bn {
                o.insert("nameBn".into(), json!(bn));
            }
            Value::Object(o)
        })
        .collect();
    Ok(Json(Value::Array(out)))
}
