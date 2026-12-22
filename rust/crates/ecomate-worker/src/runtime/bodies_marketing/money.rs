//! Money helpers ported from api marketing handlers_money
//! (wave28): exact Decimal, HALF_UP at Node Math.round points.
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{Value, json};

pub(super) fn dec_value(v: &Value) -> Option<Decimal> {
    match v {
        Value::Number(n) => n.to_string().parse().ok(),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}
pub(super) fn round_dp(d: Decimal, dp: u32) -> Decimal {
    d.round_dp_with_strategy(dp, RoundingStrategy::MidpointAwayFromZero)
}
pub(super) fn num(d: Decimal) -> Value {
    serde_json::from_str(&d.normalize().to_string()).unwrap_or(json!(0))
}
