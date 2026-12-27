//! Thin marketing handlers: extract -> tenant tx -> repo -> shape.
//! Provider/OAuth/sync/money-posting legs stay honest 501 (mod.rs).

use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use axum::http::StatusCode;
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use ecomate_domain::marketing::{MARKETING_PLATFORMS, clamp_per_page, parse_page, total_pages};
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{ApiError, HandlerResult, PageQuery, SetAliases, UpdateConnection};
use super::repo;
use crate::tenant_middleware::TenantContext;

/// Marketing handler state.
#[derive(Clone)]
pub struct MarketingState {
    /// Tenant DB pool.
    pub db: Arc<DbPool>,
    /// Credential cipher seam (token decrypt, wave 14).
    pub cipher: Option<Arc<dyn crate::stores::CredentialCipher>>,
    /// Provider HTTP client seam (wave 14).
    pub provider: Option<Arc<ecomate_integrations::outbound::provider::ProviderHttp>>,
    /// BullMQ enqueue seam (wave 25, same producer seam as
    /// stores): webhook intake enqueues a marketing sync job.
    /// None = intake stores/dedupes only (scheduled sync sweep
    /// remains the backstop), never faked as enqueued.
    pub sync_enqueue: Option<Arc<dyn crate::stores::SyncEnqueuer>>,
}

/// Catalogue micro per attribution provider (per-provider gate
/// previously absent — MARKETING-COVERAGE.md). LinkedIn has no
/// catalogue key.
pub(super) fn provider_feature(provider: &str) -> Option<&'static str> {
    match provider {
        "facebook" | "meta" => Some("attribution_meta"),
        "google" | "google_ads" => Some("attribution_google"),
        "tiktok" => Some("attribution_tiktok"),
        _ => None,
    }
}

pub(super) fn provider_entitled(ctx: &Option<Extension<TenantContext>>, provider: &str) -> bool {
    match provider_feature(provider) {
        Some(f) => {
            let held: std::collections::HashSet<String> = ctx
                .as_ref()
                .and_then(|Extension(c)| c.record.features.clone())
                .unwrap_or_default()
                .into_iter()
                .collect();
            crate::guard::can_use(&held, f)
        }
        None => true,
    }
}

pub(super) fn assert_provider(
    ctx: &Option<Extension<TenantContext>>,
    provider: &str,
) -> Result<(), ApiError> {
    match provider_feature(provider) {
        Some(f) if !provider_entitled(ctx, provider) => Err(ApiError(HttpError::forbidden(
            format!("Feature \"{f}\" is not included in your plan"),
        ))),
        _ => Ok(()),
    }
}

pub(super) fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse::<Uuid>().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}
pub(super) fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    }
}
pub(super) fn rw() -> TxOptions {
    TxOptions::default()
}
pub(super) fn uuid(s: &str) -> Result<Uuid, ApiError> {
    s.parse::<Uuid>()
        .map_err(|_| ApiError::bad("Validation failed (uuid is expected)"))
}
pub(super) fn paged(data: Vec<Value>, total: i64, page: i64, per_page: i64) -> Json<Value> {
    Json(
        json!({"data": data, "total": total, "page": page, "perPage": per_page,
                "totalPages": total_pages(total, per_page)}),
    )
}
pub(super) fn page_of(q: &PageQuery) -> Result<(i64, i64), ApiError> {
    let (p, pp) = parse_page(q.page.as_deref(), q.per_page.as_deref()).map_err(ApiError::bad)?;
    Ok((p, clamp_per_page(pp)))
}

/// Honest 501 for provider/OAuth/sync/money legs (named in coverage).
pub(super) async fn not_yet() -> (StatusCode, Json<Value>) {
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(
            json!({"message": "not yet ported (wave 7 marketing: provider/oauth/sync/money leg)"}),
        ),
    )
}

/// GET /api/marketing/platforms — constants + oauthEnabled false
/// until platform OAuth availability leg lands (config-gated UI).
pub async fn list_platforms(ctx: Option<Extension<TenantContext>>) -> HandlerResult {
    Ok(Json(Value::Array(
        MARKETING_PLATFORMS
            .iter()
            .filter(|(slug, _)| provider_entitled(&ctx, slug))
            .map(|(slug, name)| json!({"slug": slug, "name": name, "oauthEnabled": false}))
            .collect(),
    )))
}

/// GET /api/marketing/connections
pub async fn list_connections(
    State(s): State<MarketingState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let include = q.include_disconnected.as_deref() == Some("true");
    let rows = with_tenant(&s.db, t, ro(), |conn| Box::pin(async move {
        let sql = r#"SELECT (to_jsonb(c) || jsonb_build_object(
            '_count', jsonb_build_object('adAccounts',
              (SELECT count(*) FROM "AdAccount" a WHERE a.tenant_id=$1::uuid AND a."connectionId"=c.id)))) AS j
            FROM "MarketingConnection" c
            WHERE c.tenant_id=$1::uuid AND ($2 OR c.status <> 'disconnected')
            ORDER BY c."createdAt" DESC"#;
        let rows: Vec<(Value,)> = sqlx::query_as(sql).bind(t).bind(include)
            .fetch_all(&mut *conn).await.map_err(repo::db_err)?;
        Ok::<_, ApiError>(rows.into_iter().map(|r| {
            let mut v = repo::sanitize(r.0);
            let n = v.pointer("/_count/adAccounts").and_then(Value::as_i64).unwrap_or(0);
            if let Some(o) = v.as_object_mut() {
                o.insert("hasActivity".into(), json!(n > 0));
                o.insert("canDelete".into(), json!(n == 0));
            }
            v
        }).collect::<Vec<_>>())
    })).await?;
    Ok(Json(Value::Array(rows)))
}

/// GET /api/marketing/connections/{id}
pub async fn get_connection(
    State(s): State<MarketingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::one(conn, t, "MarketingConnection", id).await })
    })
    .await?
    .ok_or_else(|| ApiError::not_found_msg("Connection not found"))?;
    Ok(Json(repo::sanitize(row)))
}

/// PUT /api/marketing/connections/{id} — non-token fields; token
/// rotation needs provider validation + encryption leg (501 if sent).
pub async fn update_connection(
    State(s): State<MarketingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(dto): Json<UpdateConnection>,
) -> HandlerResult {
    if dto.access_token.is_some() || dto.refresh_token.is_some() || dto.name.is_some() {
        return Ok(not_yet().await.1);
    }
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let n = sqlx::query(
                r#"UPDATE "MarketingConnection" SET
            "providerUserId" = COALESCE($3, "providerUserId"),
            "tokenExpiry" = COALESCE($4::timestamptz, "tokenExpiry"), "updatedAt"=now()
            WHERE tenant_id=$1::uuid AND id::text=$2"#,
            )
            .bind(t)
            .bind(id.to_string())
            .bind(dto.provider_user_id.as_deref())
            .bind(dto.token_expiry.as_deref())
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if n.rows_affected() == 0 {
                return Err(ApiError::not_found_msg("Connection not found"));
            }
            repo::one(conn, t, "MarketingConnection", id).await
        })
    })
    .await?
    .ok_or_else(|| ApiError::not_found_msg("Connection not found"))?;
    Ok(Json(repo::sanitize(row)))
}

/// POST disconnect: wipe tokens, deactivate accounts, audit.
/// Provider revocation leg not ported (metadata providerRevoked=false).
pub async fn disconnect_connection(
    State(s): State<MarketingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let n = repo::exec(
                conn,
                r#"UPDATE "MarketingConnection" SET status='disconnected',
            "accessTokenEnc"='', "refreshTokenEnc"=NULL, "tokenExpiry"=NULL, "updatedAt"=now()
            WHERE tenant_id=$1::uuid AND id::text=$2"#,
                t,
                id,
            )
            .await?;
            if n == 0 {
                return Err(ApiError::not_found_msg("Connection not found"));
            }
            repo::exec(
                conn,
                r#"UPDATE "AdAccount" SET "isActive"=false, "updatedAt"=now()
            WHERE tenant_id=$1::uuid AND "connectionId"::text=$2"#,
                t,
                id,
            )
            .await?;
            repo::audit(
                conn,
                t,
                "connection.disconnect",
                "connection",
                id,
                json!({"providerRevoked": false}),
            )
            .await?;
            repo::one(conn, t, "MarketingConnection", id).await
        })
    })
    .await?
    .ok_or_else(|| ApiError::not_found_msg("Connection not found"))?;
    Ok(Json(repo::sanitize(row)))
}

/// DELETE connection: delete only with zero ad accounts, else disconnect.
pub async fn remove_connection(
    State(s): State<MarketingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let out = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let exists = repo::one(conn, t, "MarketingConnection", id).await?;
            if exists.is_none() {
                return Err(ApiError::not_found_msg("Connection not found"));
            }
            let (n,): (i64,) = sqlx::query_as(
                r#"SELECT count(*) FROM "AdAccount" WHERE tenant_id=$1::uuid AND "connectionId"::text=$2"#,
            )
            .bind(t)
            .bind(id.to_string())
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if n > 0 {
                repo::exec(
                    conn,
                    r#"UPDATE "MarketingConnection" SET status='disconnected',
                "accessTokenEnc"='', "refreshTokenEnc"=NULL, "tokenExpiry"=NULL, "updatedAt"=now()
                WHERE tenant_id=$1::uuid AND id::text=$2"#,
                    t,
                    id,
                )
                .await?;
                repo::exec(
                    conn,
                    r#"UPDATE "AdAccount" SET "isActive"=false, "updatedAt"=now()
                WHERE tenant_id=$1::uuid AND "connectionId"::text=$2"#,
                    t,
                    id,
                )
                .await?;
                let row = repo::one(conn, t, "MarketingConnection", id).await?;
                return Ok(
                    json!({"success": true, "deleted": false, "disconnected": true,
                             "connection": row.map(repo::sanitize)}),
                );
            }
            repo::exec(
                conn,
                r#"DELETE FROM "MarketingConnection" WHERE tenant_id=$1::uuid AND id::text=$2"#,
                t,
                id,
            )
            .await?;
            Ok(json!({"success": true, "deleted": true, "disconnected": false}))
        })
    })
    .await?;
    Ok(Json(out))
}

macro_rules! paged_list {
    ($name:ident, $table:literal, $extra:literal, $bind:expr) => {
        paged_list!($name, $table, $extra, $bind, r#"t."createdAt" DESC"#);
    };
    ($name:ident, $table:literal, $extra:literal, $bind:expr, $order:literal) => {
        pub async fn $name(
            State(s): State<MarketingState>,
            ctx: Option<Extension<TenantContext>>,
            Query(q): Query<PageQuery>,
        ) -> HandlerResult {
            let t = tenant(&ctx)?;
            let (page, pp) = page_of(&q)?;
            let binds: Vec<Option<String>> = $bind(&q);
            let (data, total) = with_tenant(&s.db, t, ro(), |conn| {
                Box::pin(async move {
                    repo::page(conn, t, $table, $extra, $order, page, pp, &binds).await
                })
            })
            .await?;
            Ok(paged(data, total, page, pp))
        }
    };
}
paged_list!(
    list_insights,
    "MarketingCampaignInsight",
    r#"AND ($2::text IS NULL OR t."campaignId"::text=$2)
       AND ($3::text IS NULL OR t.date >= $3::date)
       AND ($4::text IS NULL OR t.date <= $4::date)"#,
    |q: &PageQuery| vec![
        q.campaign_id.clone(),
        q.from_date.clone(),
        q.to_date.clone()
    ]
);
paged_list!(
    list_sessions,
    "MarketingSession",
    r#"AND ($2::text IS NULL OR t."utmCampaign"=$2)"#,
    |q: &PageQuery| vec![q.utm_campaign.clone()]
);
/// GET /api/marketing/attributions — page shape with nested
/// order/campaign (the admin table reads a.order.displayId /
/// a.campaign.name; a raw row_to_json has neither and crashed it).
/// OrderAttribution has attributedAt/updatedAt, NO createdAt —
/// ordering by createdAt 500'd every list (cycle-13).
pub async fn list_attributions(
    State(s): State<MarketingState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (page, pp) = page_of(&q)?;
    let campaign_id = q.campaign_id.clone();
    let (data, total) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value, i64)> = sqlx::query_as(
                r#"SELECT jsonb_build_object(
                     'id', a.id::text, 'orderId', a."orderId"::text,
                     'campaignId', a."campaignId"::text,
                     'confidence', a.confidence,
                     'method', a.method::text,
                     'explanation', a.explanation,
                     'attributedAt', to_char(a."attributedAt" AT TIME ZONE 'UTC',
                       'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                     'order', CASE WHEN o.id IS NULL THEN NULL ELSE
                       jsonb_build_object('id', o.id, 'displayId', o."displayId",
                         'total', o.total::text,
                         'createdAt', to_char(o."createdAt" AT TIME ZONE 'UTC',
                           'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END,
                     'campaign', CASE WHEN c.id IS NULL THEN NULL ELSE
                       jsonb_build_object('id', c.id::text, 'name', c.name) END
                   ) AS j, count(*) OVER () AS total
                   FROM "OrderAttribution" a
                   LEFT JOIN "Order" o
                     ON o.tenant_id=$1::uuid AND o.id=a."orderId"::text
                   LEFT JOIN "MarketingCampaign" c
                     ON c.tenant_id=$1::uuid AND c.id=a."campaignId"
                   WHERE a.tenant_id=$1::uuid
                     AND ($2::text IS NULL OR a."campaignId"::text=$2)
                   ORDER BY a."attributedAt" DESC, a.id DESC
                   LIMIT $3 OFFSET $4"#,
            )
            .bind(t)
            .bind(&campaign_id)
            .bind(pp)
            .bind((page - 1) * pp)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let total = rows.first().map(|r| r.1).unwrap_or(0);
            Ok::<_, ApiError>((rows.into_iter().map(|r| r.0).collect::<Vec<_>>(), total))
        })
    })
    .await?;
    Ok(paged(data, total, page, pp))
}
paged_list!(list_audit, "MarketingAuditLog", "", |_q: &PageQuery| vec![]);
paged_list!(
    list_funding,
    "MarketingFundingEntry",
    r#"AND ($2::text IS NULL OR t."adAccountId"::text=$2)"#,
    |q: &PageQuery| vec![q.ad_account_id.clone()]
);
paged_list!(
    list_payments,
    "MarketingPayment",
    r#"AND ($2::text IS NULL OR t."adAccountId"::text=$2)
       AND ($3::text IS NULL OR t.status::text=$3)"#,
    |q: &PageQuery| vec![q.ad_account_id.clone(), q.status.clone()]
);

/// GET payment
pub async fn get_payment(
    State(s): State<MarketingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::one(conn, t, "MarketingPayment", id).await })
    })
    .await?
    .ok_or_else(|| ApiError::not_found_msg("Payment not found"))?;
    Ok(Json(row))
}

/// GET funding summary (Node shape; amounts as numbers).
pub async fn funding_summary(
    State(s): State<MarketingState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT jsonb_build_object(
            'adAccountId', l."adAccountId", 'adAccountName', a.name,
            'remainingAmount', COALESCE(sum(l."remainingAmount"),0),
            'receivedAmount', COALESCE(sum(l."receivedAmount"),0),
            'consumedAmount', COALESCE(sum(l."consumedAmount"),0)) AS j
            FROM "MarketingFundingLedger" l
            LEFT JOIN "AdAccount" a ON a.id=l."adAccountId" AND a.tenant_id=$1::uuid
            WHERE l.tenant_id=$1::uuid GROUP BY l."adAccountId", a.name
            ORDER BY l."adAccountId""#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(rows.into_iter().map(|r| r.0).collect::<Vec<_>>())
        })
    })
    .await?;
    Ok(Json(Value::Array(rows)))
}

/// GET campaign aliases (SystemSetting marketing_campaign_aliases).
pub async fn list_aliases(
    State(s): State<MarketingState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let v = with_tenant(&s.db, t, ro(), |conn| Box::pin(async move {
        let row: Option<(Value,)> = sqlx::query_as(
            r#"SELECT value FROM "SystemSetting" WHERE tenant_id=$1::uuid AND key='marketing_campaign_aliases'"#)
            .bind(t).fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
        Ok::<_, ApiError>(row.map(|r| r.0).unwrap_or_else(|| json!([])))
    })).await?;
    Ok(Json(v))
}

/// PUT campaign aliases (replace whole map).
pub async fn set_aliases(
    State(s): State<MarketingState>,
    ctx: Option<Extension<TenantContext>>,
    Json(dto): Json<SetAliases>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let value = json!(
        dto.aliases
            .iter()
            .map(|a| json!({"utmValue": a.utm_value, "campaignId": a.campaign_id}))
            .collect::<Vec<_>>()
    );
    let v = value.clone();
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "SystemSetting" (tenant_id, key, value, "updatedAt")
            VALUES ($1::uuid, 'marketing_campaign_aliases', $2, now())
            ON CONFLICT (tenant_id, key) DO UPDATE SET value=$2, "updatedAt"=now()"#,
            )
            .bind(t)
            .bind(&v)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(value))
}
