//! Courier settlement source seam — pure port of
//! `apps/backend/src/business-analytics/settlement-source.ts` (§2.10.4, D11).
//!
//! COD collection is unknowable without a settlement document. This module
//! ships the same two shapes as TS:
//!   - the honest `unavailable` default when no finalized courier
//!     settlement row backs an order, and
//!   - `actual_cod_settlement`, the authoritative figures once a finalized
//!     Courier Settlement invoice exists.
//!
//! Analytics reads COD collection through this interface; wiring a real
//! settlement changes the figures, never the metric definition.

use crate::metric::NO_COURIER_SETTLEMENT_SOURCE;
use crate::money::round2;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CollectionKind {
    Online,
    Cod,
    Unknown,
}

/// COD iff the order was placed cash-on-delivery. NULL/anything else that
/// is not an explicit online option is 'unknown' — never guessed online
/// (D11-strict: unknown collection is unavailable, not inferred).
pub fn collection_kind_of(payment_option_type: Option<&str>) -> CollectionKind {
    match payment_option_type {
        Some("CASH_ON_DELIVERY") => CollectionKind::Cod,
        Some("FULL_PAYMENT") | Some("PARTIAL_PAYMENT") => CollectionKind::Online,
        _ => CollectionKind::Unknown,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodCollectionState {
    Unavailable,
    Actual,
    Partial,
}

/// COD collection for one order, in the exact TS shape
/// (`CodCollection | ActualCodCollection`). The `unavailable` variant
/// carries the canonical reason and null amounts; the `actual`/`partial`
/// variant carries the settlement figures.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodCollection {
    pub state: CodCollectionState,
    pub amount_collected: Option<Decimal>,
    pub amount_retained: Option<Decimal>,
    pub delivery_charge_retained: Option<Decimal>,
    pub fulfillment_margin: Option<Decimal>,
    /// Canonical reason on the unavailable variant
    /// (`no_courier_settlement_source`); `'partially settled'` on a
    /// partial actual.
    pub reason: Option<String>,
}

impl CodCollection {
    pub fn unavailable() -> Self {
        CodCollection {
            state: CodCollectionState::Unavailable,
            amount_collected: None,
            amount_retained: None,
            delivery_charge_retained: None,
            fulfillment_margin: None,
            reason: Some(NO_COURIER_SETTLEMENT_SOURCE.to_string()),
        }
    }
}

/// The frozen D11 honest default (`COD_SETTLEMENT` in metric-contract.ts).
pub fn unavailable_cod_collection() -> CodCollection {
    CodCollection::unavailable()
}

/// Pre-loaded settlement figures for one order (superseded rows excluded).
/// The loader (TS `AnalyticsFulfillmentService.loadSettlements`, still the
/// DB layer's job) sums finalized non-superseded DATA rows into this shape;
/// this struct is only the pure input to `actual_cod_settlement`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderSettlementInput {
    /// Σ effectiveCollected over finalized non-superseded DATA rows.
    pub collected: Decimal,
    /// Σ effectiveCharges.
    pub charges: Decimal,
    /// Σ effectiveNet (signed).
    pub net: Decimal,
    /// signed codPosition = expectedCod − charges − net.
    pub cod_position: Decimal,
    /// Order.shippingCharge — claimed as DCR only when fully settled.
    pub shipping_charge: Decimal,
    /// true when at least one finalized settlement row exists.
    pub has_finalized_row: bool,
}

/// Pure conversion of loaded settlement figures into the analytics shape.
/// `delivery_charge_retained` is claimed (= Order.shippingCharge) ONLY when
/// fully settled (|codPosition| ≤ 0.01); otherwise it is `None` + state
/// `partial`.
///
/// `round2` here mirrors TS `round2` exactly (see `money::round2`): on the
/// exact `Decimal` inputs the DB yields it is the identity; it only bites
/// on computed differences.
pub fn actual_cod_settlement(input: &OrderSettlementInput) -> CodCollection {
    let settled = input.cod_position.abs() <= Decimal::new(1, 2);
    let retained = round2(input.collected - input.charges);
    CodCollection {
        state: if settled {
            CodCollectionState::Actual
        } else {
            CodCollectionState::Partial
        },
        amount_collected: Some(round2(input.collected)),
        amount_retained: Some(retained),
        delivery_charge_retained: if settled {
            Some(round2(input.shipping_charge))
        } else {
            None
        },
        fulfillment_margin: if settled {
            Some(round2(input.shipping_charge - input.charges))
        } else {
            None
        },
        reason: if settled {
            None
        } else {
            Some("partially settled".to_string())
        },
    }
}

/// Look a settlement up in a pre-loaded map (the Rust spelling of TS
/// `LoadedSettlementSource`): actuals for settled orders, else the honest
/// unavailable default. Pure — the loader does the DB read.
pub fn cod_collection_for(
    order_id: &str,
    load: &std::collections::HashMap<String, OrderSettlementInput>,
) -> CodCollection {
    match load.get(order_id) {
        Some(s) if s.has_finalized_row => actual_cod_settlement(s),
        _ => CodCollection::unavailable(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rust_decimal_macros::dec;

    #[test]
    fn collection_kind_strict() {
        assert_eq!(
            collection_kind_of(Some("CASH_ON_DELIVERY")),
            CollectionKind::Cod
        );
        assert_eq!(
            collection_kind_of(Some("FULL_PAYMENT")),
            CollectionKind::Online
        );
        assert_eq!(
            collection_kind_of(Some("PARTIAL_PAYMENT")),
            CollectionKind::Online
        );
        assert_eq!(collection_kind_of(None), CollectionKind::Unknown);
        assert_eq!(
            collection_kind_of(Some("SOMETHING_ELSE")),
            CollectionKind::Unknown
        );
    }

    #[test]
    fn unavailable_is_honest_default() {
        let c = unavailable_cod_collection();
        assert_eq!(c.state, CodCollectionState::Unavailable);
        assert_eq!(c.reason.as_deref(), Some("no_courier_settlement_source"));
        assert_eq!(c.amount_collected, None);
        assert_eq!(c.amount_retained, None);
        assert_eq!(c.delivery_charge_retained, None);
        assert_eq!(c.fulfillment_margin, None);
    }

    fn settled_input() -> OrderSettlementInput {
        OrderSettlementInput {
            collected: dec!(5000),
            charges: dec!(50),
            net: dec!(4950),
            cod_position: dec!(0),
            shipping_charge: dec!(80),
            has_finalized_row: true,
        }
    }

    #[test]
    fn actual_settlement_claims_dcr_only_when_fully_settled() {
        let c = actual_cod_settlement(&settled_input());
        assert_eq!(c.state, CodCollectionState::Actual);
        assert_eq!(c.amount_collected, Some(dec!(5000)));
        assert_eq!(c.amount_retained, Some(dec!(4950)));
        assert_eq!(c.delivery_charge_retained, Some(dec!(80)));
        assert_eq!(c.fulfillment_margin, Some(dec!(30)));
        assert_eq!(c.reason, None);

        // codPosition beyond the 0.01 tolerance: collected/retained stay
        // real, but DCR and margin must NOT be claimed.
        let mut partial = settled_input();
        partial.net = dec!(4800);
        partial.cod_position = dec!(150);
        let c = actual_cod_settlement(&partial);
        assert_eq!(c.state, CodCollectionState::Partial);
        assert_eq!(c.amount_collected, Some(dec!(5000)));
        assert_eq!(c.amount_retained, Some(dec!(4950)));
        assert_eq!(c.delivery_charge_retained, None);
        assert_eq!(c.fulfillment_margin, None);
        assert_eq!(c.reason.as_deref(), Some("partially settled"));

        // Boundary: |codPosition| == 0.01 is still settled.
        let mut edge = settled_input();
        edge.cod_position = dec!(0.01);
        assert_eq!(
            actual_cod_settlement(&edge).state,
            CodCollectionState::Actual
        );
        edge.cod_position = dec!(-0.01);
        assert_eq!(
            actual_cod_settlement(&edge).state,
            CodCollectionState::Actual
        );
        edge.cod_position = dec!(0.02);
        assert_eq!(
            actual_cod_settlement(&edge).state,
            CodCollectionState::Partial
        );
    }

    #[test]
    fn load_lookup_falls_back_to_unavailable() {
        let load = std::collections::HashMap::from([("cod1".to_string(), settled_input())]);
        assert_eq!(
            cod_collection_for("cod1", &load).state,
            CodCollectionState::Actual
        );
        assert_eq!(
            cod_collection_for("other-id", &load).state,
            CodCollectionState::Unavailable
        );
        let mut no_row = settled_input();
        no_row.has_finalized_row = false;
        let load = std::collections::HashMap::from([("cod1".to_string(), no_row)]);
        assert_eq!(
            cod_collection_for("cod1", &load).state,
            CodCollectionState::Unavailable
        );
    }
}
