//! Pure billing rules ported from Node (main 69d487c):
//! billing-dates.ts, invoice.service.ts balance/settle,
//! billing.service.ts proof/coupon gates, trusted-postpaid.ts,
//! pricing/ceilings.ts, pricing/blocking.ts, pricing-engine.ts,
//! tenant-bootstrap.service.ts saga guards. Money poisha-exact;
//! Node float round2 divergences are reported, never replicated.

use rust_decimal::{Decimal, RoundingStrategy};
use std::collections::BTreeMap;
use time::{Date, Duration, Month, OffsetDateTime};

use super::errors::BillingError;
use super::model::{
    BillingInterval, CouponDuration, CouponKind, EngineLine, FeaturePeriod, FeaturePrice,
    InvoiceBalance, InvoiceLine, InvoiceStatus, InvoiceTotals, Metering, Poisha, PricedLimit,
    ProofStatus, ProvisionStep, ResolvedAddOn, SubscriptionStatus,
};

/// Round a BDT Decimal to poisha, HALF_UP, once.
pub fn to_poisha(bdt: Decimal) -> Poisha {
    (bdt * Decimal::from(100))
        .round_dp_with_strategy(0, RoundingStrategy::MidpointAwayFromZero)
        .try_into()
        .unwrap_or(i128::MAX)
}

fn last_day(year: i32, month: Month) -> u8 {
    let (y, m) = if month == Month::December {
        (year + 1, Month::January)
    } else {
        (year, month.next())
    };
    Date::from_calendar_date(y, m, 1)
        .map(|d| (d - Duration::days(1)).day())
        .unwrap_or(28)
}

/// Node addInterval: calendar months clamped, CUSTOM days min 1
/// default 30, ONE_TIME end = start.
pub fn add_interval(
    start: OffsetDateTime,
    interval: BillingInterval,
    interval_days: Option<i64>,
) -> OffsetDateTime {
    match interval {
        BillingInterval::OneTime => start,
        BillingInterval::Custom => start + Duration::days(interval_days.unwrap_or(30).max(1)),
        BillingInterval::Monthly | BillingInterval::Yearly => {
            let months: i32 = if interval == BillingInterval::Yearly {
                12
            } else {
                1
            };
            let total = start.year() * 12 + (start.month() as i32 - 1) + months;
            let year = total.div_euclid(12);
            let month = [
                Month::January,
                Month::February,
                Month::March,
                Month::April,
                Month::May,
                Month::June,
                Month::July,
                Month::August,
                Month::September,
                Month::October,
                Month::November,
                Month::December,
            ][total.rem_euclid(12) as usize];
            let day = start.day().min(last_day(year, month));
            Date::from_calendar_date(year, month, day)
                .map(|d| d.with_time(start.time()).assume_offset(start.offset()))
                .unwrap_or(start)
        }
    }
}

/// Node wholeDaysBetween: floor, never negative.
pub fn whole_days_between(from: OffsetDateTime, to: OffsetDateTime) -> i64 {
    ((to - from).whole_seconds() / 86_400).max(0)
}

/// Invoice totals: subtotal = sum(qty x unit), discount clamped to
/// subtotal, tax on max(0, subtotal-discount-non_taxable) at
/// tax_rate_percent exact, total = subtotal-discount+tax >= 0.
pub fn invoice_totals(
    lines: &[InvoiceLine],
    discount: Poisha,
    non_taxable: Poisha,
    tax_rate_percent: Decimal,
) -> InvoiceTotals {
    let subtotal: Poisha = lines
        .iter()
        .map(|l| l.unit_price * i128::from(l.quantity.max(0)))
        .sum();
    let discount = discount.clamp(0, subtotal.max(0));
    let taxable = (subtotal - discount - non_taxable.max(0)).max(0);
    let tax = to_poisha(
        Decimal::from(taxable) / Decimal::from(100) * tax_rate_percent / Decimal::from(100),
    );
    InvoiceTotals {
        subtotal,
        discount,
        tax,
        total: (subtotal - discount + tax).max(0),
    }
}

/// Balance of an invoice from payments + applied credit.
pub fn invoice_balance(total: Poisha, payments: &[Poisha], credits: &[Poisha]) -> InvoiceBalance {
    let paid: Poisha = payments.iter().sum();
    let credit: Poisha = credits.iter().sum();
    InvoiceBalance {
        paid,
        credit,
        remaining: (total - paid - credit).max(0),
        overpayment_credit: (paid + credit - total).max(0),
    }
}

/// Settle transition: OPEN + remaining 0 -> PAID (incl. zero-total
/// coupon/credit invoices: auto-approve). Other states unchanged.
/// Returns (new_status, transitioned).
pub fn settle(status: InvoiceStatus, balance: &InvoiceBalance) -> (InvoiceStatus, bool) {
    if status == InvoiceStatus::Open && balance.remaining == 0 {
        (InvoiceStatus::Paid, true)
    } else {
        (status, false)
    }
}

/// Proof review transition: only PENDING may be approved/rejected;
/// re-review is idempotent-noop in Node via status claim, here an
/// explicit error so callers cannot double-record a payment.
pub fn review_proof(status: ProofStatus, approve: bool) -> Result<ProofStatus, BillingError> {
    match (status, approve) {
        (ProofStatus::Pending, true) => Ok(ProofStatus::Approved),
        (ProofStatus::Pending, false) => Ok(ProofStatus::Rejected),
        _ => Err(BillingError::InvalidTransition {
            from: "proof-not-pending",
            event: if approve { "approve" } else { "reject" },
        }),
    }
}

/// Validate coupon creation (Node messages exact) and normalise code.
pub fn validate_coupon(
    code: &str,
    kind: CouponKind,
    value: Decimal,
    duration: CouponDuration,
    duration_months: Option<i64>,
) -> Result<String, BillingError> {
    if kind == CouponKind::Percent && value > Decimal::from(100) {
        return Err(BillingError::PercentCouponTooLarge);
    }
    if duration == CouponDuration::Months && duration_months.unwrap_or(0) <= 0 {
        return Err(BillingError::DurationMonthsRequired);
    }
    Ok(code.trim().to_ascii_uppercase())
}

/// Coupon discount against an invoice total, clamped to the total.
/// Percent: HALF_UP once. A 100% / full-cover coupon zeroes the
/// invoice, which then settles PAID and activates (auto-approve).
pub fn coupon_discount(kind: CouponKind, value: Decimal, total: Poisha) -> Poisha {
    let raw = match kind {
        CouponKind::Percent => {
            to_poisha(Decimal::from(total) / Decimal::from(100) * value / Decimal::from(100))
        }
        CouponKind::Fixed => to_poisha(value),
    };
    raw.clamp(0, total.max(0))
}

/// Apply open credit to an invoice: applied = min(open, remaining),
/// leftover stays open. Never negative.
pub fn apply_open_credit(open_credit: Poisha, remaining: Poisha) -> (Poisha, Poisha) {
    let applied = open_credit.max(0).min(remaining.max(0));
    (applied, open_credit.max(0) - applied)
}

/// Trusted postpaid month-end (Node trusted-postpaid.ts, exact).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TrustedMonthEnd {
    /// Deposit that must be held: max(peak, month bill).
    pub required_deposit: Poisha,
    /// Extra deposit to invoice now.
    pub deposit_top_up_due: Poisha,
    /// month bill + top-up (tax on usage only).
    pub total_due: Poisha,
    /// Peak after this month.
    pub new_peak: Poisha,
}

/// Compute trusted month-end from poisha inputs (clamped >= 0).
pub fn trusted_month_end(
    month_bill: Poisha,
    deposit_held: Poisha,
    peak_monthly: Poisha,
    unpaid_deposit_due: Poisha,
) -> TrustedMonthEnd {
    let bill = month_bill.max(0);
    let required = peak_monthly.max(0).max(bill);
    let top_up = (required - deposit_held.max(0) - unpaid_deposit_due.max(0)).max(0);
    TrustedMonthEnd {
        required_deposit: required,
        deposit_top_up_due: top_up,
        total_due: bill + top_up,
        new_peak: required,
    }
}

/// Financial ceilings (Node ceilings.ts): soft = max(2000, 1x
/// runRate, fixed+2000) BDT; hard = max(10000, 3x, fixed+10000).
/// Breach never pauses service (Never Pause Policy).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FinancialCeilings {
    /// Soft ceiling poisha: mid-cycle invoice trigger (postpaid).
    pub soft: Poisha,
    /// Hard ceiling poisha: operator review, never a pause.
    pub hard: Poisha,
}

/// Compute ceilings; negative inputs are an error, never a guess.
pub fn financial_ceilings(
    run_rate: Poisha,
    fixed_total: Poisha,
) -> Result<FinancialCeilings, BillingError> {
    if run_rate < 0 {
        return Err(BillingError::NegativeAmount("runRateBdt"));
    }
    if fixed_total < 0 {
        return Err(BillingError::NegativeAmount("fixedTotalBdt"));
    }
    Ok(FinancialCeilings {
        soft: (200_000).max(run_rate).max(fixed_total + 200_000),
        hard: (1_000_000).max(run_rate * 3).max(fixed_total + 1_000_000),
    })
}

/// Ceiling state for accrued exposure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CeilingState {
    /// Under soft.
    Ok,
    /// Soft crossed, hard not.
    Soft,
    /// Hard crossed.
    Hard,
}

/// Where accrued sits; crossing never pauses service.
pub fn ceiling_state(
    accrued: Poisha,
    ceilings: &FinancialCeilings,
) -> Result<CeilingState, BillingError> {
    if accrued < 0 {
        return Err(BillingError::NegativeAmount("accruedBdt"));
    }
    Ok(if accrued >= ceilings.hard {
        CeilingState::Hard
    } else if accrued >= ceilings.soft {
        CeilingState::Soft
    } else {
        CeilingState::Ok
    })
}

/// Blockable areas; orders/storefront_checkout can NEVER be blocked
/// (R-4, Never Pause Policy).
pub const BLOCKABLE_AREAS: [&str; 3] = ["pos", "products", "admin_writes"];
/// Areas forbidden in any blocking config.
pub const FORBIDDEN_BLOCKING_AREAS: [&str; 2] = ["orders", "storefront_checkout"];

/// Strip forbidden and unknown areas (single choke point).
pub fn sanitize_blocked_areas(areas: &[&str]) -> Vec<&'static str> {
    BLOCKABLE_AREAS
        .iter()
        .copied()
        .filter(|a| areas.contains(a))
        .collect()
}

/// Areas actually blocked now: only PAST_DUE, grace honoured,
/// missing/invalid grace = blocked, forbidden never returned.
pub fn blocked_areas(
    status: SubscriptionStatus,
    block_immediately: bool,
    grace_ends_at: Option<OffsetDateTime>,
    configured: &[&str],
    now: OffsetDateTime,
) -> Vec<&'static str> {
    if status != SubscriptionStatus::PastDue {
        return Vec::new();
    }
    let areas = sanitize_blocked_areas(configured);
    if areas.is_empty() || block_immediately {
        return areas;
    }
    match grace_ends_at {
        None => areas,
        Some(end) if now > end => areas,
        Some(_) => Vec::new(),
    }
}

/// Days in a feature price period; ONE_TIME = None.
pub fn period_days_of(period: FeaturePeriod, period_days: Option<i64>) -> Option<Decimal> {
    match period {
        FeaturePeriod::OneTime => None,
        FeaturePeriod::Yearly => Some(Decimal::new(36525, 2)),
        FeaturePeriod::CustomDays => Some(Decimal::from(period_days.unwrap_or(30).max(1))),
        FeaturePeriod::Monthly => Some(Decimal::new(304375, 4)),
    }
}

/// Convert a per-period fee to one plan period, exact. Same-period
/// prices are never day-prorated; ONE_TIME recurs as 0.
pub fn fee_for_plan_period(
    amount: Poisha,
    period: FeaturePeriod,
    period_days: Option<i64>,
    plan_period_days: Decimal,
) -> Poisha {
    let Some(days) = period_days_of(period, period_days) else {
        return 0;
    };
    let same = match period {
        FeaturePeriod::Monthly => {
            plan_period_days >= Decimal::from(28) && plan_period_days <= Decimal::from(31)
        }
        FeaturePeriod::Yearly => {
            plan_period_days >= Decimal::from(365) && plan_period_days <= Decimal::from(366)
        }
        FeaturePeriod::CustomDays => plan_period_days.round() == days.round(),
        FeaturePeriod::OneTime => false,
    };
    if same || plan_period_days <= Decimal::ZERO {
        return amount;
    }
    to_poisha(Decimal::from(amount) / Decimal::from(100) * plan_period_days / days)
}

const FLOAT_METERS: [&str; 1] = ["storage_gb_months"];
const KNOWN_METERS: [&str; 8] = [
    "orders",
    "storage_gb_months",
    "events",
    "swu",
    "sms",
    "email",
    "conversations",
    "sessions",
];

fn metered_lines(
    metering: &Metering,
    usage: &BTreeMap<String, Decimal>,
    label: &str,
    minimum_factor: Decimal,
) -> Result<Vec<EngineLine>, BillingError> {
    if !KNOWN_METERS.contains(&metering.metric.as_str()) {
        return Err(BillingError::UnknownMeter(metering.metric.clone()));
    }
    let used = usage
        .get(&metering.metric)
        .copied()
        .filter(|u| *u >= Decimal::ZERO)
        .ok_or_else(|| BillingError::MissingUsage(metering.metric.clone()))?;
    let counted = if FLOAT_METERS.contains(&metering.metric.as_str()) {
        used
    } else {
        used.floor()
    };
    let billable = (counted - metering.included).max(Decimal::ZERO);
    let charge = to_poisha(billable * metering.rate_per_unit);
    let minimum = to_poisha(
        Decimal::from(metering.minimum_monthly.unwrap_or(0)) / Decimal::from(100) * minimum_factor,
    );
    let total = minimum.max(charge);
    let mut lines = Vec::new();
    if charge > 0 {
        lines.push(EngineLine {
            description: format!(
                "{label}: {counted} x {} ({} included)",
                metering.rate_per_unit, metering.included
            ),
            amount: charge,
        });
    }
    if total > charge {
        lines.push(EngineLine {
            description: if label.starts_with("Orders") {
                "Minimum monthly billing adjustment".to_string()
            } else {
                format!("{label} — minimum billing adjustment")
            },
            amount: total - charge,
        });
    }
    Ok(lines)
}

/// Pricing engine input (effective pricing already resolved:
/// override > purchase > plan, caller-side like Node).
#[derive(Debug, Clone, PartialEq)]
pub struct EngineInput {
    /// Plan display name.
    pub plan_name: String,
    /// Interval label, e.g. "monthly".
    pub interval_label: String,
    /// Period label for descriptions.
    pub period_label: String,
    /// Plan period length in days (exact).
    pub plan_period_days: Decimal,
    /// Base fee poisha.
    pub base_fee: Poisha,
    /// Primary metering, if any.
    pub metering: Option<Metering>,
    /// Additional meters.
    pub meters: Vec<Metering>,
    /// Package feature prices.
    pub feature_prices: Vec<FeaturePrice>,
    /// Priced limits.
    pub priced_limits: Vec<PricedLimit>,
    /// Resolved add-ons.
    pub add_ons: Vec<ResolvedAddOn>,
    /// Usage readings by meter key; missing = error, never guess.
    pub usage: BTreeMap<String, Decimal>,
    /// Held readings by limit key; missing = error.
    pub held_limits: BTreeMap<String, i64>,
    /// Minimum proration factor 0..=1 (mid-period close-out).
    pub minimum_factor: Decimal,
}

/// Compute invoice lines + total. Total is the sum of lines.
pub fn compute_pricing(input: &EngineInput) -> Result<(Vec<EngineLine>, Poisha), BillingError> {
    let mut lines = Vec::new();
    if input.base_fee > 0 {
        lines.push(EngineLine {
            description: format!(
                "{} subscription — {} ({})",
                input.plan_name, input.interval_label, input.period_label
            ),
            amount: input.base_fee,
        });
    }
    if let Some(m) = &input.metering {
        lines.extend(metered_lines(
            m,
            &input.usage,
            "Orders",
            input.minimum_factor,
        )?);
    }
    for m in &input.meters {
        let label = m.metric.replace('_', " ");
        lines.extend(metered_lines(
            m,
            &input.usage,
            &label,
            input.minimum_factor,
        )?);
    }
    for add_on in &input.add_ons {
        let override_price = input
            .feature_prices
            .iter()
            .find(|e| add_on.features.contains(&e.feature_key));
        let (amount, period, period_days) = if add_on.price_overridden {
            (
                add_on.base_fee,
                add_on.period.unwrap_or(FeaturePeriod::Monthly),
                add_on.period_days,
            )
        } else if add_on.included_in_package || override_price.is_some_and(|o| o.included) {
            (0, FeaturePeriod::Monthly, None)
        } else if let Some(o) = override_price {
            (o.amount, o.period, o.period_days)
        } else {
            (
                add_on.base_fee,
                add_on.period.unwrap_or(FeaturePeriod::Monthly),
                add_on.period_days,
            )
        };
        let fee = if add_on.period.is_none() && override_price.is_none() && !add_on.price_overridden
        {
            amount
        } else {
            fee_for_plan_period(amount, period, period_days, input.plan_period_days)
        };
        if fee > 0 {
            lines.push(EngineLine {
                description: format!(
                    "{} — {} ({})",
                    add_on.name, input.interval_label, input.period_label
                ),
                amount: fee,
            });
        }
        if let Some(m) = &add_on.metering {
            let label = format!("{} — orders", add_on.name);
            lines.extend(metered_lines(
                m,
                &input.usage,
                &label,
                input.minimum_factor,
            )?);
        }
    }
    for limit in &input.priced_limits {
        let held = input
            .held_limits
            .get(&limit.limit_key)
            .copied()
            .filter(|h| *h >= 0)
            .ok_or_else(|| BillingError::MissingHeld(limit.limit_key.clone()))?;
        let excess = (held - limit.included).max(0);
        let fee = i128::from(excess) * limit.unit_price;
        if fee > 0 {
            let label = if limit.limit_key == "staff_users" {
                "Extra staff seat".to_string()
            } else {
                format!("Extra {}", limit.limit_key)
            };
            lines.push(EngineLine {
                description: format!("{label}: ({held}-{})", limit.included),
                amount: fee,
            });
        }
    }
    let total = lines.iter().map(|l| l.amount).sum();
    Ok((lines, total))
}

/// Provisioning saga: next step, or None at Ready. Steps are
/// idempotent; retry resumes from the last completed step.
pub fn next_provision_step(done: Option<ProvisionStep>) -> Option<ProvisionStep> {
    use ProvisionStep::*;
    match done {
        None => Some(Reserved),
        Some(Reserved) => Some(OwnerCreated),
        Some(OwnerCreated) => Some(Seeded),
        Some(Seeded) => Some(RegistryPublished),
        Some(RegistryPublished) => Some(Warmed),
        Some(Warmed) => Some(Ready),
        Some(Ready) => None,
    }
}

/// Rollback guard: refuse once business data exists.
pub fn rollback_allowed(has_business_data: bool) -> Result<(), BillingError> {
    if has_business_data {
        Err(BillingError::RollbackRefused)
    } else {
        Ok(())
    }
}

/// Activation decision on payment approval / zero-total settle:
/// instant, pre-warmed; PAYMENT_PENDING -> ACTIVE only when the
/// invoice is PAID. Partial payment activates nothing.
pub fn activation_after_settle(
    status: SubscriptionStatus,
    invoice: InvoiceStatus,
) -> SubscriptionStatus {
    if status == SubscriptionStatus::PaymentPending && invoice == InvoiceStatus::Paid {
        SubscriptionStatus::Active
    } else {
        status
    }
}
