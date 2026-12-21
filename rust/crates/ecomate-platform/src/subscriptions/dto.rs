//! Subscriptions query rules (Node BillingService.subscriptions).

use serde::Deserialize;

/// Node SUBSCRIPTION_STATUSES allowlist.
pub const SUBSCRIPTION_STATUSES: [&str; 7] = [
    "TRIAL",
    "ACTIVE",
    "PAST_DUE",
    "PAYMENT_PENDING",
    "SUSPENDED",
    "CANCELLED",
    "EXPIRED",
];

/// GET /api/billing/subscriptions query.
#[derive(Debug, Default, Deserialize)]
pub struct SubscriptionListQuery {
    /// Status filter (uppercased, allowlist-validated).
    pub status: Option<String>,
    /// Search tenant name/slug, plan name.
    pub search: Option<String>,
    /// Page.
    pub page: Option<String>,
    /// Limit.
    pub limit: Option<String>,
}

/// Validate status; Err = Node 400 message.
pub fn normalise_status(raw: Option<&str>) -> Result<Option<String>, &'static str> {
    match raw {
        None | Some("") => Ok(None),
        Some(s) => {
            let up = s.to_uppercase();
            if SUBSCRIPTION_STATUSES.contains(&up.as_str()) {
                Ok(Some(up))
            } else {
                Err("Unknown subscription status")
            }
        }
    }
}
