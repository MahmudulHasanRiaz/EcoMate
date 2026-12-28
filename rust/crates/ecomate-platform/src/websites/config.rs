//! Multiple EcoMate Website — Phase 5 lifecycle/billing rules.
//! Pure decision logic (unit-tested); SQL lives in repo.rs.
//!
//! Boss rules (2026-12-27): first EcoMate Website is included in
//! the add-on/plan entitlement, every extra active website is
//! charged per unit, no hard limit except a console sanity cap
//! (default 50), trial = 1 website (extra = upgrade), disable =
//! public off + data kept, delete = soft-delete (order history
//! untouched), downgrade = tenant chooses survivors (never
//! auto-delete), deleted domains quarantine 30 days, lifecycle +
//! domain changes are Owner/Admin only. The extra-website PRICE
//! is Boss input before launch: it lives on the console-managed
//! AddOn row (existing pricing surface), never hardcoded here;
//! until Boss sets it and flips chargeEnabled on, the charge
//! flow stays off and the rest of the lifecycle works (dark).

use serde_json::{Value, json};

/// Env kill-switch: lifecycle mutations + entitlement reconcile
/// stay dark unless explicitly enabled (staging first).
pub const FLAG_ENV: &str = "WEBSITE_LIFECYCLE_ENABLED";

pub fn lifecycle_enabled() -> bool {
    flag_value(std::env::var(FLAG_ENV).ok().as_deref())
}

pub fn flag_value(raw: Option<&str>) -> bool {
    matches!(
        raw.map(str::trim).map(str::to_ascii_lowercase).as_deref(),
        Some("true" | "1" | "yes" | "on")
    )
}

/// PlatformSetting key holding the console config JSON.
pub const CONFIG_KEY: &str = "website_lifecycle";

/// Default add-on slug whose SubscriptionAddOn.quantity carries
/// the extra-website charge. Console-configurable; the add-on
/// row (and its price) is created by Boss in console pricing.
pub const DEFAULT_EXTRA_ADDON_SLUG: &str = "extra-ecomate-website";

pub const DEFAULT_SANITY_CAP: i64 = 50;
pub const DEFAULT_GRACE_DAYS: i64 = 7;
pub const QUARANTINE_DAYS: i64 = 30;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LifecycleConfig {
    /// Max live websites per tenant (sanity, not a plan limit).
    pub sanity_cap: i64,
    /// Days a downgraded tenant may choose survivors before the
    /// default website stays and the rest go public-off.
    pub grace_days: i64,
    /// Charge flow switch. Off until Boss sets the price.
    pub charge_enabled: bool,
    pub extra_addon_slug: String,
}

impl Default for LifecycleConfig {
    fn default() -> Self {
        Self {
            sanity_cap: DEFAULT_SANITY_CAP,
            grace_days: DEFAULT_GRACE_DAYS,
            charge_enabled: false,
            extra_addon_slug: DEFAULT_EXTRA_ADDON_SLUG.to_string(),
        }
    }
}

impl LifecycleConfig {
    /// Parse stored JSON; unknown/missing fields fall back to
    /// defaults, out-of-range values are clamped (a hand-edited
    /// setting can never widen the cap without bound).
    pub fn from_stored(stored: Option<&Value>) -> Self {
        let mut cfg = Self::default();
        let Some(obj) = stored.and_then(Value::as_object) else {
            return cfg;
        };
        if let Some(n) = obj.get("sanityCap").and_then(Value::as_i64) {
            cfg.sanity_cap = n.clamp(1, 500);
        }
        if let Some(n) = obj.get("graceDays").and_then(Value::as_i64) {
            cfg.grace_days = n.clamp(0, 90);
        }
        if let Some(b) = obj.get("chargeEnabled").and_then(Value::as_bool) {
            cfg.charge_enabled = b;
        }
        if let Some(s) = obj.get("extraAddOnSlug").and_then(Value::as_str)
            && valid_slug(s)
        {
            cfg.extra_addon_slug = s.to_string();
        }
        cfg
    }

    pub fn to_json(&self) -> Value {
        json!({
            "sanityCap": self.sanity_cap,
            "graceDays": self.grace_days,
            "chargeEnabled": self.charge_enabled,
            "extraAddOnSlug": self.extra_addon_slug,
        })
    }

    /// Validate a console PUT body. Price is deliberately NOT
    /// accepted here: it belongs on the AddOn row.
    pub fn from_update(body: &Value) -> Result<Self, String> {
        let obj = body
            .as_object()
            .ok_or_else(|| "config must be an object".to_string())?;
        let sanity_cap = obj
            .get("sanityCap")
            .and_then(Value::as_i64)
            .filter(|n| (1..=500).contains(n))
            .ok_or_else(|| "sanityCap must be an integer 1-500".to_string())?;
        let grace_days = obj
            .get("graceDays")
            .and_then(Value::as_i64)
            .filter(|n| (0..=90).contains(n))
            .ok_or_else(|| "graceDays must be an integer 0-90".to_string())?;
        let charge_enabled = obj
            .get("chargeEnabled")
            .and_then(Value::as_bool)
            .ok_or_else(|| "chargeEnabled must be a boolean".to_string())?;
        let extra_addon_slug = obj
            .get("extraAddOnSlug")
            .and_then(Value::as_str)
            .filter(|s| valid_slug(s))
            .ok_or_else(|| "extraAddOnSlug must be a valid slug".to_string())?
            .to_string();
        Ok(Self {
            sanity_cap,
            grace_days,
            charge_enabled,
            extra_addon_slug,
        })
    }
}

/// Website slug = one DNS label (it becomes the subdomain host
/// label under the configured primary domain).
pub fn valid_slug(slug: &str) -> bool {
    let bytes = slug.as_bytes();
    (2..=63).contains(&bytes.len())
        && bytes
            .first()
            .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && bytes
            .last()
            .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
        && !slug.contains("--")
}

/// Platform-reserved subdomain labels a website may never take.
pub fn reserved_slug(slug: &str) -> bool {
    matches!(
        slug,
        "www"
            | "api"
            | "admin"
            | "app"
            | "mail"
            | "smtp"
            | "ftp"
            | "cdn"
            | "static"
            | "assets"
            | "saas"
            | "console"
            | "platform"
            | "support"
            | "help"
            | "blog"
            | "shop"
            | "store"
            | "checkout"
            | "account"
            | "login"
            | "auth"
            | "billing"
            | "pos"
            | "inbox"
    )
}

/// Owner/Admin only (tenant roles: superadmin = Owner).
pub fn actor_may_manage(role: Option<&str>) -> bool {
    matches!(role, Some("superadmin" | "admin"))
}

/// Entitlement facts gathered from plan/add-ons/unlocks/overrides.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EntitlementFacts {
    /// Holds the EcoMate Website entitlement (internal feature
    /// key `storefront`) from any source.
    pub has_website: bool,
    pub trial: bool,
    pub payment_pending: bool,
}

/// How many websites may be ACTIVE at once. Trial = 1 (extra
/// needs upgrade); paid = sanity cap (extras are charged per
/// unit, not capped by plan); no entitlement = 0.
pub fn allowed_active(facts: &EntitlementFacts, cfg: &LifecycleConfig) -> i64 {
    if !facts.has_website {
        0
    } else if facts.trial {
        1
    } else {
        cfg.sanity_cap
    }
}

/// Billing quantity: first active website included, each extra
/// active website is one charged unit. Disabled/deleted/
/// pending-payment websites are not billed (public off).
pub fn billing_quantity(active_count: i64) -> i64 {
    (active_count - 1).max(0)
}

/// May a new website be created (as ACTIVE/PENDING_PAYMENT)?
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CreateDecision {
    Allow,
    /// No EcoMate Website entitlement at all.
    NoEntitlement,
    /// Trial already has its one website: upgrade prompt.
    UpgradeRequired,
    /// Sanity cap reached.
    CapReached,
    /// Charge flow on but Boss has not configured the price:
    /// fail closed rather than give extras away free.
    PriceNotConfigured,
}

pub fn create_decision(
    facts: &EntitlementFacts,
    cfg: &LifecycleConfig,
    live_count: i64,
    active_count: i64,
    price_configured: bool,
) -> CreateDecision {
    if !facts.has_website {
        return CreateDecision::NoEntitlement;
    }
    if live_count >= cfg.sanity_cap {
        return CreateDecision::CapReached;
    }
    if active_count >= allowed_active(facts, cfg) {
        return CreateDecision::UpgradeRequired;
    }
    // Creating beyond the included first website starts a charge.
    if active_count >= 1 && cfg.charge_enabled && !price_configured {
        return CreateDecision::PriceNotConfigured;
    }
    CreateDecision::Allow
}

/// Quarantine: a deleted website's host blocks OTHER tenants
/// until `quarantined_until`; the owning tenant may reclaim it.
pub fn quarantine_blocks(
    owner_tenant_id: &str,
    requesting_tenant_id: &str,
    quarantined_until_unix: i64,
    now_unix: i64,
) -> bool {
    owner_tenant_id != requesting_tenant_id && quarantined_until_unix > now_unix
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    fn facts(has: bool, trial: bool) -> EntitlementFacts {
        EntitlementFacts {
            has_website: has,
            trial,
            payment_pending: false,
        }
    }

    #[test]
    fn flag_defaults_off() {
        assert!(!flag_value(None));
        assert!(!flag_value(Some("")));
        assert!(!flag_value(Some("false")));
        assert!(flag_value(Some("true")));
        assert!(flag_value(Some(" TRUE ")));
    }

    #[test]
    fn config_defaults_cap_50_charge_off_no_price() {
        let cfg = LifecycleConfig::from_stored(None);
        assert_eq!(cfg.sanity_cap, 50);
        assert!(!cfg.charge_enabled);
        // No price field exists anywhere in the config shape.
        assert!(cfg.to_json().get("price").is_none());
        let clamped = LifecycleConfig::from_stored(Some(
            &json!({"sanityCap": 99999, "graceDays": -3, "chargeEnabled": true}),
        ));
        assert_eq!(clamped.sanity_cap, 500);
        assert_eq!(clamped.grace_days, 0);
        assert!(clamped.charge_enabled);
    }

    #[test]
    fn config_update_validates() {
        assert!(
            LifecycleConfig::from_update(&json!({
                "sanityCap": 50, "graceDays": 7, "chargeEnabled": false,
                "extraAddOnSlug": "extra-ecomate-website"
            }))
            .is_ok()
        );
        assert!(
            LifecycleConfig::from_update(&json!({
                "sanityCap": 0, "graceDays": 7, "chargeEnabled": false,
                "extraAddOnSlug": "extra-ecomate-website"
            }))
            .is_err()
        );
        assert!(
            LifecycleConfig::from_update(&json!({
                "sanityCap": 50, "graceDays": 7, "chargeEnabled": false,
                "extraAddOnSlug": "Bad Slug"
            }))
            .is_err()
        );
    }

    #[test]
    fn billing_quantity_first_included() {
        assert_eq!(billing_quantity(0), 0);
        assert_eq!(billing_quantity(1), 0);
        assert_eq!(billing_quantity(2), 1);
        assert_eq!(billing_quantity(50), 49);
    }

    #[test]
    fn trial_one_paid_cap_none_zero() {
        let cfg = LifecycleConfig::default();
        assert_eq!(allowed_active(&facts(true, true), &cfg), 1);
        assert_eq!(allowed_active(&facts(true, false), &cfg), 50);
        assert_eq!(allowed_active(&facts(false, false), &cfg), 0);
        assert_eq!(allowed_active(&facts(false, true), &cfg), 0);
    }

    #[test]
    fn create_decisions() {
        let cfg = LifecycleConfig::default();
        // First website: included, no price needed.
        assert_eq!(
            create_decision(&facts(true, false), &cfg, 0, 0, false),
            CreateDecision::Allow
        );
        // Trial second website: upgrade, never silent create.
        assert_eq!(
            create_decision(&facts(true, true), &cfg, 1, 1, true),
            CreateDecision::UpgradeRequired
        );
        // No entitlement.
        assert_eq!(
            create_decision(&facts(false, false), &cfg, 0, 0, true),
            CreateDecision::NoEntitlement
        );
        // Sanity cap.
        assert_eq!(
            create_decision(&facts(true, false), &cfg, 50, 50, true),
            CreateDecision::CapReached
        );
        // Charge on + price missing: extra blocked, first allowed.
        let charging = LifecycleConfig {
            charge_enabled: true,
            ..LifecycleConfig::default()
        };
        assert_eq!(
            create_decision(&facts(true, false), &charging, 1, 1, false),
            CreateDecision::PriceNotConfigured
        );
        assert_eq!(
            create_decision(&facts(true, false), &charging, 0, 0, false),
            CreateDecision::Allow
        );
        // Charge off (pre-launch staging): extra allowed, quantity
        // is reported but not charged.
        assert_eq!(
            create_decision(&facts(true, false), &cfg, 3, 3, false),
            CreateDecision::Allow
        );
    }

    #[test]
    fn slug_and_permission_rules() {
        assert!(valid_slug("my-shop-2"));
        assert!(!valid_slug("My Shop"));
        assert!(!valid_slug("-shop"));
        assert!(!valid_slug("a"));
        assert!(reserved_slug("www"));
        assert!(!reserved_slug("my-shop"));
        assert!(actor_may_manage(Some("superadmin")));
        assert!(actor_may_manage(Some("admin")));
        assert!(!actor_may_manage(Some("employee")));
        assert!(!actor_may_manage(Some("cashier")));
        assert!(!actor_may_manage(None));
    }

    #[test]
    fn quarantine_blocks_others_for_30_days() {
        let day = 86_400;
        let until = 1_000_000 + QUARANTINE_DAYS * day;
        // Other tenant inside the window: blocked.
        assert!(quarantine_blocks("t1", "t2", until, until - day));
        // Owner reclaiming its own host: allowed.
        assert!(!quarantine_blocks("t1", "t1", until, until - day));
        // After 30 days: free for anyone.
        assert!(!quarantine_blocks("t1", "t2", until, until + 1));
    }
}
