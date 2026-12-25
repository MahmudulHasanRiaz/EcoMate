//! POST /api/marketing/analysis/sync (wave 26 lane B): Node
//! MarketingSyncService.syncAll + Meta adapter/graph legs.
//! Sequential per active AdAccount; a failure marks
//! MarketingSyncStatus/AdAccount error and propagates (Node
//! throw). Google/TikTok adapters absent in this copy =
//! per-account skipped result with honest reason (never synced
//! through Meta). Per-provider micro entitlement is gated on
//! the platform registry snapshot (same effective features the
//! tenant guard enforces; 60s cache, stale-on-outage, never
//! fetched = retryable error, never a silent sync).
//! Tokens only via cipher seam, Authorization header, never
//! logged/returned. Money exact Decimal.

use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use ecomate_db::with_tenant;
use ecomate_integrations::outbound::marketing::{self as mkt, MarketingHttp, OAuthApps};
use ecomate_integrations::outbound::marketing_sync::{
    MetaSyncHttp, SyncAd, SyncAdSet, SyncCampaign, SyncError, SyncErrorCategory, SyncInsight,
};
use rust_decimal::Decimal;
use serde_json::{Value, json};
use uuid::Uuid;

use super::ApiError;
use super::consume::{consume_insight_spend, run_campaign_spend_allocations_hook};
use super::entities::{apply_ad_sets, apply_ads, apply_campaigns, apply_insights};
use super::repo;
use super::status::{finish_ok, mark, mark_error};
use super::{MarketingState, ro, rw};

/// Node DEFAULT_INSIGHT_LOOKBACK_DAYS (marketing.constants.ts).
const LOOKBACK_DAYS: i64 = 14;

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

/// Catalogue micro per attribution provider (api marketing
/// provider_feature parity). Providers with no catalogue key
/// (e.g. LinkedIn) are not micro-gated, matching the api leg.
fn provider_feature(provider: &str) -> Option<&'static str> {
    match provider {
        "facebook" | "meta" => Some("attribution_meta"),
        "google" | "google_ads" => Some("attribution_google"),
        "tiktok" => Some("attribution_tiktok"),
        _ => None,
    }
}

/// Pure decision over a registry payload. Attribution micros
/// depend on `marketing_attribution` (catalogue DEPENDENCY_MAP);
/// `*` satisfies both. Tenant/plan absent = not entitled.
fn registry_provider_entitled(registry: &Value, tenant_id: &str, provider: &str) -> bool {
    let Some(feature) = provider_feature(provider) else {
        return true;
    };
    let Some(tenant) = registry["tenants"]
        .as_array()
        .and_then(|rows| rows.iter().find(|t| t["id"].as_str() == Some(tenant_id)))
    else {
        return false;
    };
    if tenant["isSystem"].as_bool() == Some(true) {
        return true;
    }
    let held: HashSet<&str> = tenant["plan"]["features"]
        .as_array()
        .map(|rows| rows.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    held.contains("*") || (held.contains(feature) && held.contains("marketing_attribution"))
}

static REGISTRY_CACHE: Mutex<Option<(Value, Instant)>> = Mutex::new(None);

/// Registry snapshot, 60s cache, stale-on-outage; never fetched
/// = None (caller fails retryable, never syncs ungated).
async fn fetch_registry() -> Option<Value> {
    if let Ok(cache) = REGISTRY_CACHE.lock()
        && let Some((value, at)) = &*cache
        && at.elapsed() < Duration::from_secs(60)
    {
        return Some(value.clone());
    }
    let base = std::env::var("PLATFORM_API_URL").unwrap_or_default();
    let secret = std::env::var("INTERNAL_SERVICE_SECRET").unwrap_or_default();
    let base = base.trim_end_matches('/').to_string();
    let fetched = async {
        if base.is_empty() || secret.is_empty() {
            return None;
        }
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .ok()?;
        let res = client
            .get(format!("{base}/internal/tenants/registry"))
            .header("x-platform-service-token", &secret)
            .send()
            .await
            .ok()?;
        if !res.status().is_success() {
            return None;
        }
        res.json::<Value>().await.ok()
    }
    .await;
    match fetched {
        Some(value) => {
            if let Ok(mut cache) = REGISTRY_CACHE.lock() {
                *cache = Some((value.clone(), Instant::now()));
            }
            Some(value)
        }
        None => REGISTRY_CACHE
            .lock()
            .ok()
            .and_then(|cache| cache.as_ref().map(|(value, _)| value.clone())),
    }
}

/// Node syncAll for one tenant (worker marketing body).
/// `only_account` restricts to one AdAccount id (sync-account).
pub async fn sync_all_tenant(
    s: &MarketingState,
    t: Uuid,
    force: bool,
    only_account: Option<Uuid>,
) -> Result<Value, ApiError> {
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
                   AND ($2::uuid IS NULL OR a.id=$2) \
                 ORDER BY a.\"createdAt\" ASC, a.id ASC",
            )
            .bind(t)
            .bind(only_account)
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
    // Entitlement snapshot once per tenant sync; unavailable
    // registry = retryable (501 shim), never an ungated sync.
    let registry = if accounts.is_empty() {
        Value::Null
    } else {
        fetch_registry().await.ok_or_else(|| {
            ApiError::not_implemented(
                "marketing sync entitlement registry unavailable                  (PLATFORM_API_URL / INTERNAL_SERVICE_SECRET or platform unreachable)",
            )
        })?
    };
    let mut results = Vec::new();
    for acct in &accounts {
        if !registry_provider_entitled(&registry, &t.to_string(), &acct.slug) {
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
        let out = sync_account(s, t, acct, force).await;
        running()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&key);
        results.push(out?);
    }
    Ok(Value::Array(results))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn registry_provider_gate() {
        let registry = json!({"tenants": [
            {"id": "t1", "plan": {"features": ["marketing_attribution", "attribution_meta"]}},
            {"id": "t2", "plan": {"features": ["attribution_meta"]}},
            {"id": "t3", "plan": {"features": ["*"]}},
            {"id": "t4", "plan": null},
        ]});
        assert!(registry_provider_entitled(&registry, "t1", "facebook"));
        assert!(!registry_provider_entitled(&registry, "t1", "tiktok"));
        // Dependency orphan: attribution_meta without the parent.
        assert!(!registry_provider_entitled(&registry, "t2", "facebook"));
        assert!(registry_provider_entitled(&registry, "t3", "google_ads"));
        assert!(!registry_provider_entitled(&registry, "t4", "facebook"));
        assert!(!registry_provider_entitled(
            &registry, "missing", "facebook"
        ));
        // No catalogue key = not micro-gated (api parity).
        assert!(registry_provider_entitled(&registry, "missing", "linkedin"));
    }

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
