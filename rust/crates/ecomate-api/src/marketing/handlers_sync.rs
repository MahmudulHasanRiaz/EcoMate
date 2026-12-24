//! POST /api/marketing/analysis/sync (wave 26 lane B): Node
//! MarketingSyncService.syncAll + Meta adapter/graph legs.
//! Sequential per active AdAccount; a failure marks
//! MarketingSyncStatus/AdAccount error and propagates (Node
//! throw). Google/TikTok adapters absent in this copy =
//! per-account skipped result with honest reason (never synced
//! through Meta). Per-provider micro entitlement has no seam in
//! this copy (guard lane) — not faked as granted/denied here.
//! Tokens only via cipher seam, Authorization header, never
//! logged/returned. Money exact Decimal.

use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

use axum::Json;
use axum::extract::{Extension, Query, State};
use ecomate_db::with_tenant;
use ecomate_integrations::outbound::marketing::{self as mkt, MarketingHttp, OAuthApps};
use ecomate_integrations::outbound::marketing_sync::{
    MetaSyncHttp, SyncAd, SyncAdSet, SyncCampaign, SyncError, SyncErrorCategory, SyncInsight,
};
use rust_decimal::Decimal;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{ApiError, HandlerResult};
use super::handlers::{MarketingState, provider_entitled, ro, rw, tenant};
use super::handlers_sync_consume::{consume_insight_spend, run_campaign_spend_allocations_hook};
use super::handlers_sync_entities::{apply_ad_sets, apply_ads, apply_campaigns, apply_insights};
use super::handlers_sync_status::{finish_ok, mark, mark_error};
use super::repo;
use crate::tenant_middleware::TenantContext;

type Ctx = Option<Extension<TenantContext>>;
/// Node DEFAULT_INSIGHT_LOOKBACK_DAYS (marketing.constants.ts).
const LOOKBACK_DAYS: i64 = 14;

#[derive(Debug, Default, Deserialize)]
pub struct SyncQuery {
    /// Node @Query('force'); only exact "true" forces.
    pub force: Option<String>,
}

#[derive(Clone)]
pub(super) struct Account {
    pub(super) id: Uuid,
    pub(super) provider_account_id: String,
    pub(super) last_sync_date: Option<String>,
    pub(super) connection_id: Option<Uuid>,
    pub(super) conn_status: String,
    pub(super) slug: String,
    pub(super) blob: Option<String>,
}

fn running() -> &'static Mutex<HashSet<(Uuid, Uuid)>> {
    static RUNNING: OnceLock<Mutex<HashSet<(Uuid, Uuid)>>> = OnceLock::new();
    RUNNING.get_or_init(|| Mutex::new(HashSet::new()))
}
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
/// Insight window (Node): force/no lastSync = today-14d, else
/// lastSync-2d; since clamped to until. Dates YYYY-MM-DD (UTC).
fn insight_window(force: bool, last_sync: Option<&str>, today: &str) -> (String, String) {
    let parse = |x: &str| -> Option<time::Date> {
        let f = time::format_description::parse_borrowed::<2>("[year]-[month]-[day]").ok()?;
        time::Date::parse(x, &f).ok()
    };
    let fmt = |d: time::Date| format!("{:04}-{:02}-{:02}", d.year(), u8::from(d.month()), d.day());
    let until = parse(today).unwrap_or(time::OffsetDateTime::now_utc().date());
    let since = match (force, last_sync.and_then(parse)) {
        (false, Some(last)) => last - time::Duration::days(2),
        _ => until - time::Duration::days(LOOKBACK_DAYS),
    };
    (fmt(since.min(until)), fmt(until))
}
fn today_utc() -> String {
    let d = time::OffsetDateTime::now_utc().date();
    format!("{:04}-{:02}-{:02}", d.year(), u8::from(d.month()), d.day())
}

enum CallOut {
    Campaigns(Vec<SyncCampaign>),
    AdSets(Vec<SyncAdSet>),
    Ads(Vec<SyncAd>),
    Insights(Vec<SyncInsight>),
}
#[derive(Clone, Copy)]
enum Call {
    Campaigns,
    AdSets,
    Ads,
    Insights(&'static str),
}

/// One account's Meta leg with token-refresh-on-auth (Node
/// withTokenRefresh per provider call).
struct MetaLeg<'a> {
    s: &'a MarketingState,
    t: Uuid,
    acct: &'a Account,
    http: MetaSyncHttp,
    token: String,
}
impl MetaLeg<'_> {
    async fn raw(&self, call: Call, since: &str, until: &str) -> Result<CallOut, SyncError> {
        let a = &self.acct.provider_account_id;
        Ok(match call {
            Call::Campaigns => CallOut::Campaigns(self.http.list_campaigns(&self.token, a).await?),
            Call::AdSets => CallOut::AdSets(self.http.list_ad_sets(&self.token, a).await?),
            Call::Ads => CallOut::Ads(self.http.list_ads(&self.token, a).await?),
            Call::Insights(level) => CallOut::Insights(
                self.http
                    .fetch_insights(&self.token, a, level, since, until)
                    .await?,
            ),
        })
    }
    async fn call(&mut self, call: Call, since: &str, until: &str) -> Result<CallOut, ApiError> {
        match self.raw(call, since, until).await {
            Ok(out) => Ok(out),
            Err(e) if e.category == SyncErrorCategory::AuthenticationFailed => {
                // Node: refresh; falsy refresh rethrows original.
                match self.refresh().await {
                    Some(new_token) => {
                        self.token = new_token;
                        self.raw(call, since, until)
                            .await
                            .map_err(|e2| ApiError::bad(e2.message))
                    }
                    None => Err(ApiError::bad(e.message)),
                }
            }
            Err(e) => Err(ApiError::bad(e.message)),
        }
    }
    /// Node refreshLongLivedToken: console apps, else legacy
    /// SystemSetting app id/secret; persist + audit on success.
    async fn refresh(&self) -> Option<String> {
        let cipher = self.s.cipher.as_ref()?;
        let connection_id = self.acct.connection_id?;
        let http = MarketingHttp::new();
        let apps = http
            .fetch_apps(
                &std::env::var("PLATFORM_API_URL").unwrap_or_default(),
                &std::env::var("INTERNAL_SERVICE_SECRET").unwrap_or_default(),
            )
            .await
            .0;
        let apps = if mkt::provider_configured(&apps, "facebook") {
            apps
        } else {
            let t = self.t;
            let rows: Vec<(String, Value)> = with_tenant(&self.s.db, t, ro(), |conn| {
                Box::pin(async move {
                    let rows: Vec<(String, Value)> = sqlx::query_as(
                        "SELECT key, value FROM \"SystemSetting\" WHERE tenant_id=$1::uuid \
                         AND key IN ('marketing_app_id', 'marketing_app_secret')",
                    )
                    .bind(t)
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    Ok::<_, ApiError>(rows)
                })
            })
            .await
            .ok()?;
            let get = |k: &str| {
                rows.iter()
                    .find(|r| r.0 == k)
                    .and_then(|r| r.1.as_str())
                    .filter(|v| !v.is_empty())
                    .map(str::to_string)
            };
            OAuthApps {
                fb_enabled: true,
                fb_app_id: Some(get("marketing_app_id")?),
                fb_app_secret: Some(get("marketing_app_secret")?),
                ..OAuthApps::default()
            }
        };
        let result = http
            .refresh_token("facebook", &apps, &self.token, None)
            .await
            .ok()?
            .filter(|r| !r.access_token.is_empty())?;
        let access_enc = cipher
            .encrypt(&Value::String(result.access_token.clone()))
            .ok()?;
        let expiry = result.expires_in.map(|secs| {
            let at = time::OffsetDateTime::now_utc() + time::Duration::seconds(secs);
            at.format(&time::format_description::well_known::Rfc3339)
                .unwrap_or_default()
        });
        let t = self.t;
        with_tenant(&self.s.db, t, rw(), |conn| {
            Box::pin(async move {
                sqlx::query(
                    "UPDATE \"MarketingConnection\" SET \"accessTokenEnc\"=$3, \
                     \"tokenExpiry\"=$4::timestamptz, status='connected', \
                     \"lastError\"=NULL, \"updatedAt\"=now() \
                     WHERE tenant_id=$1::uuid AND id=$2",
                )
                .bind(t)
                .bind(connection_id)
                .bind(&access_enc)
                .bind(expiry.as_deref())
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                repo::audit(
                    conn,
                    t,
                    "connection.token_refresh",
                    "connection",
                    connection_id,
                    json!({"provider": "facebook"}),
                )
                .await?;
                Ok::<_, ApiError>(())
            })
        })
        .await
        .ok()?;
        Some(result.access_token)
    }
}

async fn do_sync_meta(
    s: &MarketingState,
    t: Uuid,
    acct: &Account,
    force: bool,
) -> Result<Value, ApiError> {
    mark(s, t, acct, "campaigns", 10).await?;
    let blob = acct
        .blob
        .as_deref()
        .filter(|b| !b.is_empty())
        .ok_or_else(|| ApiError::bad("Marketing connection token not configured"))?;
    let mut leg = MetaLeg {
        s,
        t,
        acct,
        http: MetaSyncHttp::new(),
        token: decrypt_token(s, blob)?,
    };
    let CallOut::Campaigns(campaigns) = leg.call(Call::Campaigns, "", "").await? else {
        unreachable!()
    };
    let (campaign_map, mut imported, mut updated) = apply_campaigns(s, t, acct, &campaigns).await?;
    mark(s, t, acct, "adsets", 30).await?;
    let CallOut::AdSets(ad_sets) = leg.call(Call::AdSets, "", "").await? else {
        unreachable!()
    };
    let (ad_set_map, i, u) = apply_ad_sets(s, t, &campaign_map, &ad_sets).await?;
    imported += i;
    updated += u;
    mark(s, t, acct, "ads", 45).await?;
    let CallOut::Ads(ads) = leg.call(Call::Ads, "", "").await? else {
        unreachable!()
    };
    let (ad_map, i, u) = apply_ads(s, t, &ad_set_map, &ads).await?;
    imported += i;
    updated += u;
    mark(s, t, acct, "insights", 60).await?;
    let (since, until) = insight_window(force, acct.last_sync_date.as_deref(), &today_utc());
    // Campaign insights: rate-limit/temp/auth-after-refresh are
    // non-fatal (Node); other categories propagate.
    let insight_rows = match leg.raw(Call::Insights("campaign"), &since, &until).await {
        Ok(CallOut::Insights(rows)) => rows,
        Ok(_) => unreachable!(),
        Err(e)
            if matches!(
                e.category,
                SyncErrorCategory::RateLimited | SyncErrorCategory::TemporaryFailure
            ) =>
        {
            tracing::warn!(account = %acct.id, error = %e.message, "insights fetch non-fatal");
            Vec::new()
        }
        Err(e) if e.category == SyncErrorCategory::AuthenticationFailed => {
            match leg.refresh().await {
                Some(new_token) => {
                    leg.token = new_token;
                    match leg.raw(Call::Insights("campaign"), &since, &until).await {
                        Ok(CallOut::Insights(rows)) => rows,
                        Ok(_) => unreachable!(),
                        Err(e2) if e2.category == SyncErrorCategory::AuthenticationFailed => {
                            tracing::warn!(account = %acct.id, "insights skipped (auth)");
                            Vec::new()
                        }
                        Err(e2) => return Err(ApiError::bad(e2.message)),
                    }
                }
                None => {
                    tracing::warn!(account = %acct.id, "insights skipped (auth)");
                    Vec::new()
                }
            }
        }
        Err(e) => return Err(ApiError::bad(e.message)),
    };
    let spend_entries = apply_insights(
        s,
        t,
        "MarketingCampaignInsight",
        "campaignId",
        &campaign_map,
        &insight_rows,
    )
    .await?;
    let total_spend: Decimal = insight_rows
        .iter()
        .filter(|r| campaign_map.contains_key(&r.entity_id))
        .map(|r| r.spend.parse::<Decimal>().unwrap_or(Decimal::ZERO))
        .sum();
    consume_insight_spend(s, t, &spend_entries).await;
    // Level insights best-effort, never re-consumed (Node).
    for (level, table, fk, map) in [
        ("adset", "MarketingAdSetInsight", "adSetId", &ad_set_map),
        ("ad", "MarketingAdInsight", "adId", &ad_map),
    ] {
        match leg.call(Call::Insights(level), &since, &until).await {
            Ok(CallOut::Insights(rows)) => {
                if let Err(e) = apply_insights(s, t, table, fk, map, &rows).await {
                    tracing::warn!(account = %acct.id, level, "level insights skipped: {}",
                        e.0.message.as_str().unwrap_or_default());
                }
            }
            Ok(_) => unreachable!(),
            Err(e) => tracing::warn!(account = %acct.id, level, "level insights skipped: {}",
                e.0.message.as_str().unwrap_or_default()),
        }
    }
    run_campaign_spend_allocations_hook(s, t).await?;
    finish_ok(s, t, acct, imported, updated, total_spend).await
}

async fn sync_account(
    s: &MarketingState,
    t: Uuid,
    acct: &Account,
    force: bool,
) -> Result<Value, ApiError> {
    if acct.conn_status != "connected" {
        return Err(ApiError::bad("Connection is not connected"));
    }
    // Console-disabled provider pause (Node providerSyncPaused:
    // fetched && stored && !enabled). Unfetched = not paused.
    if mkt::is_oauth_provider(&acct.slug) {
        let (apps, fetched) = MarketingHttp::new()
            .fetch_apps(
                &std::env::var("PLATFORM_API_URL").unwrap_or_default(),
                &std::env::var("INTERNAL_SERVICE_SECRET").unwrap_or_default(),
            )
            .await;
        let enabled = match acct.slug.as_str() {
            "facebook" => apps.fb_enabled,
            "google_ads" => apps.gg_enabled,
            _ => apps.tt_enabled,
        };
        if fetched && apps.stored && !enabled {
            return Ok(json!({"adAccountId": acct.id.to_string(), "skipped": true,
                "reason": "provider disabled in console — sync paused"}));
        }
    }
    if acct.slug != "facebook" {
        return Ok(json!({"adAccountId": acct.id.to_string(), "skipped": true,
        "reason": format!(
            "provider sync adapter not implemented for {} yet (wave 26: Meta leg only) — sync skipped",
            acct.slug
        )}));
    }
    match do_sync_meta(s, t, acct, force).await {
        Ok(v) => Ok(v),
        Err(e) => {
            let message =
                e.0.message
                    .as_str()
                    .unwrap_or("Marketing sync failed")
                    .to_string();
            tracing::error!(account = %acct.id, error = %message, "marketing sync failed");
            mark_error(s, t, acct, &message).await;
            Err(e)
        }
    }
}

/// POST /api/marketing/analysis/sync?force=true — Node syncAll.
pub async fn analysis_sync(
    State(s): State<MarketingState>,
    ctx: Ctx,
    Query(q): Query<SyncQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let force = q.force.as_deref() == Some("true");
    let accounts: Vec<Account> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            type Row = (
                Uuid,
                String,
                Option<String>,
                Option<Uuid>,
                Option<String>,
                Option<String>,
                Option<String>,
            );
            let rows: Vec<Row> = sqlx::query_as(
                "SELECT a.id, a.\"providerAccountId\", \
                        to_char(a.\"lastSyncAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD'), \
                        a.\"connectionId\", c.status::text, p.slug::text, \
                        c.\"accessTokenEnc\" \
                 FROM \"AdAccount\" a \
                 LEFT JOIN \"MarketingConnection\" c \
                   ON c.id=a.\"connectionId\" AND c.tenant_id=$1::uuid \
                 LEFT JOIN \"MarketingPlatform\" p ON p.id=c.\"platformId\" \
                 WHERE a.tenant_id=$1::uuid AND a.\"isActive\"=true \
                 ORDER BY a.\"createdAt\" ASC, a.id ASC",
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(
                rows.into_iter()
                    .map(|r| Account {
                        id: r.0,
                        provider_account_id: r.1,
                        last_sync_date: r.2,
                        connection_id: r.3,
                        conn_status: r.4.unwrap_or_default(),
                        slug: r.5.unwrap_or_default(),
                        blob: r.6,
                    })
                    .collect(),
            )
        })
    })
    .await?;
    let mut results = Vec::new();
    for acct in &accounts {
        if !provider_entitled(&ctx, &acct.slug) {
            results.push(json!({"adAccountId": acct.id.to_string(),
                "skipped": true,
                "reason": "provider feature is not included in the current plan"}));
            continue;
        }
        let key = (t, acct.id);
        let already = {
            let mut set = running().lock().unwrap_or_else(|e| e.into_inner());
            !set.insert(key)
        };
        if already {
            results.push(json!({"adAccountId": acct.id.to_string(),
                "skipped": true, "reason": "already running"}));
            continue;
        }
        let out = sync_account(&s, t, acct, force).await;
        running()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&key);
        results.push(out?);
    }
    Ok(Json(Value::Array(results)))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn window_rules() {
        assert_eq!(
            insight_window(true, Some("2026-12-21"), "2026-12-22"),
            ("2026-12-08".into(), "2026-12-22".into())
        );
        assert_eq!(insight_window(false, None, "2026-12-22").0, "2026-12-08");
        assert_eq!(
            insight_window(false, Some("2026-12-21"), "2026-12-22").0,
            "2026-12-19"
        );
        // Future lastSync clamps to until (Node since>until).
        assert_eq!(
            insight_window(false, Some("2026-12-25"), "2026-12-22").0,
            "2026-12-22"
        );
    }
}
