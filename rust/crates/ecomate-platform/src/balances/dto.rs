//! Balances pure rules: credit adjust/top-up amount validation.
//! Credits are whole units; money exactness lives in billing domain.

/// Adjust delta: non-zero whole credits, bounded sanity cap.
pub fn validate_adjust(delta: i64) -> Result<i64, &'static str> {
    if delta == 0 {
        return Err("adjustment must not be zero");
    }
    if delta.abs() > 1_000_000 {
        return Err("adjustment out of range");
    }
    Ok(delta)
}

/// Top-up amount: positive whole credits.
pub fn validate_topup(amount: i64) -> Result<i64, &'static str> {
    if amount <= 0 {
        return Err("top-up amount must be positive");
    }
    if amount > 1_000_000 {
        return Err("top-up amount out of range");
    }
    Ok(amount)
}

/// Balance after adjust never goes negative (clamp is a bug, refuse).
pub fn apply_adjust(balance: i64, delta: i64) -> Result<i64, &'static str> {
    let next = balance + validate_adjust(delta)?;
    if next < 0 {
        return Err("insufficient balance");
    }
    Ok(next)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn credit_rules() {
        assert_eq!(apply_adjust(100, -40).unwrap(), 60);
        assert!(apply_adjust(10, -40).is_err());
        assert!(validate_adjust(0).is_err());
        assert!(validate_topup(0).is_err());
        assert_eq!(validate_topup(500).unwrap(), 500);
    }
}
