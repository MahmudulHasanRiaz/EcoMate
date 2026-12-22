//! Attribution window + ROAS. Window inclusive at both ends;
//! ROAS as exact rational scaled by 10_000 (basis points of
//! revenue/spend), HALF_UP once — never f64.

use super::model::Attribution;

const DAY_MS: i64 = 86_400_000;

/// True when the order falls inside [click, click + window].
pub fn in_attribution_window(a: Attribution) -> bool {
    a.order_at_ms >= a.click_at_ms && a.order_at_ms <= a.click_at_ms + a.window_days.max(0) * DAY_MS
}

/// ROAS * 10_000, HALF_UP once. None when spend <= 0 (absent,
/// never a fabricated 0).
pub fn roas_bps(revenue_poisha: i128, spend_poisha: i128) -> Option<i128> {
    if spend_poisha <= 0 {
        return None;
    }
    let num = revenue_poisha * 10_000;
    let q = num / spend_poisha;
    let r = num % spend_poisha;
    Some(if 2 * r >= spend_poisha { q + 1 } else { q })
}

/// Node parsePage: defaults 1/20, invalid -> exact message.
pub fn parse_page(page: Option<&str>, per_page: Option<&str>) -> Result<(i64, i64), &'static str> {
    let p = match page {
        None => 1,
        Some(s) => s.parse::<i64>().map_err(|_| "Invalid page")?,
    };
    if p < 1 {
        return Err("Invalid page");
    }
    let pp = match per_page {
        None => 20,
        Some(s) => s.parse::<i64>().map_err(|_| "Invalid perPage")?,
    };
    if pp < 1 {
        return Err("Invalid perPage");
    }
    Ok((p, pp))
}

/// Node service clamp: perPage = min(100, max(1, floor||20)).
pub fn clamp_per_page(per_page: i64) -> i64 {
    per_page.clamp(1, 100)
}

/// Node totalPages = ceil(total/perPage); 0 rows -> 0.
pub fn total_pages(total: i64, per_page: i64) -> i64 {
    if per_page <= 0 {
        return 0;
    }
    (total + per_page - 1) / per_page
}

/// Campaign status filter kind (Node listCampaigns OR branches).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CampaignStatusFilter {
    /// status=ARCHIVED OR isArchived.
    Archived,
    /// status=DELETED OR deletedFromProvider.
    Deleted,
    /// Plain status equality.
    Exact,
    /// No filter.
    Any,
}

/// Classify status query value.
pub fn campaign_status_filter(status: Option<&str>) -> CampaignStatusFilter {
    match status {
        Some("ARCHIVED") => CampaignStatusFilter::Archived,
        Some("DELETED") => CampaignStatusFilter::Deleted,
        Some(_) => CampaignStatusFilter::Exact,
        None => CampaignStatusFilter::Any,
    }
}

/// Node MARKETING_PLATFORMS constants (slug, name).
pub const MARKETING_PLATFORMS: [(&str, &str); 4] = [
    ("facebook", "Meta Ads (Facebook)"),
    ("google_ads", "Google Ads"),
    ("tiktok", "TikTok Ads"),
    ("linkedin", "LinkedIn Ads"),
];

/// Entity level -> (table, assignment FK, insight table, insight FK, not-found msg).
pub fn entity_level(
    level: &str,
) -> Option<(
    &'static str,
    &'static str,
    &'static str,
    &'static str,
    &'static str,
)> {
    match level {
        "campaign" => Some((
            "MarketingCampaign",
            "campaignId",
            "MarketingCampaignInsight",
            "campaignId",
            "Campaign not found",
        )),
        "adset" => Some((
            "MarketingAdSet",
            "adSetId",
            "MarketingAdSetInsight",
            "adSetId",
            "Ad set not found",
        )),
        "ad" => Some((
            "MarketingAd",
            "adId",
            "MarketingAdInsight",
            "adId",
            "Ad not found",
        )),
        _ => None,
    }
}
