//! Meta Graph sync legs (wave 26): campaigns/adsets/ads listing +
//! daily insights, Node `meta-graph.service.ts` +
//! `meta-provider.adapter.ts` on main. Graph v21.0 (sync service
//! pin, distinct from OAuth v23), 20s timeout
//! (REQUEST_TIMEOUT_MS), token in Authorization header (never
//! URL/log; paging.next access_token param stripped). Entity
//! lists are single-page limit=250 exactly as Node (no paging);
//! insights follow paging.next. Money stays exact decimal text
//! (Node Number() — budgets are raw minor units, NOT /100).

use std::time::Duration;

use serde_json::Value;

use super::provider::urlenc;

const GRAPH: &str = "https://graph.facebook.com/v21.0";

/// Node ProviderErrorCategory (sync-relevant subset).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncErrorCategory {
    /// Code 190/4: token expired/invalid type.
    AuthenticationFailed,
    /// Code 32/613.
    RateLimited,
    /// Timeout (AbortError).
    TemporaryFailure,
    /// Code 100.
    InvalidRequest,
    /// Anything else.
    Unknown,
}
/// Translated provider failure (Node ProviderError).
#[derive(Debug)]
pub struct SyncError {
    /// Caller-facing message (no secrets).
    pub message: String,
    /// Category driving sync retry/skip discipline.
    pub category: SyncErrorCategory,
}
impl std::fmt::Display for SyncError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for SyncError {}
fn err(message: impl Into<String>, category: SyncErrorCategory) -> SyncError {
    SyncError {
        message: message.into().chars().take(500).collect(),
        category,
    }
}
/// Node MetaApiError shaping + adapter translateError, one step.
pub fn translate_meta_error(status: u16, body: &Value) -> SyncError {
    use SyncErrorCategory::*;
    let code = body.pointer("/error/code").and_then(Value::as_i64);
    let raw = body
        .pointer("/error/message")
        .and_then(Value::as_str)
        .map(str::to_string);
    match code {
        Some(190) => err(
            "Access token has expired. Reconnect the ad account.",
            AuthenticationFailed,
        ),
        Some(4) => err(
            "Token type is invalid for this operation.",
            AuthenticationFailed,
        ),
        Some(100) => err(
            format!(
                "Invalid request parameters: Facebook returned invalid parameters: {}",
                raw.as_deref().unwrap_or("unknown")
            ),
            InvalidRequest,
        ),
        Some(32) | Some(613) => err("Rate limited by provider. Retry later.", RateLimited),
        Some(803) | Some(200) => err(
            format!("Resource not found: {}", raw.as_deref().unwrap_or_default()),
            Unknown,
        ),
        _ => err(
            raw.unwrap_or_else(|| format!("Facebook API error (HTTP {status})")),
            Unknown,
        ),
    }
}

/// Provider campaign (Node ProviderCampaign).
#[derive(Debug, Clone, PartialEq)]
pub struct SyncCampaign {
    /// Provider id.
    pub provider_id: String,
    /// Name (Unknown campaign default).
    pub name: String,
    /// Objective.
    pub objective: Option<String>,
    /// Buying type.
    pub buying_type: Option<String>,
    /// Status (UNKNOWN default).
    pub status: String,
    /// Effective status.
    pub effective_status: Option<String>,
    /// Daily budget decimal text (raw minor units).
    pub daily_budget: Option<String>,
    /// Lifetime budget decimal text.
    pub lifetime_budget: Option<String>,
    /// Created time (provider text).
    pub created_time: Option<String>,
    /// Updated time (provider text).
    pub updated_time: Option<String>,
}
/// Provider ad set (Node ProviderAdSet).
#[derive(Debug, Clone, PartialEq)]
pub struct SyncAdSet {
    /// Provider id.
    pub provider_id: String,
    /// Parent provider campaign id.
    pub provider_campaign_id: String,
    /// Name.
    pub name: String,
    /// Status.
    pub status: String,
    /// Optimization goal.
    pub optimization_goal: Option<String>,
    /// Billing event.
    pub billing_event: Option<String>,
    /// Bid strategy.
    pub bid_strategy: Option<String>,
    /// Daily budget decimal text.
    pub budget: Option<String>,
    /// Start time text.
    pub start_time: Option<String>,
    /// End time text.
    pub end_time: Option<String>,
}
/// Provider ad (Node ProviderAd).
#[derive(Debug, Clone, PartialEq)]
pub struct SyncAd {
    /// Provider id.
    pub provider_id: String,
    /// Parent provider ad set id.
    pub provider_ad_set_id: String,
    /// Name.
    pub name: String,
    /// Status.
    pub status: String,
    /// Creative id.
    pub creative_id: Option<String>,
    /// Creative name.
    pub creative_name: Option<String>,
    /// Landing URL from creative spec.
    pub landing_url: Option<String>,
}
/// One daily insight row (Node InsightRow/LevelInsightRow).
#[derive(Debug, Clone, PartialEq)]
pub struct SyncInsight {
    /// Provider entity id (campaign/adset/ad by level).
    pub entity_id: String,
    /// Date YYYY-MM-DD (date_start).
    pub date: String,
    /// Impressions.
    pub impressions: i64,
    /// Reach.
    pub reach: i64,
    /// Clicks.
    pub clicks: i64,
    /// Spend decimal text (exact).
    pub spend: String,
    /// Purchases (action_type=purchase sum).
    pub purchases: i64,
    /// CPC decimal text; None when zero (Node `|| null`).
    pub cpc: Option<String>,
    /// CPM; None when zero.
    pub cpm: Option<String>,
    /// CTR; None when zero.
    pub ctr: Option<String>,
    /// Purchase value; None when zero.
    pub purchase_value: Option<String>,
    /// ROAS; None when zero.
    pub roas: Option<String>,
    /// Frequency; None when zero.
    pub frequency: Option<String>,
}

fn s(v: Option<&Value>) -> Option<String> {
    match v {
        Some(Value::String(x)) if !x.is_empty() => Some(x.clone()),
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    }
}
/// Exact decimal text from string/number; Node truthiness: "0"
/// budget string is truthy, numeric 0 is not — mirror that.
fn dec_text(v: Option<&Value>) -> Option<String> {
    match v {
        Some(Value::String(x)) if !x.trim().is_empty() => {
            x.trim().parse::<f64>().ok().map(|_| x.trim().to_string())
        }
        Some(Value::Number(n)) if n.as_f64().is_some_and(|f| f != 0.0) => Some(n.to_string()),
        _ => None,
    }
}
/// Insight metric: Node Number(v ?? 0) then `|| null` (0 -> None).
fn dec_nonzero(v: Option<&Value>) -> Option<String> {
    dec_text(v).filter(|x| x.parse::<f64>().is_ok_and(|f| f != 0.0))
}
fn int_of(v: Option<&Value>) -> i64 {
    match v {
        Some(Value::Number(n)) => n
            .as_i64()
            .unwrap_or_else(|| n.as_f64().unwrap_or(0.0) as i64),
        Some(Value::String(x)) => x
            .trim()
            .split('.')
            .next()
            .and_then(|p| p.parse::<i64>().ok())
            .unwrap_or(0),
        _ => 0,
    }
}
/// Exact decimal-text addition (scaled i128; inputs are provider
/// decimal strings with <= 6dp in practice, scale adapts).
fn dec_add(a: &str, b: &str) -> String {
    let scale = [a, b]
        .iter()
        .map(|x| x.split('.').nth(1).map_or(0, str::len))
        .max()
        .unwrap_or(0);
    let scaled = |x: &str| -> i128 {
        let (neg, x) = x.strip_prefix('-').map_or((false, x), |r| (true, r));
        let (int, frac) = x.split_once('.').unwrap_or((x, ""));
        let mut digits = int.to_string();
        digits.push_str(frac);
        for _ in frac.len()..scale {
            digits.push('0');
        }
        let n: i128 = digits.parse().unwrap_or(0);
        if neg { -n } else { n }
    };
    let total = scaled(a) + scaled(b);
    if scale == 0 {
        return total.to_string();
    }
    let sign = if total < 0 { "-" } else { "" };
    let digits = format!("{:0>width$}", total.unsigned_abs(), width = scale + 1);
    let (int, frac) = digits.split_at(digits.len() - scale);
    format!("{sign}{int}.{frac}")
}
fn data_rows(body: &Value) -> Vec<Value> {
    body.get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}
/// Node listCampaigns mapping.
pub fn parse_campaigns(body: &Value) -> Vec<SyncCampaign> {
    data_rows(body)
        .iter()
        .filter_map(|c| {
            Some(SyncCampaign {
                provider_id: s(c.get("id"))?,
                name: s(c.get("name")).unwrap_or_else(|| "Unknown campaign".into()),
                objective: s(c.get("objective")),
                buying_type: s(c.get("buying_type")),
                status: s(c.get("status")).unwrap_or_else(|| "UNKNOWN".into()),
                effective_status: s(c.get("effective_status")),
                daily_budget: dec_text(c.get("daily_budget")),
                lifetime_budget: dec_text(c.get("lifetime_budget")),
                created_time: s(c.get("created_time")),
                updated_time: s(c.get("updated_time")),
            })
        })
        .collect()
}
/// Node listAdSets mapping.
pub fn parse_ad_sets(body: &Value) -> Vec<SyncAdSet> {
    data_rows(body)
        .iter()
        .filter_map(|x| {
            Some(SyncAdSet {
                provider_id: s(x.get("id"))?,
                provider_campaign_id: s(x.get("campaign_id")).unwrap_or_default(),
                name: s(x.get("name")).unwrap_or_else(|| "Unknown ad set".into()),
                status: s(x.get("status")).unwrap_or_else(|| "UNKNOWN".into()),
                optimization_goal: s(x.get("optimization_goal")),
                billing_event: s(x.get("billing_event")),
                bid_strategy: s(x.get("bid_strategy")),
                budget: dec_text(x.get("daily_budget")),
                start_time: s(x.get("start_time")),
                end_time: s(x.get("end_time")),
            })
        })
        .collect()
}
/// Node listAds mapping (landing URL link_data then video CTA).
pub fn parse_ads(body: &Value) -> Vec<SyncAd> {
    data_rows(body)
        .iter()
        .filter_map(|a| {
            let creative = a.get("creative");
            let spec = creative.and_then(|c| c.get("object_story_spec"));
            let landing = spec
                .and_then(|x| x.pointer("/link_data/link"))
                .and_then(Value::as_str)
                .or_else(|| {
                    spec.and_then(|x| x.pointer("/video_data/call_to_action/value/link"))
                        .and_then(Value::as_str)
                })
                .map(str::to_string);
            Some(SyncAd {
                provider_id: s(a.get("id"))?,
                provider_ad_set_id: s(a.get("adset_id")).unwrap_or_default(),
                name: s(a.get("name")).unwrap_or_else(|| "Unknown ad".into()),
                status: s(a.get("status")).unwrap_or_else(|| "UNKNOWN".into()),
                creative_id: creative.and_then(|c| s(c.get("id"))),
                creative_name: creative.and_then(|c| s(c.get("name"))),
                landing_url: landing,
            })
        })
        .collect()
}
fn action_sum(v: Option<&Value>) -> (i64, Option<String>) {
    let mut count: i64 = 0;
    let mut value: Option<String> = None;
    for a in v.and_then(Value::as_array).into_iter().flatten() {
        if a.get("action_type").and_then(Value::as_str) == Some("purchase") {
            count += int_of(a.get("value"));
            // Exact decimal addition via scaled integers is the
            // caller's Decimal job; single purchase entry is the
            // Meta shape — keep last text, sum counts only.
            if let Some(v) = dec_nonzero(a.get("value")) {
                value = Some(match value {
                    None => v,
                    Some(prev) => dec_add(&prev, &v),
                });
            }
        }
    }
    (count, value)
}
/// Node toInsightRow mapping.
pub fn parse_insights(body: &Value) -> Vec<SyncInsight> {
    data_rows(body)
        .iter()
        .filter_map(|d| {
            let entity_id = s(d.get("campaign_id"))
                .or_else(|| s(d.get("adset_id")))
                .or_else(|| s(d.get("ad_id")))?;
            let (purchases, _) = action_sum(d.get("actions"));
            let (_, purchase_value) = action_sum(d.get("action_values"));
            Some(SyncInsight {
                entity_id,
                date: s(d.get("date_start")).unwrap_or_default(),
                impressions: int_of(d.get("impressions")),
                reach: int_of(d.get("reach")),
                clicks: int_of(d.get("clicks")),
                spend: dec_text(d.get("spend")).unwrap_or_else(|| "0".into()),
                purchases,
                cpc: dec_nonzero(d.get("cpc")),
                cpm: dec_nonzero(d.get("cpm")),
                ctr: dec_nonzero(d.get("ctr")),
                purchase_value,
                roas: dec_nonzero(d.get("purchase_roas")),
                frequency: dec_nonzero(d.get("frequency")),
            })
        })
        .collect()
}
/// Strip access_token from a Meta paging.next URL (header auth).
pub fn strip_token_param(url: &str) -> String {
    let Some((base, query)) = url.split_once('?') else {
        return url.to_string();
    };
    let kept: Vec<&str> = query
        .split('&')
        .filter(|p| !p.starts_with("access_token="))
        .collect();
    if kept.is_empty() {
        base.to_string()
    } else {
        format!("{base}?{}", kept.join("&"))
    }
}

/// Meta Graph sync HTTP client (20s, Node REQUEST_TIMEOUT_MS).
#[derive(Clone)]
pub struct MetaSyncHttp {
    client: reqwest::Client,
}
impl Default for MetaSyncHttp {
    fn default() -> Self {
        Self::new()
    }
}
impl MetaSyncHttp {
    /// Build client.
    pub fn new() -> Self {
        Self {
            client: reqwest::Client::builder()
                .timeout(Duration::from_secs(20))
                .build()
                .unwrap_or_default(),
        }
    }
    async fn get(&self, url: String, token: &str) -> Result<Value, SyncError> {
        let res = self
            .client
            .get(&url)
            .header("Authorization", format!("Bearer {token}"))
            .header("accept", "application/json")
            .send()
            .await
            .map_err(|e| {
                if e.is_timeout() {
                    err(
                        "Provider request timed out.",
                        SyncErrorCategory::TemporaryFailure,
                    )
                } else {
                    err(
                        "Could not reach the provider. Please try again.",
                        SyncErrorCategory::Unknown,
                    )
                }
            })?;
        let status = res.status().as_u16();
        let body: Value = res.json().await.unwrap_or(Value::Null);
        if !(200..300).contains(&status) || body.get("error").is_some() {
            return Err(translate_meta_error(status, &body));
        }
        Ok(body)
    }
    /// Node listCampaigns (single page, limit 250).
    pub async fn list_campaigns(
        &self,
        token: &str,
        account: &str,
    ) -> Result<Vec<SyncCampaign>, SyncError> {
        let fields = "id,name,status,effective_status,objective,buying_type,\
                      daily_budget,lifetime_budget,created_time,updated_time,start_time,stop_time";
        let body = self
            .get(
                format!(
                    "{GRAPH}/{}/campaigns?fields={}&limit=250",
                    urlenc(account),
                    urlenc(fields)
                ),
                token,
            )
            .await?;
        Ok(parse_campaigns(&body))
    }
    /// Node listAdSets (single page, limit 250).
    pub async fn list_ad_sets(
        &self,
        token: &str,
        account: &str,
    ) -> Result<Vec<SyncAdSet>, SyncError> {
        let fields = "id,campaign_id,name,status,optimization_goal,billing_event,\
                      bid_strategy,daily_budget,start_time,end_time";
        let body = self
            .get(
                format!(
                    "{GRAPH}/{}/adsets?fields={}&limit=250",
                    urlenc(account),
                    urlenc(fields)
                ),
                token,
            )
            .await?;
        Ok(parse_ad_sets(&body))
    }
    /// Node listAds (single page, limit 250).
    pub async fn list_ads(&self, token: &str, account: &str) -> Result<Vec<SyncAd>, SyncError> {
        let fields = "id,adset_id,campaign_id,name,status,effective_status,created_time,creative{id,name,object_story_spec}";
        let body = self
            .get(
                format!(
                    "{GRAPH}/{}/ads?fields={}&limit=250",
                    urlenc(account),
                    urlenc(fields)
                ),
                token,
            )
            .await?;
        Ok(parse_ads(&body))
    }
    /// Node fetchInsights(level): daily rows, paging followed.
    pub async fn fetch_insights(
        &self,
        token: &str,
        account: &str,
        level: &str,
        since: &str,
        until: &str,
    ) -> Result<Vec<SyncInsight>, SyncError> {
        let id_field = match level {
            "adset" => "adset_id",
            "ad" => "ad_id",
            _ => "campaign_id",
        };
        let fields = format!(
            "{id_field},impressions,reach,clicks,ctr,cpc,cpm,spend,frequency,actions,action_values,purchase_roas"
        );
        let mut url = Some(format!(
            "{GRAPH}/{}/insights?level={}&fields={}&time_increment=1&since={}&until={}&limit=250",
            urlenc(account),
            urlenc(level),
            urlenc(&fields),
            urlenc(since),
            urlenc(until)
        ));
        let mut out = Vec::new();
        while let Some(u) = url {
            let body = self.get(u, token).await?;
            out.extend(parse_insights(&body));
            url = body
                .pointer("/paging/next")
                .and_then(Value::as_str)
                .filter(|x| !x.is_empty())
                .map(strip_token_param);
        }
        Ok(out)
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn entity_parsers() {
        let c = parse_campaigns(&json!({"data": [
            {"id": "1", "name": "C", "status": "ACTIVE", "daily_budget": "50000",
             "objective": "OUTCOME_SALES"},
            {"id": "2"}]}));
        assert_eq!(c[0].daily_budget.as_deref(), Some("50000"));
        assert_eq!(c[1].name, "Unknown campaign");
        assert_eq!(c[1].status, "UNKNOWN");
        let a = parse_ads(&json!({"data": [{"id": "9", "adset_id": "8", "name": "A",
            "status": "PAUSED", "creative": {"id": "7", "name": "cr",
            "object_story_spec": {"video_data": {"call_to_action":
                {"value": {"link": "https://x.example/p"}}}}}}]}));
        assert_eq!(a[0].landing_url.as_deref(), Some("https://x.example/p"));
        assert_eq!(a[0].creative_id.as_deref(), Some("7"));
    }
    #[test]
    fn insight_parser() {
        let rows = parse_insights(&json!({"data": [{
            "campaign_id": "1", "date_start": "2026-12-20",
            "impressions": "100", "reach": "80", "clicks": "5",
            "spend": "12.340", "cpc": "0", "ctr": "5.0",
            "actions": [{"action_type": "purchase", "value": "3"},
                        {"action_type": "link_click", "value": "5"}],
            "action_values": [{"action_type": "purchase", "value": "900.50"}],
            "purchase_roas": [{"action_type": "omni_purchase", "value": "2.5"}]
        }]}));
        assert_eq!(rows[0].spend, "12.340");
        assert_eq!(rows[0].purchases, 3);
        assert_eq!(rows[0].purchase_value.as_deref(), Some("900.50"));
        assert_eq!(rows[0].cpc, None); // Node Number("0")=0, || null
        assert_eq!(rows[0].roas, None); // array shape -> NaN -> null
    }
    #[test]
    fn error_categories() {
        let e = translate_meta_error(400, &json!({"error": {"code": 190, "message": "x"}}));
        assert_eq!(e.category, SyncErrorCategory::AuthenticationFailed);
        let e = translate_meta_error(400, &json!({"error": {"code": 613, "message": "x"}}));
        assert_eq!(e.category, SyncErrorCategory::RateLimited);
        let e = translate_meta_error(500, &json!({}));
        assert!(e.message.contains("HTTP 500"));
        assert_eq!(
            strip_token_param("https://g.example/x?a=1&access_token=sekret&b=2"),
            "https://g.example/x?a=1&b=2"
        );
    }
}
