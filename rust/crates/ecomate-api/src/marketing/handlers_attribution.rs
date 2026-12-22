//! Attribution + capture legs (wave 20). Node evidence:
//! marketing-attribution.service.ts (captureSession,
//! resolveFromOrder, rebuildMissing, matchCampaign),
//! marketing-capture.controller.ts (public, storefront rate
//! limit at the guard layer), dto/marketing.dto.ts
//! (CaptureSessionDto, AttributionRebuildDto), and
//! marketing-pinned-drizzle.repository.ts (column shapes,
//! ordersMissingAttribution: kind SALE, oldest first, cap 500,
//! ad/adSet provider-id lookups). No money in these routes
//! (confidence is int); allocations/snapshot rebuild are
//! separate money engines and stay named honest 501 below.
//! Capture and rebuild each run in ONE tenant tx (advisory
//! xact lock serialises same-token captures / concurrent
//! rebuilds; Node used separate read/write txs per order).

use axum::Json;
use axum::extract::{Extension, State};
use axum::http::HeaderMap;
use ecomate_db::with_tenant;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::dto::{ApiError, HandlerResult};
use super::handlers::{MarketingState, rw, tenant};
use super::handlers_attribution_logic::{
    AdTarget, CampaignRef, SessionRow, attr_str, click_id_of, decide_final, decide_pre_ad,
    first_non_empty, forwarded_client_ip, merge, parse_aliases, snapshot_attribution, valid_day,
};
use super::repo;
use crate::tenant_middleware::TenantContext;

type Ctx = Option<Extension<TenantContext>>;

/// Node CaptureSessionDto (sessionToken required non-empty,
/// userAgent max 512, rest optional strings).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureDto {
    pub session_token: Option<String>,
    pub visitor_id: Option<String>,
    pub fbclid: Option<String>,
    pub click_id: Option<String>,
    pub utm_source: Option<String>,
    pub utm_medium: Option<String>,
    pub utm_campaign: Option<String>,
    pub utm_content: Option<String>,
    pub utm_term: Option<String>,
    pub referrer: Option<String>,
    pub gclid: Option<String>,
    pub wbraid: Option<String>,
    pub gbraid: Option<String>,
    pub msclkid: Option<String>,
    pub ttclid: Option<String>,
    pub twclid: Option<String>,
    pub igshid: Option<String>,
    pub landing_url: Option<String>,
    pub user_agent: Option<String>,
}

/// Node AttributionRebuildDto (optional date strings).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RebuildDto {
    pub from_date: Option<String>,
    pub to_date: Option<String>,
}

/// Node matchCampaign: exact provider id/name, then
/// case-insensitive trimmed, then operator alias. Only
/// campaigns not deleted from provider; never guessed.
async fn match_campaign(
    conn: &mut PgConnection,
    t: Uuid,
    value: Option<&str>,
) -> Result<Option<CampaignRef>, ApiError> {
    let raw = value.unwrap_or("").trim();
    if raw.is_empty() {
        return Ok(None);
    }
    for cond in [
        r#"("providerCampaignId" = $2 OR name = $2)"#,
        r#"(lower("providerCampaignId"::text) = lower($2) OR lower(name::text) = lower($2))"#,
    ] {
        let sql = format!(
            r#"SELECT id::text, name FROM "MarketingCampaign"
               WHERE tenant_id=$1::uuid AND "deletedFromProvider" = false AND {cond} LIMIT 1"#
        );
        let row: Option<(String, String)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(t)
            .bind(raw)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
        if let Some((id, name)) = row {
            return Ok(Some(CampaignRef { id, name }));
        }
    }
    let setting: Option<(Option<String>,)> = sqlx::query_as(
        r#"SELECT value::text FROM "SystemSetting"
           WHERE tenant_id=$1::uuid AND key='marketing_campaign_aliases'"#,
    )
    .bind(t)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let aliases = parse_aliases(setting.as_ref().and_then(|r| r.0.as_deref()));
    let Some(aliased_id) = aliases.get(&raw.to_lowercase()) else {
        return Ok(None);
    };
    let row: Option<(String, String)> = sqlx::query_as(
        r#"SELECT id::text, name FROM "MarketingCampaign"
           WHERE tenant_id=$1::uuid AND id::text=$2 AND "deletedFromProvider" = false LIMIT 1"#,
    )
    .bind(t)
    .bind(aliased_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(row.map(|(id, name)| CampaignRef { id, name }))
}

const SESSION_COLS: &str = r#"id::text, "campaignId"::text, "adSetId"::text, "adId"::text"#;
fn session_row(r: (String, Option<String>, Option<String>, Option<String>)) -> SessionRow {
    SessionRow {
        id: r.0,
        campaign_id: r.1,
        ad_set_id: r.2,
        ad_id: r.3,
    }
}

/// POST /api/marketing/capture — public storefront capture
/// (tenant from host context; storefront rate limit is the
/// guard layer's leg). Upsert by sessionToken with Node
/// merge semantics; campaign matched at capture time.
pub async fn capture(
    State(s): State<MarketingState>,
    ctx: Ctx,
    headers: HeaderMap,
    Json(dto): Json<CaptureDto>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let token = dto
        .session_token
        .as_deref()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| ApiError::bad("sessionToken should not be empty"))?
        .to_string();
    if dto.user_agent.as_deref().is_some_and(|ua| ua.len() > 512) {
        return Err(ApiError::bad(
            "userAgent must be shorter than or equal to 512 characters",
        ));
    }
    let ip = forwarded_client_ip(&headers);
    let out = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
                .bind(format!("marketing-capture:{t}:{token}"))
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let campaign = match_campaign(conn, t, dto.utm_campaign.as_deref()).await?;
            // (id, fbclid, clickId, utmSource, utmMedium, utmCampaign,
            //  utmContent, utmTerm, referrer, landingUrl, ip, userAgent, campaignId)
            #[allow(clippy::type_complexity)]
            let existing: Option<(
                String,
                Option<String>,
                Option<String>,
                Option<String>,
                Option<String>,
                Option<String>,
                Option<String>,
                Option<String>,
                Option<String>,
                Option<String>,
                Option<String>,
                Option<String>,
                Option<String>,
            )> = sqlx::query_as(
                r#"SELECT id::text, fbclid, "clickId", "utmSource", "utmMedium",
                   "utmCampaign", "utmContent", "utmTerm", referrer, "landingUrl",
                   ip, "userAgent", "campaignId"::text
                   FROM "MarketingSession"
                   WHERE tenant_id=$1::uuid AND "sessionToken"=$2 LIMIT 1 FOR UPDATE"#,
            )
            .bind(t)
            .bind(&token)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let e = existing.as_ref();
            let incoming_click = first_non_empty([
                dto.click_id.as_deref(),
                dto.fbclid.as_deref(),
                dto.gclid.as_deref(),
                dto.wbraid.as_deref(),
                dto.gbraid.as_deref(),
                dto.msclkid.as_deref(),
                dto.ttclid.as_deref(),
                dto.twclid.as_deref(),
                dto.igshid.as_deref(),
            ]);
            // Node: visitorId is NOT merged (dto ?? 'anonymous').
            let visitor = dto.visitor_id.as_deref().unwrap_or("anonymous");
            let fields: [Option<&str>; 11] = [
                merge(dto.fbclid.as_deref(), e.and_then(|r| r.1.as_deref())),
                merge(incoming_click, e.and_then(|r| r.2.as_deref())),
                merge(dto.utm_source.as_deref(), e.and_then(|r| r.3.as_deref())),
                merge(dto.utm_medium.as_deref(), e.and_then(|r| r.4.as_deref())),
                merge(dto.utm_campaign.as_deref(), e.and_then(|r| r.5.as_deref())),
                merge(dto.utm_content.as_deref(), e.and_then(|r| r.6.as_deref())),
                merge(dto.utm_term.as_deref(), e.and_then(|r| r.7.as_deref())),
                merge(dto.referrer.as_deref(), e.and_then(|r| r.8.as_deref())),
                merge(dto.landing_url.as_deref(), e.and_then(|r| r.9.as_deref())),
                merge(ip.as_deref(), e.and_then(|r| r.10.as_deref())),
                merge(dto.user_agent.as_deref(), e.and_then(|r| r.11.as_deref())),
            ];
            let campaign_id = campaign
                .as_ref()
                .map(|c| c.id.as_str())
                .or_else(|| e.and_then(|r| r.12.as_deref()));
            if let Some(row) = &existing {
                sqlx::query(
                    r#"UPDATE "MarketingSession" SET "visitorId"=$3, fbclid=$4,
                       "clickId"=$5, "utmSource"=$6, "utmMedium"=$7, "utmCampaign"=$8,
                       "utmContent"=$9, "utmTerm"=$10, referrer=$11, "landingUrl"=$12,
                       ip=$13, "userAgent"=$14, "campaignId"=$15::uuid,
                       "endedAt"=NULL, "updatedAt"=now()
                       WHERE tenant_id=$1::uuid AND id=$2::uuid"#,
                )
                .bind(t)
                .bind(&row.0)
                .bind(visitor)
                .bind(fields[0])
                .bind(fields[1])
                .bind(fields[2])
                .bind(fields[3])
                .bind(fields[4])
                .bind(fields[5])
                .bind(fields[6])
                .bind(fields[7])
                .bind(fields[8])
                .bind(fields[9])
                .bind(fields[10])
                .bind(campaign_id)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                return Ok::<_, ApiError>(json!({"id": row.0, "created": false}));
            }
            let (id,): (String,) = sqlx::query_as(
                r#"INSERT INTO "MarketingSession"
                   (tenant_id, id, "sessionToken", "visitorId", fbclid, "clickId",
                    "utmSource", "utmMedium", "utmCampaign", "utmContent", "utmTerm",
                    referrer, "landingUrl", ip, "userAgent", "campaignId",
                    "startedAt", "endedAt", "createdAt", "updatedAt")
                   VALUES ($1::uuid, gen_random_uuid(), $2, $3, $4, $5, $6, $7, $8,
                    $9, $10, $11, $12, $13, $14, $15::uuid, now(), NULL, now(), now())
                   RETURNING id::text"#,
            )
            .bind(t)
            .bind(&token)
            .bind(visitor)
            .bind(fields[0])
            .bind(fields[1])
            .bind(fields[2])
            .bind(fields[3])
            .bind(fields[4])
            .bind(fields[5])
            .bind(fields[6])
            .bind(fields[7])
            .bind(fields[8])
            .bind(fields[9])
            .bind(fields[10])
            .bind(campaign_id)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok(json!({"id": id, "created": true}))
        })
    })
    .await?;
    Ok(Json(out))
}

/// Node resolveAdTarget: session ad/adSet first, else
/// utm_content = provider ad id, utm_term = provider ad set
/// id (exact unique-id lookups only, never guessed).
#[allow(clippy::type_complexity)]
async fn resolve_ad_target(
    conn: &mut PgConnection,
    t: Uuid,
    attr: Option<&Value>,
    session: Option<&SessionRow>,
) -> Result<Option<AdTarget>, ApiError> {
    let mut ad_id = session.and_then(|s| s.ad_id.clone());
    let mut ad_set_id = session.and_then(|s| s.ad_set_id.clone());
    let mut campaign_id: Option<String> = None;
    let mut campaign_name: Option<String> = None;
    let content = attr_str(attr, &["utm_content", "utmContent"]);
    if ad_id.is_none()
        && let Some(content) = content.filter(|v| !v.is_empty())
    {
        let ad: Option<(String, Option<String>, Option<String>, Option<String>)> = sqlx::query_as(
            r#"SELECT a.id::text, a."adSetId"::text, s."campaignId"::text, c.name
                       FROM "MarketingAd" a
                       LEFT JOIN "MarketingAdSet" s
                         ON s.tenant_id=$1::uuid AND s.id=a."adSetId"
                       LEFT JOIN "MarketingCampaign" c
                         ON c.tenant_id=$1::uuid AND c.id=s."campaignId"
                       WHERE a.tenant_id=$1::uuid AND a."providerAdId"=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(content)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        if let Some((id, set_id, camp_id, camp_name)) = ad {
            ad_id = Some(id);
            ad_set_id = ad_set_id.or(set_id);
            campaign_id = camp_id;
            campaign_name = camp_name;
        }
    }
    let term = attr_str(attr, &["utm_term", "utmTerm"]);
    if ad_set_id.is_none()
        && let Some(term) = term.filter(|v| !v.is_empty())
    {
        let ad_set: Option<(String, Option<String>, Option<String>)> = sqlx::query_as(
            r#"SELECT s.id::text, s."campaignId"::text, c.name
                   FROM "MarketingAdSet" s
                   LEFT JOIN "MarketingCampaign" c
                     ON c.tenant_id=$1::uuid AND c.id=s."campaignId"
                   WHERE s.tenant_id=$1::uuid AND s."providerAdSetId"=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(term)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        if let Some((id, camp_id, camp_name)) = ad_set {
            ad_set_id = Some(id);
            campaign_id = campaign_id.or(camp_id);
            campaign_name = campaign_name.or(camp_name);
        }
    }
    if ad_id.is_none() && ad_set_id.is_none() {
        return Ok(None);
    }
    Ok(Some(AdTarget {
        ad_id,
        ad_set_id,
        campaign_id,
        campaign_name,
    }))
}

struct OrderRow {
    id: String,
    source_type: Option<String>,
    source_entity: Option<String>,
    tracking_session_id: Option<String>,
    attribution: Option<Value>,
}

/// Node resolveFromOrder for one order inside the rebuild tx.
/// Exactly one OrderAttribution per order: existing row means
/// no-op, never overwritten.
async fn resolve_one(conn: &mut PgConnection, t: Uuid, order: &OrderRow) -> Result<bool, ApiError> {
    let (exists,): (bool,) = sqlx::query_as(
        r#"SELECT EXISTS (SELECT 1 FROM "OrderAttribution"
           WHERE tenant_id=$1::uuid AND "orderId"=$2::uuid)"#,
    )
    .bind(t)
    .bind(&order.id)
    .fetch_one(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    if exists {
        return Ok(false);
    }
    let attr = order
        .attribution
        .as_ref()
        .filter(|v| !v.is_null())
        .map(snapshot_attribution);
    let attr = attr.as_ref();
    // utm_campaign first; sourceEntity (storefront identity) last.
    let campaign_value = first_non_empty([
        attr_str(attr, &["utm_campaign"]),
        attr_str(attr, &["utmCampaign"]),
        order.source_entity.as_deref(),
    ])
    .map(str::to_string);
    let session = match order.tracking_session_id.as_deref() {
        Some(token) if !token.is_empty() => {
            let sql = format!(
                r#"SELECT {SESSION_COLS} FROM "MarketingSession"
                   WHERE tenant_id=$1::uuid AND "sessionToken"=$2 LIMIT 1"#
            );
            sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(token)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?
                .map(session_row)
        }
        _ => None,
    };
    let click_id = click_id_of(attr);
    let click_session = match &click_id {
        Some(click_id) => {
            let sql = format!(
                r#"SELECT {SESSION_COLS} FROM "MarketingSession"
                   WHERE tenant_id=$1::uuid AND ("clickId"=$2 OR fbclid=$2)
                   ORDER BY "createdAt" DESC LIMIT 1"#
            );
            sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(click_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?
                .map(session_row)
        }
        None => None,
    };
    let utm_campaign = match &campaign_value {
        Some(value) => match_campaign(conn, t, Some(value)).await?,
        None => None,
    };
    let (target, session_row) = decide_pre_ad(
        session.as_ref(),
        order.tracking_session_id.as_deref(),
        click_session.as_ref(),
        click_id.as_deref(),
        utm_campaign.as_ref(),
        campaign_value.as_deref(),
        order.source_type.as_deref(),
    );
    let ad = resolve_ad_target(conn, t, attr, session_row.as_ref()).await?;
    let Some(target) = decide_final(target, ad.as_ref()) else {
        return Ok(false);
    };
    sqlx::query(
        r#"INSERT INTO "OrderAttribution"
           (tenant_id, id, "orderId", "sessionId", "campaignId", "adSetId", "adId",
            confidence, method, explanation, "attributionVersion",
            "attributedAt", "updatedAt")
           VALUES ($1::uuid, gen_random_uuid(), $2::uuid, $3::uuid, $4::uuid,
            $5::uuid, $6::uuid, $7, $8::"OrderAttributionMethod", $9, 1, now(), now())"#,
    )
    .bind(t)
    .bind(&order.id)
    .bind(target.session_id.as_deref())
    .bind(target.campaign_id.as_deref())
    .bind(ad.as_ref().and_then(|a| a.ad_set_id.as_deref()))
    .bind(ad.as_ref().and_then(|a| a.ad_id.as_deref()))
    .bind(target.confidence)
    .bind(target.method)
    .bind(&target.explanation)
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(true)
}

/// POST /api/marketing/attribution/rebuild — fill attribution
/// gaps only (kind SALE, no OrderAttribution yet, oldest
/// first, cap 500; explicit range or all). One atomic tx.
#[allow(clippy::type_complexity)]
pub async fn rebuild(
    State(s): State<MarketingState>,
    ctx: Ctx,
    body: Option<Json<RebuildDto>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let dto = body.map(|Json(d)| d).unwrap_or_default();
    for date in [&dto.from_date, &dto.to_date].into_iter().flatten() {
        if !valid_day(date) {
            return Err(ApiError::bad(format!(
                "fromDate/toDate must be a valid date (YYYY-MM-DD): {date}"
            )));
        }
    }
    let from = dto.from_date.as_ref().map(|d| format!("{d}T00:00:00Z"));
    let to = dto.to_date.as_ref().map(|d| format!("{d}T23:59:59Z"));
    let out = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
                .bind(format!("marketing-attribution-rebuild:{t}"))
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let rows: Vec<(
                String,
                Option<String>,
                Option<String>,
                Option<String>,
                Option<Value>,
            )> = sqlx::query_as(
                r#"SELECT o.id::text, o."sourceType", o."sourceEntity",
                   o."trackingSessionId", o.attribution
                   FROM "Order" o
                   WHERE o.tenant_id=$1::uuid AND o.kind::text='SALE'
                     AND NOT EXISTS (SELECT 1 FROM "OrderAttribution" oa
                       WHERE oa.tenant_id=$1::uuid AND oa."orderId"=o.id)
                     AND ($2::text IS NULL OR o."createdAt" >=
                       ($2::timestamptz AT TIME ZONE 'UTC'))
                     AND ($3::text IS NULL OR o."createdAt" <=
                       ($3::timestamptz AT TIME ZONE 'UTC'))
                   ORDER BY o."createdAt" ASC LIMIT 500"#,
            )
            .bind(t)
            .bind(from.as_deref())
            .bind(to.as_deref())
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let scanned = rows.len() as i64;
            let mut attributed = 0i64;
            for (id, source_type, source_entity, tracking_session_id, attribution) in rows {
                let order = OrderRow {
                    id,
                    source_type,
                    source_entity,
                    tracking_session_id,
                    attribution,
                };
                if resolve_one(conn, t, &order).await? {
                    attributed += 1;
                }
            }
            Ok::<_, ApiError>(json!({"scanned": scanned, "attributed": attributed}))
        })
    })
    .await?;
    Ok(Json(out))
}

/// Honest named 501: allocation engine (Decimal cost
/// allocation) is a separate leg, not this engine.
pub async fn allocations_rebuild_not_yet() -> HandlerResult {
    Err(ApiError::not_implemented(
        "not yet ported (wave 20: marketing allocation engine leg)",
    ))
}
/// Honest named 501: daily product snapshot rebuild is a
/// separate leg, not this engine.
pub async fn snapshot_rebuild_not_yet() -> HandlerResult {
    Err(ApiError::not_implemented(
        "not yet ported (wave 20: marketing product snapshot rebuild leg)",
    ))
}
