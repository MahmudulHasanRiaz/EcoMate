//! Booked/cash/settlement/consumption reads. Node: repo
//! `paymentsCash` + `settlementRows` + consumptions.
use rust_decimal::Decimal;
use sqlx::{AssertSqlSafe, PgConnection};
use std::collections::HashMap;
use uuid::Uuid;

use super::cohort::OrderRow;
use super::cohort_filter::{bind_filter, filter_sql};
use super::dto::{ApiError, FilterQuery};
use super::metric::round2;
use super::repo::{dec, epoch_ms, int_opt, text, ts};
use super::return_impact::received_return_value;

/// Booked lens rows: filtered orders created in range (total, createdAt).
pub async fn fetch_booked(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    q: &FilterQuery,
    start_ms: i64,
    end_ms: i64,
) -> Result<Vec<(i64, Decimal)>, ApiError> {
    let sql = format!(
        "SELECT o.total::text AS total, {} AS \"createdAtMs\" FROM \"Order\" o \
         WHERE o.tenant_id = $1::uuid AND {} \
         AND o.\"createdAt\" >= ($22::timestamptz AT TIME ZONE 'UTC') \
         AND o.\"createdAt\" <= ($23::timestamptz AT TIME ZONE 'UTC')",
        epoch_ms("o.\"createdAt\""),
        filter_sql()
    );
    let rows = bind_filter(sqlx::query(AssertSqlSafe(sql)).bind(tenant_id), q)
        .bind(ts(start_ms))
        .bind(ts(end_ms))
        .fetch_all(&mut *conn)
        .await?;
    Ok(rows
        .iter()
        .map(|r| (int_opt(r, "createdAtMs").unwrap_or(0), dec(r, "total")))
        .collect())
}

pub struct CashPayment {
    pub amount: Decimal,
    pub status: String,
    pub created_at_ms: i64,
}

/// Cash lens: PAID payments in range on filtered orders
/// (revenueWhere + paymentMethod gateway + orderPart).
pub async fn fetch_cash(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    q: &FilterQuery,
    start_ms: i64,
    end_ms: i64,
) -> Result<Vec<CashPayment>, ApiError> {
    let sql = format!(
        "SELECT pay.amount::text AS amount, pay.status::text AS status, \
         pay.\"gatewayCode\" AS \"gatewayCode\", {} AS \"createdAtMs\" \
         FROM \"Payment\" pay JOIN \"Order\" o ON o.id = pay.\"orderId\" \
         AND o.tenant_id = $1::uuid \
         WHERE pay.tenant_id = $1::uuid AND pay.status::text = 'PAID' \
         AND pay.\"createdAt\" >= ($22::timestamptz AT TIME ZONE 'UTC') \
         AND pay.\"createdAt\" <= ($23::timestamptz AT TIME ZONE 'UTC') \
         AND ($13::text IS NULL OR pay.\"gatewayCode\" = $13) AND {}",
        epoch_ms("pay.\"createdAt\""),
        filter_sql()
    );
    let rows = bind_filter(sqlx::query(AssertSqlSafe(sql)).bind(tenant_id), q)
        .bind(ts(start_ms))
        .bind(ts(end_ms))
        .fetch_all(&mut *conn)
        .await?;
    Ok(rows
        .iter()
        .map(|r| CashPayment {
            amount: dec(r, "amount"),
            status: text(r, "status").unwrap_or_default(),
            created_at_ms: int_opt(r, "createdAtMs").unwrap_or(0),
        })
        .collect())
}

/// COD settlement figures per order (finalized, non-superseded DATA
/// rows). Node fulfillment `loadSettlements` + `actualCodSettlement`.
pub struct CodSettlement {
    pub state: &'static str, // actual | partial
    pub amount_collected: Decimal,
    pub amount_retained: Decimal,
    pub delivery_charge_retained: Option<Decimal>,
    pub fulfillment_margin: Option<Decimal>,
}

const FINALIZED_STATES: [&str; 5] = [
    "ACCOUNTING_POSTED",
    "FINALIZED_PENDING_ACCOUNTING",
    "ACCOUNTING_SKIPPED_ACCOUNTING_DISABLED",
    "ADJUSTED",
    "RECONCILED",
];

pub async fn load_settlements(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    orders: &[OrderRow],
) -> Result<HashMap<String, CodSettlement>, ApiError> {
    let mut out = HashMap::new();
    if orders.is_empty() {
        return Ok(out);
    }
    let ids: Vec<String> = orders.iter().map(|o| o.id.clone()).collect();
    let rows = sqlx::query(
        "SELECT sr.\"orderId\" AS \"orderId\", \
         sr.\"effectiveCollected\"::text AS collected, \
         sr.\"effectiveCharges\"::text AS charges, \
         sr.\"effectiveNet\"::text AS net, \
         o.\"shippingCharge\"::text AS \"shippingCharge\" \
         FROM \"CourierSettlementRow\" sr \
         JOIN \"CourierSettlementInvoice\" inv ON inv.id = sr.\"invoiceId\" \
         AND inv.tenant_id = $1::uuid \
         LEFT JOIN \"Order\" o ON o.id = sr.\"orderId\" AND o.tenant_id = $1::uuid \
         WHERE sr.tenant_id = $1::uuid AND sr.\"orderId\" = ANY($2) \
         AND sr.\"rowClass\"::text = 'DATA' AND sr.\"supersededByRowId\" IS NULL \
         AND inv.state::text = ANY($3)",
    )
    .bind(tenant_id)
    .bind(&ids)
    .bind(FINALIZED_STATES.to_vec())
    .fetch_all(&mut *conn)
    .await?;
    // orderId -> (collected, charges, net, shippingCharge)
    let mut acc: HashMap<String, (Decimal, Decimal, Decimal, Decimal)> = HashMap::new();
    for r in &rows {
        let Some(order_id) = text(r, "orderId") else {
            continue;
        };
        if text(r, "shippingCharge").is_none() {
            continue; // Node skips rows without order
        }
        let entry = acc.entry(order_id).or_insert((
            Decimal::ZERO,
            Decimal::ZERO,
            Decimal::ZERO,
            dec(r, "shippingCharge"),
        ));
        entry.0 += dec(r, "collected");
        entry.1 += dec(r, "charges");
        entry.2 += dec(r, "net");
    }
    for order in orders {
        let Some((collected, charges, net, shipping_charge)) = acc.get(&order.id) else {
            continue;
        };
        // expectedCod = deriveOrderDue(total, payments, receivedReturnValue, paymentStatus)
        let mut paid = Decimal::ZERO;
        let mut credit = Decimal::ZERO;
        let mut has_qualifying = false;
        for p in &order.payments {
            if p.status != "PAID" || p.gateway_code == "courier_settlement" {
                continue;
            }
            has_qualifying = true;
            paid += p.amount;
            credit += p.applied_credit_amount.unwrap_or_default();
        }
        let returns_value = received_return_value(&order.returns, &order.return_match_items());
        let row_less_paid = order.payment_status.as_deref() == Some("PAID") && !has_qualifying;
        let due = if row_less_paid {
            Decimal::ZERO
        } else {
            (order.total - paid - credit - returns_value).max(Decimal::ZERO)
        };
        let expected = round2(due);
        let cod_position = round2(expected - *charges - *net);
        let settled = cod_position.abs() <= Decimal::new(1, 2);
        out.insert(
            order.id.clone(),
            CodSettlement {
                state: if settled { "actual" } else { "partial" },
                amount_collected: round2(*collected),
                amount_retained: round2(round2(*collected - *charges)),
                delivery_charge_retained: settled.then(|| round2(*shipping_charge)),
                fulfillment_margin: settled.then(|| round2(*shipping_charge - *charges)),
            },
        );
    }
    Ok(out)
}

/// Marketing consumptions: dated in range + undated aggregate
/// expanded to placeholder rows (Node undatedConsumptionRows).
pub async fn fetch_consumptions(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    start_ms: i64,
    end_ms: i64,
) -> Result<Vec<(Decimal, Option<i64>)>, ApiError> {
    let dated = sqlx::query(AssertSqlSafe(format!(
        "SELECT mc.\"calculatedCost\"::text AS cost, {} AS \"spendDateMs\" \
         FROM \"MarketingConsumption\" mc WHERE mc.tenant_id = $1::uuid \
         AND mc.\"spendDate\" >= ($2::timestamptz AT TIME ZONE 'UTC') \
         AND mc.\"spendDate\" <= ($3::timestamptz AT TIME ZONE 'UTC')",
        epoch_ms("mc.\"spendDate\"")
    )))
    .bind(tenant_id)
    .bind(ts(start_ms))
    .bind(ts(end_ms))
    .fetch_all(&mut *conn)
    .await?;
    let agg = sqlx::query(
        "SELECT COUNT(*)::text AS count, SUM(mc.\"calculatedCost\")::text AS total \
         FROM \"MarketingConsumption\" mc \
         WHERE mc.tenant_id = $1::uuid AND mc.\"spendDate\" IS NULL",
    )
    .bind(tenant_id)
    .fetch_one(&mut *conn)
    .await?;
    let mut out: Vec<(Decimal, Option<i64>)> = dated
        .iter()
        .map(|r| (dec(r, "cost"), int_opt(r, "spendDateMs")))
        .collect();
    let undated_count: i64 = text(&agg, "count")
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    if undated_count > 0 {
        out.push((dec(&agg, "total"), None));
        for _ in 1..undated_count {
            out.push((Decimal::ZERO, None));
        }
    }
    Ok(out)
}
