//! Exact money (PLAN section 1/4): rust_decimal + integer poisha.
//! Rounding once; divergences vs Node bignumber.js pinned in golden tests,
//! never silent. Full port of Node money helpers lands with Batch 2/4.

use rust_decimal::Decimal;

use crate::error::CoreError;

/// Taka amount as exact decimal. Construct from string/poisha only,
/// never from f64.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Money(Decimal);

impl Money {
    pub fn from_poisha(poisha: i128) -> Self {
        Self(Decimal::from_i128_with_scale(poisha, 2))
    }

    pub fn parse(raw: &str) -> Result<Self, CoreError> {
        raw.parse::<Decimal>()
            .map(Self)
            .map_err(|e| CoreError::Money(format!("invalid money {raw:?}: {e}")))
    }

    pub fn as_decimal(&self) -> Decimal {
        self.0
    }
}

#[cfg(test)]
mod tests {
    use super::Money;

    #[test]
    fn poisha_roundtrip() {
        assert_eq!(Money::from_poisha(12345).as_decimal().to_string(), "123.45");
    }
}
