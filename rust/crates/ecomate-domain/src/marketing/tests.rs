use super::model::Attribution;
use super::rules::{in_attribution_window, roas_bps};

#[test]
fn window_inclusive_edges() {
    let a = Attribution {
        click_at_ms: 1_000,
        order_at_ms: 1_000 + 7 * 86_400_000,
        window_days: 7,
    };
    assert!(in_attribution_window(a));
    assert!(!in_attribution_window(Attribution {
        order_at_ms: a.order_at_ms + 1,
        ..a
    }));
    assert!(!in_attribution_window(Attribution {
        order_at_ms: 999,
        ..a
    }));
}

#[test]
fn roas_exact_half_up() {
    // 427 poisha revenue / 200 spend = 2.135 -> 21350 bps exact.
    assert_eq!(roas_bps(427, 200), Some(21_350));
    // 1/3 -> 3333.33.. -> 3333
    assert_eq!(roas_bps(100, 300), Some(3_333));
    assert_eq!(roas_bps(100, 0), None);
}
