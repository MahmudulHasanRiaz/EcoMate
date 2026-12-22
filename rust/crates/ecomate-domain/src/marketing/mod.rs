//! Marketing pure logic: attribution window, exact ROAS.
//! Node: marketing module (96 routes).

pub mod errors;
pub mod model;
pub mod rules;
#[cfg(test)]
mod tests;

pub use errors::MarketingError;
pub use model::Attribution;
pub use rules::{
    CampaignStatusFilter, MARKETING_PLATFORMS, campaign_status_filter, clamp_per_page,
    entity_level, in_attribution_window, parse_page, roas_bps, total_pages,
};
