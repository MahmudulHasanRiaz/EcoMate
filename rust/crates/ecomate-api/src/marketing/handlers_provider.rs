//! Provider legs (wave 14 + 19): Meta token probe + entity on/off.
//! Node: only Meta sync adapter implemented; Google/TikTok on/off
//! = `On/off control is not available for {slug} yet.` Token only
//! via cipher decrypt seam; never logged/returned. Entity status
//! claim: local flip first (exactly one sender), provider send,
//! revert on failure, audit on finalize (Node setEntityStatus).

use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_db::with_tenant;
use serde_json::{Value, json};

use super::dto::{ApiError, HandlerResult};
use super::handlers::{MarketingState, ro, rw, tenant, uuid};
use super::repo;
use crate::tenant_middleware::TenantContext;

type Ctx = Option<Extension<TenantContext>>;

fn decrypt_token(s: &MarketingState, blob: &str) -> Result<String, ApiError> {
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

/// (slug, connection status, token blob) for a connection id.
async fn connection_secret(
    s: &MarketingState,
    t: uuid::Uuid,
    connection_id: uuid::Uuid,
) -> Result<Option<(String, String, Option<String>)>, ApiError> {
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let row: Option<(Option<String>, String, Option<String>)> = sqlx::query_as(
                "SELECT p.slug::text, c.status::text, c.\"accessTokenEnc\" \
                 FROM \"MarketingConnection\" c \
                 LEFT JOIN \"MarketingPlatform\" p ON p.id=c.\"platformId\" \
                 WHERE c.tenant_id=$1::uuid AND c.id=$2",
            )
            .bind(t)
            .bind(connection_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(
                row.map(|(slug, status, blob)| (slug.unwrap_or_default(), status, blob)),
            )
        })
    })
    .await
}

async fn connection_of_account(
    s: &MarketingState,
    t: uuid::Uuid,
    ad_account_id: uuid::Uuid,
) -> Result<Option<uuid::Uuid>, ApiError> {
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let row: Option<(Option<uuid::Uuid>,)> = sqlx::query_as(
                "SELECT \"connectionId\" FROM \"AdAccount\" \
                 WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1",
            )
            .bind(t)
            .bind(ad_account_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.and_then(|r| r.0))
        })
    })
    .await
}

/// Meta token for an ad account's connection (refresh/sync probe).
async fn meta_token(
    s: &MarketingState,
    t: uuid::Uuid,
    ad_account_id: &str,
) -> Result<String, ApiError> {
    if s.provider.is_none() {
        return Err(ApiError::not_implemented(
            "marketing provider client not wired",
        ));
    }
    let account_id =
        uuid(ad_account_id).map_err(|_| ApiError::not_found_msg("Ad account not found"))?;
    let connection_id = connection_of_account(s, t, account_id)
        .await?
        .ok_or_else(|| ApiError::not_found_msg("Ad account not found"))?;
    let (slug, _status, blob) = connection_secret(s, t, connection_id)
        .await?
        .ok_or_else(|| ApiError::not_found_msg("Ad account not found"))?;
    if slug != "facebook" {
        return Err(ApiError::not_implemented(
            "provider sync adapter not implemented for this platform",
        ));
    }
    let blob = blob
        .filter(|b| !b.is_empty())
        .ok_or_else(|| ApiError::bad("Marketing connection token not configured"))?;
    decrypt_token(s, &blob)
}

/// POST ad-accounts/{id}/refresh + /sync — Meta token status probe.
pub async fn refresh_ad_account(
    State(s): State<MarketingState>,
    ctx: Ctx,
    Path(id): Path<String>,
) -> HandlerResult {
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

fn level_spec(level: &str) -> (&'static str, &'static str, &'static str) {
    match level {
        "adset" => ("MarketingAdSet", "providerAdSetId", "Ad set not found"),
        "ad" => ("MarketingAd", "providerAdId", "Ad not found"),
        _ => (
            "MarketingCampaign",
            "providerCampaignId",
            "Campaign not found",
        ),
    }
}

/// Node setEntityStatus: claim flip -> Meta send -> finalize/revert.
#[allow(clippy::type_complexity)]
pub(super) async fn set_entity_status(
    s: &MarketingState,
    ctx: &Ctx,
    actor_id: Option<String>,
    id: &str,
    level: &'static str,
    status: &'static str,
) -> HandlerResult {
    let t = tenant(ctx)?;
    let eid = uuid(id)?;
    let (table, provider_col, not_found) = level_spec(level);
    let join = match level {
        "adset" => {
            "JOIN \"MarketingCampaign\" c ON c.id=e.\"campaignId\" \
                    AND c.tenant_id=$1::uuid"
        }
        "ad" => {
            "JOIN \"MarketingAdSet\" a ON a.id=e.\"adSetId\" \
                 AND a.tenant_id=$1::uuid \
                 JOIN \"MarketingCampaign\" c ON c.id=a.\"campaignId\" \
                 AND c.tenant_id=$1::uuid"
        }
        _ => "",
    };
    let account_expr = if level == "campaign" {
        "e.\"adAccountId\""
    } else {
        "c.\"adAccountId\""
    };
    let sql = format!(
        "SELECT e.\"{provider_col}\", e.status, e.\"deletedFromProvider\", \
         {account_expr} FROM \"{table}\" e {join} \
         WHERE e.tenant_id=$1::uuid AND e.id=$2 LIMIT 1"
    );
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let row: Option<(
                Option<String>,
                Option<String>,
                Option<bool>,
                Option<uuid::Uuid>,
            )> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(eid)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row)
        })
    })
    .await?
    .ok_or_else(|| ApiError::not_found_msg(not_found))?;
    let (provider_entity_id, prior_status, deleted, ad_account_id) = row;
    if deleted == Some(true) || prior_status.as_deref() == Some("DELETED") {
        return Err(ApiError::bad(format!(
            "This {level} was deleted at the provider and cannot be re-enabled. Duplicate it in the provider ads manager instead."
        )));
    }
    let inactive = || ApiError::bad("The ad account connection is not active. Reconnect it first.");
    let connection_id = connection_of_account(s, t, ad_account_id.ok_or_else(inactive)?)
        .await?
        .ok_or_else(inactive)?;
    let (slug, conn_status, blob) = connection_secret(s, t, connection_id)
        .await?
        .ok_or_else(inactive)?;
    if conn_status != "connected" {
        return Err(inactive());
    }
    if slug != "facebook" {
        return Err(ApiError::bad(format!(
            "On/off control is not available for {slug} yet."
        )));
    }
    let provider_entity_id = provider_entity_id
        .filter(|x| !x.is_empty())
        .ok_or_else(|| ApiError::bad("Marketing connection token not configured"))?;
    let claimed = if prior_status.as_deref() == Some(status) {
        false
    } else {
        let sql = format!(
            "UPDATE \"{table}\" SET status=$3, \"isArchived\"=false, \"updatedAt\"=now() \
             WHERE tenant_id=$1::uuid AND id=$2 AND status IS DISTINCT FROM $3"
        );
        with_tenant(&s.db, t, rw(), |conn| {
            Box::pin(async move {
                let n = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(t)
                    .bind(eid)
                    .bind(status)
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                Ok::<_, ApiError>(n.rows_affected() > 0)
            })
        })
        .await?
    };
    if !claimed {
        return Ok(Json(
            json!({"ok": true, "level": level, "id": id, "status": status}),
        ));
    }
    let send = async {
        let blob = blob
            .clone()
            .filter(|b| !b.is_empty())
            .ok_or_else(|| ApiError::bad("Marketing connection token not configured"))?;
        let token = decrypt_token(s, &blob)?;
        s.provider
            .as_ref()
            .ok_or_else(|| ApiError::not_implemented("marketing provider client not wired"))?
            .meta_set_status(&token, &provider_entity_id, status)
            .await
            .map_err(|e| ApiError::bad(e.0))
    }
    .await;
    if let Err(e) = send {
        let sql = format!(
            "UPDATE \"{table}\" SET status=$3, \"updatedAt\"=now() \
             WHERE tenant_id=$1::uuid AND id=$2"
        );
        let _ = with_tenant(&s.db, t, rw(), |conn| {
            Box::pin(async move {
                sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(t)
                    .bind(eid)
                    .bind(prior_status.as_deref())
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                Ok::<_, ApiError>(())
            })
        })
        .await;
        let verb = if status == "ACTIVE" {
            "enable"
        } else {
            "pause"
        };
        return Err(ApiError::bad(format!(
            "Failed to {verb} {level}: {}",
            e.0.message.as_str().unwrap_or_default()
        )));
    }
    let entity_id = id.to_string();
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO \"MarketingAuditLog\" (tenant_id, id, action, \"entityType\", \
                 \"entityId\", \"actorId\", metadata, \"createdAt\") \
                 VALUES ($1::uuid, gen_random_uuid(), $2, $3, $4, $5, $6, now())",
            )
            .bind(t)
            .bind(format!(
                "{level}.{}",
                if status == "ACTIVE" {
                    "enable"
                } else {
                    "pause"
                }
            ))
            .bind(level)
            .bind(&entity_id)
            .bind(actor_id.as_deref())
            .bind(json!({"provider": slug}))
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(
        json!({"ok": true, "level": level, "id": id, "status": status}),
    ))
}

/// POST campaigns/ad-sets/ads {id}/pause|resume (Meta).
pub async fn entity_status(
    State(s): State<MarketingState>,
    ctx: Ctx,
    actor: Option<Extension<crate::inbox::InboxActor>>,
    Path(id): Path<String>,
    level: &'static str,
    status: &'static str,
) -> HandlerResult {
    set_entity_status(
        &s,
        &ctx,
        actor.and_then(|Extension(a)| a.user_id),
        &id,
        level,
        status,
    )
    .await
}
