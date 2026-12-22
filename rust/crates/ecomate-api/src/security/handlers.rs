//! Thin handlers (Node security.service.ts getBlockInfo /
//! getAutoBlockStats). Rate-limit recording + Redis legs are not
//! routes and stay with their owning lanes.
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{ConnectInfo, Extension, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde::Deserialize;
use serde_json::json;
use std::net::SocketAddr;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct SecurityState {
    pub db: Arc<DbPool>,
}

fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}

#[derive(Debug, Default, Deserialize)]
pub struct BlockInfoQuery {
    pub phone: Option<String>,
}

/// Node getBlockInfo(phone, ip): settings first (creates the
/// singleton row when missing), then full-IP, order-IP, phone —
/// first hit wins. Public route, but tenant context still required
/// (Node getSettings requireTenantId). IP is the direct peer;
/// Node req.ip is trusted-proxy resolved by Fastify — that
/// resolution is the tenant-middleware seam, not duplicated here.
pub async fn get_block_info(
    State(s): State<SecurityState>,
    ctx: Option<Extension<TenantContext>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Query(q): Query<BlockInfoQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let ip = peer.ip().to_string();
    let phone = q.phone.filter(|p| !p.is_empty());
    let result = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let settings = repo::get_settings(conn, t).await?;
            let messages = &settings["blockMessages"];
            if repo::live_blocked_ip(conn, t, &ip, "full").await? {
                return Ok::<_, ApiError>(json!({
                    "blocked": true,
                    "type": "full_block_ip",
                    "message": messages["fullBlockIp"],
                }));
            }
            if repo::live_blocked_ip(conn, t, &ip, "order").await? {
                return Ok(json!({
                    "blocked": true,
                    "type": "order_block_ip",
                    "message": messages["orderBlockIp"],
                }));
            }
            if let Some(phone) = &phone
                && let Some(normalized) = normalize_phone(phone)
                && repo::live_blocked_phone(conn, t, &normalized).await?
            {
                return Ok(json!({
                    "blocked": true,
                    "type": "order_block_phone",
                    "message": messages["orderBlockPhone"],
                }));
            }
            Ok(json!({"blocked": false}))
        })
    })
    .await?;
    Ok(Json(result))
}

/// Node getAutoBlockStats: DB failure degrades to zeroed stats
/// (logged), never a 500. Missing tenant still errors first.
pub async fn get_auto_block_stats(
    State(s): State<SecurityState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let ro = TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    };
    let result = with_tenant(&s.db, t, ro, |conn| {
        Box::pin(async move { repo::auto_block_stats(conn, t).await })
    })
    .await;
    match result {
        Ok(stats) => Ok(Json(stats)),
        Err(e) => {
            tracing::error!(error = ?e, "auto-block stats failed; returning zeros");
            Ok(Json(json!({
                "ipBlocks": {"total": 0, "auto": 0},
                "phoneBlocks": {"total": 0, "auto": 0},
            })))
        }
    }
}
