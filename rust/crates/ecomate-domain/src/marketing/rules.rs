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
