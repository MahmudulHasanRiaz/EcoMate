//! Provider legs (wave 14): Meta status/pause/resume via Graph.
//! Node provider-factory: Google/TikTok sync adapters unimplemented
//! there too — honest 501 here, never Meta-token-to-wrong-host.
//! Token only via cipher seam decrypt; never logged/returned.

use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_db::with_tenant;
use serde_json::{Value, json};

use super::dto::{ApiError, HandlerResult};
use super::handlers::{MarketingState, ro, tenant, uuid};
use super::repo;
use crate::tenant_middleware::TenantContext;

type Ctx = Option<Extension<TenantContext>>;

/// Resolve (platform, decrypted token) for an ad account's connection.
async fn meta_token(
    s: &MarketingState,
    t: uuid::Uuid,
    ad_account_id: &str,
) -> Result<String, ApiError> {
    let provider = s
        .provider
        .as_ref()
        .ok_or_else(|| ApiError::not_implemented("marketing provider client not wired"))?;
    let _ = provider;
    let id = ad_account_id.to_string();
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let row: Option<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(c) FROM "MarketingAdAccount" a
                   JOIN "MarketingConnection" c
                     ON c.id = a."connectionId" AND c.tenant_id=$1::uuid
                   WHERE a.tenant_id=$1::uuid AND a.id::text=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.map(|r| r.0))
        })
    })
    .await?
    .ok_or_else(|| ApiError::not_found_msg("Ad account not found"))?;
    let platform = row.get("platform").and_then(Value::as_str).unwrap_or("");
    if platform != "meta" && platform != "facebook" {
        return Err(ApiError::not_implemented(
            "provider sync adapter not implemented for this platform",
        ));
    }
    let blob = row
        .get("accessTokenEnc")
        .and_then(Value::as_str)
        .filter(|b| !b.is_empty())
        .ok_or_else(|| ApiError::bad("Marketing connection token not configured"))?;
    let cipher = s
        .cipher
        .as_ref()
        .ok_or_else(|| ApiError::not_implemented("credential decrypt seam not wired"))?;
    let plain = cipher
        .decrypt(blob)
        .map_err(|_| ApiError::not_implemented("credential decrypt seam not wired"))?;
    plain
        .as_str()
        .or_else(|| plain.get("accessToken").and_then(Value::as_str))
        .map(str::to_string)
        .ok_or_else(|| ApiError::bad("Marketing connection token not configured"))
}

/// POST ad-accounts/{id}/refresh + /sync — Meta token status probe.
pub async fn refresh_ad_account(
    State(s): State<MarketingState>,
    ctx: Ctx,
    Path(id): Path<String>,
) -> HandlerResult {
    let _ = uuid(&id).or(Ok::<_, ApiError>(uuid::Uuid::nil()))?;
    let t = tenant(&ctx)?;
    let token = meta_token(&s, t, &id).await?;
    let me = s
        .provider
        .as_ref()
        .ok_or_else(|| ApiError::not_implemented("marketing provider client not wired"))?
        .meta_me(&token)
        .await
        .map_err(|e| ApiError::bad(e.0))?;
    Ok(Json(json!({"ok": true, "provider": "meta", "me": me})))
}

/// POST campaigns/ad-sets/ads {id}/pause|resume|status (Meta).
pub async fn entity_status(
    State(s): State<MarketingState>,
    ctx: Ctx,
    Path(id): Path<String>,
    status: &'static str,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    // Entity row -> ad account -> connection token.
    let eid = id.clone();
    let account_id = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let row: Option<(Option<String>,)> = sqlx::query_as(
                r#"SELECT "adAccountId"::text FROM "MarketingCampaign"
                   WHERE tenant_id=$1::uuid AND id::text=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&eid)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.and_then(|r| r.0))
        })
    })
    .await?;
    let Some(account_id) = account_id else {
        return Err(ApiError::not_implemented(
            "entity provider id resolution leg not yet ported",
        ));
    };
    let token = meta_token(&s, t, &account_id).await?;
    let out = s
        .provider
        .as_ref()
        .ok_or_else(|| ApiError::not_implemented("marketing provider client not wired"))?
        .meta_set_status(&token, &id, status)
        .await
        .map_err(|e| ApiError::bad(e.0))?;
    Ok(Json(json!({"ok": true, "status": status, "provider": out})))
}
