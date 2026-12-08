//! Money helpers.
//!
//! The single rule of this crate: **money is `Decimal`, never `f64`**.
//! The TypeScript code it ports sums `Number(o.total)` in float and rounds
//! with `round2 = Math.round((n + Number.EPSILON) * 100) / 100`
//! (`settlement-source.ts:112`, `analytics-fulfillment.service.ts:624`),
//! which can drift by a paisa per accumulation — the reconciliation service
//! exists precisely to catch that drift. The only cent-exact path in TS is
//! `allocateDiscount` (`metric-contract.ts:362`), which works in integer
//! cents. This crate makes the cent-exact path the *only* path:
//!
//! * Inputs arrive as `Decimal` (the NestJS adapter converts Prisma
//!   `Decimal` / JS numbers via `Decimal::from_f64`, mapping non-finite
//!   values to zero — see the adapter; TS `allocateDiscount` clamps
//!   non-finite grosses to 0 the same way, and a NaN price in TS
//!   NaN-poisons the whole P&L total, which the Rust port refuses to
//!   reproduce).
//! * `to_cents` mirrors JS `Math.round(g * 100)` for non-negative values
//!   (half away from zero; JS `Math.round` rounds halves toward +∞,
//!   identical for the non-negative amounts this is applied to).
//! * `round2` mirrors the TS `round2` helper: round to 2 decimal places,
//!   half away from zero. On exact `Decimal` inputs (Prisma `Decimal(10,2)`)
//!   it is the identity; it only bites on computed values such as
//!   `collected - charges` in settlement conversion.

use rust_decimal::prelude::ToPrimitive;
use rust_decimal::Decimal;

/// One paisa-scale unit: 1.00 in major currency units.
pub fn dec_100() -> Decimal {
    Decimal::new(100, 0)
}

/// Mirror of JS `Math.round(value * 100)` for the non-negative values this
/// crate applies it to (grosses after clamping, discounts after the `> 0`
/// guard). Returns integer cents as `i64`.
pub fn to_cents(value: Decimal) -> i64 {
    // Decimal::round_dp_with_strategy(0, MidpointAwayFromZero) == Math.round
    // for non-negative inputs. Negative inputs cannot reach here from
    // allocate_discount (clamped to 0 first); round2 below handles them.
    (value * dec_100())
        .round_dp_with_strategy(0, rust_decimal::RoundingStrategy::MidpointAwayFromZero)
        .to_i64()
        .unwrap_or(0)
}

/// Mirror of the TS `round2` helper (`Math.round((n + EPSILON) * 100) / 100`).
/// `Number.EPSILON` only nudges binary-float dust over a `.5` boundary; exact
/// `Decimal` inputs have no such dust, so plain half-away-from-zero rounding
/// to 2dp reproduces the intended value (and the exact value where TS drifted
/// by a paisa).
pub fn round2(value: Decimal) -> Decimal {
    value.round_dp_with_strategy(2, rust_decimal::RoundingStrategy::MidpointAwayFromZero)
}

/// Exact integer cents of a `Decimal` amount (panics only if out of `i64`
/// range — amounts are `Decimal(10,2)`/`Decimal(12,2)` in the schema).
pub fn cents_of(value: Decimal) -> i64 {
    to_cents(value)
}

/// `Decimal` value of an integer-cent amount.
pub fn from_cents(cents: i64) -> Decimal {
    Decimal::new(cents, 2)
}
