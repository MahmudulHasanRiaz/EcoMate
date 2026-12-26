//! Balance-lot consumption/reversal ordering (pure).
//! Consumption: earliest expiry first (NULL expiry last), then
//! oldest lot — spend what expires soonest.
//! Reversal: exact reverse of the consumption allocations
//! (last-consumed restored first), so per-lot ledger
//! balanceAfter sequences mirror the original charge and a
//! partial reversal restores the longest-lived lots first.

/// One lot snapshot for planning.
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
pub struct LotSlice {
    pub id: String,
    pub remaining: i64,
    /// Unix ms; None = never expires (consumed last).
    pub expires_at_ms: Option<i64>,
    pub created_seq: i64,
}

/// Plan consumption of `units`: returns (lot_id, take) in
/// consumption order, or None when spendable < units.
#[allow(dead_code)]
pub fn plan_consumption(lots: &[LotSlice], units: i64) -> Option<Vec<(String, i64)>> {
    if units <= 0 {
        return Some(Vec::new());
    }
    let mut ordered: Vec<&LotSlice> = lots.iter().filter(|l| l.remaining > 0).collect();
    ordered.sort_by(|a, b| {
        a.expires_at_ms
            .unwrap_or(i64::MAX)
            .cmp(&b.expires_at_ms.unwrap_or(i64::MAX))
            .then(a.created_seq.cmp(&b.created_seq))
            .then(a.id.cmp(&b.id))
    });
    let mut left = units;
    let mut plan = Vec::new();
    for lot in ordered {
        if left <= 0 {
            break;
        }
        let take = lot.remaining.min(left);
        plan.push((lot.id.clone(), take));
        left -= take;
    }
    if left > 0 { None } else { Some(plan) }
}

/// Plan reversal of a consumption: reverse allocation order.
/// `units` caps a partial reversal (None = full).
pub fn plan_reversal(
    allocations: &[(String, i64)],
    units: Option<i64>,
) -> Vec<(String, i64)> {
    let mut left = units.unwrap_or(i64::MAX);
    let mut plan = Vec::new();
    for (lot_id, take) in allocations.iter().rev() {
        if left <= 0 {
            break;
        }
        let restore = (*take).min(left);
        if restore > 0 {
            plan.push((lot_id.clone(), restore));
            left -= restore;
        }
    }
    plan
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    fn lot(id: &str, remaining: i64, exp: Option<i64>, seq: i64) -> LotSlice {
        LotSlice {
            id: id.into(),
            remaining,
            expires_at_ms: exp,
            created_seq: seq,
        }
    }

    #[test]
    fn consumption_earliest_expiry_first_null_last() {
        let lots = vec![
            lot("never", 100, None, 0),
            lot("late", 10, Some(2000), 1),
            lot("soon", 10, Some(1000), 2),
        ];
        assert_eq!(
            plan_consumption(&lots, 25).unwrap(),
            vec![
                ("soon".to_string(), 10),
                ("late".to_string(), 10),
                ("never".to_string(), 5),
            ]
        );
        assert!(plan_consumption(&lots, 121).is_none());
    }

    #[test]
    fn reversal_is_exact_reverse() {
        let allocations = vec![
            ("soon".to_string(), 10),
            ("late".to_string(), 10),
            ("never".to_string(), 5),
        ];
        assert_eq!(
            plan_reversal(&allocations, None),
            vec![
                ("never".to_string(), 5),
                ("late".to_string(), 10),
                ("soon".to_string(), 10),
            ]
        );
        // Partial reversal restores longest-lived first.
        assert_eq!(
            plan_reversal(&allocations, Some(12)),
            vec![("never".to_string(), 5), ("late".to_string(), 7)]
        );
    }
}
