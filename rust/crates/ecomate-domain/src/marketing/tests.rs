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

#[test]
fn page_parse_node_messages() {
    use super::rules::{clamp_per_page, parse_page, total_pages};
    assert_eq!(parse_page(None, None), Ok((1, 20)));
    assert_eq!(parse_page(Some("0"), None), Err("Invalid page"));
    assert_eq!(parse_page(None, Some("x")), Err("Invalid perPage"));
    assert_eq!(clamp_per_page(500), 100);
    assert_eq!(total_pages(0, 20), 0);
    assert_eq!(total_pages(41, 20), 3);
}

#[test]
fn status_filter_and_levels() {
    use super::rules::{CampaignStatusFilter, campaign_status_filter, entity_level};
    assert_eq!(
        campaign_status_filter(Some("ARCHIVED")),
        CampaignStatusFilter::Archived
    );
    assert_eq!(
        campaign_status_filter(Some("ACTIVE")),
        CampaignStatusFilter::Exact
    );
    assert_eq!(entity_level("adset").map(|t| t.1), Some("adSetId"));
    assert_eq!(entity_level("nope"), None);
}
