//! Refund create money cascade. Ports Node
//! `refunds/refunds-drizzle.repository.ts` createRefundTx
//! (plain / target-status / cancelToo, packets 22-B/24-E/29-A)
//! plus the Prisma-pinned targetStatusId=Cancelled leg folded
//! into the same tx (Node ran refund tx, then status+release
//! tx; observable state identical, atomicity strictly stronger)
//! and `dispatch-cancel` eligibility/apply for MANUAL,
//! PICKUP_FAILED and API outcomes. The API courier cancel push
//! (carrybee/redx/pathao) runs in the handler between prepare
//! and the write tx (Node prepare/apply split: external call
//! never inside a DB tx, failure = 503 with nothing written).
//! Post-commit legs (WS publish, analytics/COD
//! invalidation, payment-journal mirror, product-cache) are
//! resilient/log-only in Node and not reproduced — named gap,
//! same as updateStatus.
use super::dto::{ApiError, CreateRefund, js_num};
use super::repo;
use crate::returns::stock_core as core;
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{Value, json};
use sqlx::PgConnection;
use std::str::FromStr;
use uuid::Uuid;

fn bad(m: impl Into<String>) -> ApiError {
    ApiError::bad(m)
}
fn dec(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap_or(Decimal::ZERO)
}
/// Node moneyToString: exact decimal, trailing zeros stripped.
fn money_str(d: Decimal) -> String {
    d.normalize().to_string()
}
fn round_money(d: Decimal) -> Decimal {
    d.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
}

pub(super) struct Guards {
    amount: Decimal,
    display_id: Option<String>,
    order_total: Decimal,
    target: Option<(String, bool)>, // (status id, is Cancelled)
    gateway_code: String,
    account_id: Option<String>,
}

async fn outstanding(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
) -> Result<Decimal, ApiError> {
    let paid: (String,) = sqlx::query_as(
        r#"SELECT COALESCE(SUM(amount),0)::text FROM "Payment"
           WHERE tenant_id=$1::uuid AND "orderId"=$2 AND status::text='PAID'"#,
    )
    .bind(t)
    .bind(order_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let legacy: (String,) = sqlx::query_as(
        r#"SELECT COALESCE(SUM(amount),0)::text FROM "Refund"
           WHERE tenant_id=$1::uuid AND "orderId"=$2
             AND status IN ('approved','completed') AND method IS NULL"#,
    )
    .bind(t)
    .bind(order_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(dec(&paid.0) - dec(&legacy.0))
}

/// resolveCreateGuards twin (same order + messages).
async fn resolve_guards(
    conn: &mut PgConnection,
    t: Uuid,
    dto: &CreateRefund,
    amount_text: &str,
) -> Result<Guards, ApiError> {
    let amount = dec(amount_text);
    let order: Option<(Option<String>, Option<String>, String)> = sqlx::query_as(
        r#"SELECT "displayId",kind::text,total::text FROM "Order"
           WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(&dto.order_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let (display_id, kind, total) = order.ok_or_else(|| ApiError::not_found("Order not found"))?;
    let kind = kind.unwrap_or_else(|| "SALE".into());
    if kind != "SALE" {
        return Err(bad(format!(
            "Refunds can only be issued against a sale order. This order is a {kind} transaction — reverse it through its own return/exchange flow."
        )));
    }
    if dto.method.trim().is_empty() {
        return Err(bad(
            "Refund method is required — where the money went back (e.g. bkash, cash).",
        ));
    }
    if dto.reason.trim().is_empty() {
        return Err(bad(
            "Refund reason is required — it is recorded on the ledger row.",
        ));
    }
    let mut target = None;
    if let Some(target_id) = dto.target_status_id.as_deref().filter(|s| !s.is_empty())
        && !dto.cancel_too
    {
        let st: Option<(String,)> = sqlx::query_as(
            r#"SELECT name FROM "OrderStatus"
               WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(target_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        let name = st.ok_or_else(|| bad("Invalid target status"))?.0;
        target = Some((target_id.to_string(), name == "Cancelled"));
    }
    let gateway_code = dto
        .gateway_code
        .clone()
        .filter(|g| !g.is_empty())
        .unwrap_or_else(|| dto.method.clone());
    if gateway_code.trim().is_empty() {
        return Err(bad("Payment gateway is required"));
    }
    let gw: Option<(Option<String>,)> = sqlx::query_as(
        r#"SELECT "accountId" FROM "PaymentGateway"
           WHERE tenant_id=$1::uuid AND code=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(&gateway_code)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let gw = gw.ok_or_else(|| {
        bad(format!(
            "Unknown payment gateway \"{gateway_code}\". Configure it in Settings → Payment Gateways."
        ))
    })?;
    let mut account_id = gw.0;
    if let Some(acc_id) = dto.account_id.as_deref().filter(|s| !s.is_empty()) {
        let acc: Option<(String, String, bool, bool)> = sqlx::query_as(
            r#"SELECT name,type::text,"isGroup","isActive" FROM "Account"
               WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(acc_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        let (name, ty, is_group, is_active) =
            acc.ok_or_else(|| ApiError::not_found(format!("Account {acc_id} not found")))?;
        if ty != "asset" || is_group || !is_active {
            return Err(bad(format!(
                "Account \"{name}\" is not an active, non-group Asset account (Cash/Bank)"
            )));
        }
        account_id = Some(acc_id.to_string());
    }
    let paid: (String,) = sqlx::query_as(
        r#"SELECT COALESCE(SUM(amount),0)::text FROM "Payment"
           WHERE tenant_id=$1::uuid AND "orderId"=$2 AND status::text='PAID'"#,
    )
    .bind(t)
    .bind(&dto.order_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    if dec(&paid.0) <= Decimal::ZERO {
        return Err(bad(
            "This order has no completed payment, so there is nothing to refund.",
        ));
    }
    let out = outstanding(conn, t, &dto.order_id).await?;
    if amount > out {
        return Err(bad(format!(
            "Refund amount ({}) exceeds the amount actually paid less prior refunds (outstanding refundable: {})",
            js_num(dto.amount),
            money_str(out)
        )));
    }
    if dto.cancel_too && amount < out {
        return Err(bad(format!(
            "Refund with cancel requires a FULL refund: {} would still be outstanding after this partial refund of {}. Refund the full outstanding balance to cancel atomically.",
            money_str(out - amount),
            js_num(dto.amount)
        )));
    }
    Ok(Guards {
        amount,
        display_id,
        order_total: dec(&total),
        target,
        gateway_code,
        account_id,
    })
}

// ------------------------------------------------ dispatch cancel plan

#[derive(Debug, Clone)]
pub(super) struct DispatchOutcome {
    pub(super) dispatch_id: String,
    pub(super) courier: String,
    pub(super) reference: Option<String>,
    pickup_failed: bool,
    warning: Option<String>,
    /// API mode: handler pushes the courier cancel and fills
    /// `response` before the write tx; None response at apply
    /// time is a bug and fails closed (never fake local cancel).
    pub(super) api: bool,
    pub(super) response: Option<Value>,
}

pub(super) fn courier_label(courier: &str) -> &str {
    match courier {
        "pathao" => "Pathao",
        "steadfast" => "Steadfast",
        "redx" => "RedX",
        "carrybee" => "Carrybee",
        other => other,
    }
}

/// evaluateDispatchCancelEligibility (pure twin).
/// Returns (eligible, blocked_reason, manual_panel, warning, api_push).
pub(super) fn eligibility(
    courier: &str,
    status: &str,
    picked_up: bool,
    handed_over: bool,
    delivered: bool,
    collected_at_iso: Option<&str>,
) -> (bool, Option<String>, bool, Option<String>, bool) {
    let label = courier_label(courier);
    let pre_pickup = matches!(status, "DISPATCHED" | "PICKUP_FAILED");
    if !pre_pickup || picked_up || handed_over || delivered {
        let when = collected_at_iso
            .map(|c| format!(" on {}", format_collected_at(c)))
            .unwrap_or_default();
        return (
            false,
            Some(format!(
                "Parcel already picked up by {label}{when} — a dispatched order can no longer be cancelled once the courier has the parcel."
            )),
            false,
            None,
            false,
        );
    }
    match courier {
        "carrybee" | "redx" | "pathao" => (true, None, false, None, true),
        "steadfast" => (
            true,
            None,
            true,
            Some(
                "This booking cannot be cancelled from here. Cancelling will mark the dispatch cancelled in EcoMate; you MUST also cancel the booking in the Steadfast panel."
                    .into(),
            ),
            false,
        ),
        _ => (
            false,
            Some(format!(
                "{label} bookings cannot be cancelled from here — cancel the booking in the {label} panel first, then cancel the order."
            )),
            false,
            None,
            false,
        ),
    }
}

/// en-GB "21 Oct 2026, 10:30" in Asia/Dhaka (dispatch/logic precedent).
pub(super) fn format_collected_at(iso: &str) -> String {
    let Some(parsed) =
        time::OffsetDateTime::parse(iso, &time::format_description::well_known::Rfc3339).ok()
    else {
        return String::new();
    };
    let dhaka = parsed + time::Duration::hours(6);
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    format!(
        "{} {} {}, {:02}:{:02}",
        dhaka.day(),
        MONTHS[(dhaka.month() as usize - 1).min(11)],
        dhaka.year(),
        dhaka.hour(),
        dhaka.minute()
    )
}

/// assertCancelTooPrechecks + DispatchCancelService.prepare
/// evaluation. API outcomes are returned unpushed; the handler
/// pushes each courier cancel before the write tx.
pub(super) async fn prepare_cancel_too(
    conn: &mut PgConnection,
    t: Uuid,
    dto: &CreateRefund,
    amount_text: &str,
) -> Result<Vec<DispatchOutcome>, ApiError> {
    resolve_guards(conn, t, dto, amount_text).await?;
    #[allow(clippy::type_complexity)]
    let rows: Vec<(
        String,
        String,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    )> = sqlx::query_as(
        r#"SELECT id,courier::text,status::text,"consignmentId","trackingCode",
             CASE WHEN "pickedUpAt" IS NULL THEN NULL ELSE
               to_char("pickedUpAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
             CASE WHEN "handedOverAt" IS NULL THEN NULL ELSE
               to_char("handedOverAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
             CASE WHEN "deliveredAt" IS NULL THEN NULL ELSE
               to_char("deliveredAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
             CASE WHEN "courierStatusAt" IS NULL THEN NULL ELSE
               to_char("courierStatusAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END
           FROM "Dispatch"
           WHERE tenant_id=$1::uuid AND "orderId"=$2 AND status::text<>'CANCELLED'
           ORDER BY "createdAt" ASC, id ASC"#,
    )
    .bind(t)
    .bind(&dto.order_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let mut outcomes = Vec::new();
    for (id, courier, status, consignment, tracking, picked, handed, delivered, courier_at) in rows
    {
        let collected = picked
            .clone()
            .or_else(|| handed.clone())
            .or_else(|| delivered.clone())
            .or(courier_at);
        let (eligible, reason, manual, warning, api_push) = eligibility(
            &courier,
            &status,
            picked.is_some(),
            handed.is_some(),
            delivered.is_some(),
            collected.as_deref(),
        );
        if !eligible {
            return Err(bad(
                reason.unwrap_or_else(|| "Dispatch cannot be cancelled".into())
            ));
        }
        let reference = consignment.filter(|s| !s.is_empty()).or(tracking);
        if status == "PICKUP_FAILED" {
            outcomes.push(DispatchOutcome {
                dispatch_id: id,
                courier,
                reference,
                pickup_failed: true,
                warning: None,
                api: false,
                response: None,
            });
        } else if manual {
            outcomes.push(DispatchOutcome {
                dispatch_id: id,
                courier,
                reference,
                pickup_failed: false,
                warning,
                api: false,
                response: None,
            });
        } else if api_push {
            // Node pushCourierCancel: no reference -> 400 first.
            let label = courier_label(&courier);
            if reference.as_deref().is_none_or(|r| r.is_empty()) {
                return Err(bad(format!(
                    "The {label} dispatch has no consignment/tracking id yet — the booking cannot be cancelled with the courier."
                )));
            }
            outcomes.push(DispatchOutcome {
                dispatch_id: id,
                courier,
                reference,
                pickup_failed: false,
                warning: None,
                api: true,
                response: None,
            });
        }
    }
    Ok(outcomes)
}

/// DispatchCancelService.apply (in caller tx): MANUAL +
/// PICKUP_FAILED + API outcomes, Node timeline notes verbatim.
async fn apply_dispatch_outcomes(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
    outcomes: &[DispatchOutcome],
    actor: &str,
) -> Result<(), ApiError> {
    if outcomes.is_empty() {
        return Ok(());
    }
    let at = core::now_iso();
    let mut entries: Vec<Value> = Vec::new();
    for o in outcomes {
        let label = courier_label(&o.courier);
        // MANUAL with nothing owed auto-confirms; API never does.
        let auto_confirmed = !o.api && (o.reference.is_none() || o.pickup_failed);
        if o.api && o.response.is_none() {
            return Err(ApiError::not_implemented(format!(
                "refunds cancelToo courier cancel push for {label} was not pushed; nothing was written"
            )));
        }
        let mode = if o.api { "API" } else { "MANUAL" };
        let response = if o.api {
            o.response.clone().unwrap_or(Value::Null)
        } else if o.pickup_failed {
            json!({"pickupFailed": true, "note": "Pickup already failed at the courier — the booking is treated as already cancelled; no courier cancel was pushed and no panel cancellation is owed."})
        } else {
            json!({"manual": true, "warning": o.warning})
        };
        sqlx::query(
            r#"UPDATE "Dispatch" d SET status='CANCELLED',
                 "courierCancelRef"=$3,
                 "courierCancelAt"=(now() AT TIME ZONE 'UTC'),
                 "courierCancelMode"=$7::"CourierCancelMode",
                 "courierCancelResponse"=$4::jsonb,
                 "panelCancelConfirmedAt"=CASE WHEN $5
                   THEN (now() AT TIME ZONE 'UTC')
                   ELSE d."panelCancelConfirmedAt" END,
                 "panelCancelConfirmedBy"=CASE WHEN $5 THEN $6
                   ELSE d."panelCancelConfirmedBy" END,
                 "updatedAt"=(now() AT TIME ZONE 'UTC')
               WHERE d.tenant_id=$1::uuid AND d.id=$2
                 AND d.status::text<>'CANCELLED'"#,
        )
        .bind(t)
        .bind(&o.dispatch_id)
        .bind(&o.reference)
        .bind(response.to_string())
        .bind(auto_confirmed)
        .bind(actor)
        .bind(mode)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        if o.api {
            entries.push(json!({
                "type": "dispatch.cancelled", "visibility": "private",
                "timestamp": at,
                "note": format!("Dispatch cancelled with {label} (booking {}) — the courier booking was cancelled as part of the order cancellation.", o.reference.as_deref().unwrap_or_default()),
                "performedBy": actor, "courier": o.courier,
                "dispatchId": o.dispatch_id, "courierReference": o.reference,
                "courierCancelMode": "API", "panelCancelPending": false
            }));
        } else if o.pickup_failed {
            entries.push(json!({
                "type": "dispatch.cancelled", "visibility": "private",
                "timestamp": at,
                "note": format!("Dispatch marked cancelled in EcoMate. The {label} pickup had already failed, so the booking was already dead at the courier — no courier cancel was pushed and no panel cancellation is owed."),
                "performedBy": actor, "courier": o.courier,
                "dispatchId": o.dispatch_id, "courierReference": o.reference,
                "courierCancelMode": "MANUAL", "panelCancelPending": false
            }));
        } else if let Some(reference) = &o.reference {
            entries.push(json!({
                "type": "dispatch.cancelled", "visibility": "private",
                "timestamp": at,
                "note": format!("Dispatch marked cancelled in EcoMate only. The {label} booking {reference} is still active — it MUST be cancelled in the {label} panel. Panel cancellation owed by {actor} since {}.", format_collected_at(&at)),
                "performedBy": actor, "courier": o.courier,
                "dispatchId": o.dispatch_id, "courierReference": reference,
                "courierCancelMode": "MANUAL", "panelCancelPending": true,
                "panelCancelOwedBy": actor, "panelCancelOwedAt": at
            }));
        } else {
            entries.push(json!({
                "type": "dispatch.cancelled", "visibility": "private",
                "timestamp": at,
                "note": format!("Dispatch marked cancelled in EcoMate. No {label} booking reference was recorded, so no panel cancellation is owed."),
                "performedBy": actor, "courier": o.courier,
                "dispatchId": o.dispatch_id,
                "courierCancelMode": "MANUAL", "panelCancelPending": false
            }));
        }
    }
    core::append_timeline(conn, t, order_id, &entries)
        .await
        .map_err(ApiError)
}

// ------------------------------------------------------------ allocations

struct Alloc {
    payment_id: String,
    amount: Decimal,
    gateway_code: Option<String>,
    account_id: Option<String>,
    account: Option<String>,
}

async fn resolve_allocations(
    conn: &mut PgConnection,
    t: Uuid,
    dto: &CreateRefund,
    amount: Decimal,
    explicit_ids: &[String],
) -> Result<Vec<Alloc>, ApiError> {
    #[allow(clippy::type_complexity)]
    let rows: Vec<(
        String,
        String,
        String,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
    )> = sqlx::query_as(
        r#"SELECT id,"orderId",status::text,amount::text,"gatewayCode",
             "accountId",account FROM "Payment"
           WHERE tenant_id=$1::uuid AND id = ANY($2)"#,
    )
    .bind(t)
    .bind(explicit_ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    if rows.len() != explicit_ids.len() {
        return Err(bad("One or more source payments were not found."));
    }
    let mut remainders: Vec<Decimal> = Vec::new();
    let mut total_remainder = Decimal::ZERO;
    for id in explicit_ids {
        let row = rows
            .iter()
            .find(|r| &r.0 == id)
            .ok_or_else(|| bad("One or more source payments were not found."))?;
        if row.1 != dto.order_id {
            return Err(bad("All source payments must belong to the same order."));
        }
        if row.2 != "PAID" {
            return Err(bad(
                "pending rows must be approved or failed first — only PAID payment rows can be refunded.",
            ));
        }
        let agg: (String,) = sqlx::query_as(
            r#"SELECT COALESCE(SUM(amount),0)::text FROM "Refund"
               WHERE tenant_id=$1::uuid AND "sourcePaymentId"=$2
                 AND status IN ('pending','approved','completed')"#,
        )
        .bind(t)
        .bind(id)
        .fetch_one(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        let remainder = dec(&row.3) - dec(&agg.0);
        remainders.push(remainder);
        total_remainder += remainder;
    }
    if amount > total_remainder {
        return Err(bad(format!(
            "Refund amount ({}) exceeds the remaining refundable amount for the selected payment rows (remainder: {}).",
            js_num(dto.amount),
            money_str(total_remainder)
        )));
    }
    let mut allocations = Vec::new();
    let mut remaining = amount;
    for (i, id) in explicit_ids.iter().enumerate() {
        if remaining <= Decimal::ZERO {
            break;
        }
        let cap = remainders[i];
        let take = cap.min(remaining);
        if take > Decimal::ZERO {
            let src = rows
                .iter()
                .find(|r| &r.0 == id)
                .ok_or_else(|| bad("One or more source payments were not found."))?;
            allocations.push(Alloc {
                payment_id: id.clone(),
                amount: take,
                gateway_code: src.4.clone(),
                account_id: src.5.clone(),
                account: src.6.clone(),
            });
            remaining -= take;
        }
    }
    Ok(allocations)
}

// ----------------------------------------------------------------- create

/// createRefundTx. `plan` is Some only for cancelToo (prepared
/// outcomes, possibly empty). Returns refund object, or array for
/// bulk allocations (Node isBulk shape).
pub(super) async fn create_refund(
    conn: &mut PgConnection,
    t: Uuid,
    dto: &CreateRefund,
    amount_text: &str,
    recorded_by: &str,
    actor_email: Option<&str>,
    plan: Option<&[DispatchOutcome]>,
) -> Result<Value, ApiError> {
    let g = resolve_guards(conn, t, dto, amount_text).await?;

    if !dto.cancel_too || plan.is_none() {
        let dispatch: Option<(String,)> = sqlx::query_as(
            r#"SELECT status::text FROM "Dispatch"
               WHERE tenant_id=$1::uuid AND "orderId"=$2
                 AND status::text<>'CANCELLED' LIMIT 1"#,
        )
        .bind(t)
        .bind(&dto.order_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        if let Some((ds,)) = dispatch {
            return Err(bad(format!(
                "Cannot process refund while order has active dispatch ({ds}). Please cancel the dispatch first."
            )));
        }
    }

    let explicit_ids: Option<Vec<String>> =
        match dto.source_payment_ids.as_ref().filter(|v| !v.is_empty()) {
            Some(ids) => {
                let mut seen: Vec<String> = Vec::new();
                for id in ids {
                    if !seen.contains(id) {
                        seen.push(id.clone());
                    }
                }
                Some(seen)
            }
            None => dto.source_payment_id.clone().map(|id| vec![id]),
        };
    let mut allocations: Option<Vec<Alloc>> = match &explicit_ids {
        Some(ids) => Some(resolve_allocations(conn, t, dto, g.amount, ids).await?),
        None => None,
    };

    let mut source_payment_id = dto.source_payment_id.clone();
    if source_payment_id.is_none() && allocations.is_none() {
        let consumed: Vec<(String,)> = sqlx::query_as(
            r#"SELECT "sourcePaymentId" FROM "Refund"
               WHERE tenant_id=$1::uuid AND "orderId"=$2
                 AND status='completed' AND "sourcePaymentId" IS NOT NULL"#,
        )
        .bind(t)
        .bind(&dto.order_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        let candidate: Option<(String,)> = sqlx::query_as(
            r#"SELECT id FROM "Payment"
               WHERE tenant_id=$1::uuid AND "orderId"=$2 AND status::text='PAID'
               ORDER BY "createdAt" ASC, id ASC LIMIT 1"#,
        )
        .bind(t)
        .bind(&dto.order_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        source_payment_id = candidate
            .map(|r| r.0)
            .filter(|id| !consumed.iter().any(|c| &c.0 == id));
    }
    let mut single_source: Option<(Option<String>, Option<String>, Option<String>)> = None;
    if allocations.is_none()
        && let Some(pin) = &source_payment_id
    {
        single_source = sqlx::query_as(
            r#"SELECT "gatewayCode","accountId",account FROM "Payment"
               WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(pin)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    }

    // Race guard: order lock, caps re-applied under lock.
    let locked: Option<(Value,)> = sqlx::query_as(
        r#"SELECT COALESCE(timeline,'[]'::jsonb) FROM "Order"
           WHERE tenant_id=$1::uuid AND id=$2 FOR UPDATE"#,
    )
    .bind(t)
    .bind(&dto.order_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let timeline = locked
        .ok_or_else(|| ApiError::not_found("Order not found"))?
        .0;
    let out_now = outstanding(conn, t, &dto.order_id).await?;
    if g.amount > out_now {
        return Err(bad(format!(
            "Refund amount ({}) exceeds the amount actually paid less prior refunds (outstanding refundable: {})",
            js_num(dto.amount),
            money_str(out_now)
        )));
    }
    if dto.cancel_too && g.amount < out_now {
        return Err(bad(format!(
            "Refund with cancel requires a FULL refund: {} would still be outstanding after this partial refund of {}. Refund the full outstanding balance to cancel atomically.",
            money_str(out_now - g.amount),
            js_num(dto.amount)
        )));
    }
    if dto.cancel_too
        && let Some(outcomes) = plan
    {
        let ids: Vec<String> = outcomes.iter().map(|o| o.dispatch_id.clone()).collect();
        let stray: Option<(String,)> = sqlx::query_as(
            r#"SELECT status::text FROM "Dispatch"
               WHERE tenant_id=$1::uuid AND "orderId"=$2
                 AND status::text<>'CANCELLED' AND id <> ALL($3) LIMIT 1"#,
        )
        .bind(t)
        .bind(&dto.order_id)
        .bind(&ids)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        if let Some((ds,)) = stray {
            return Err(bad(format!(
                "Cannot process refund while order has active dispatch ({ds}). Please cancel the dispatch first."
            )));
        }
    }
    if let Some(ids) = &explicit_ids {
        allocations = Some(resolve_allocations(conn, t, dto, g.amount, ids).await?);
    }

    let is_bulk = allocations.as_ref().is_some_and(|a| a.len() > 1);
    let at = core::now_iso();
    let actor = actor_email.filter(|e| !e.is_empty()).unwrap_or("system");
    let mut created: Vec<Value> = Vec::new();
    let mut entries: Vec<Value> = Vec::new();
    let mut mirrors: Vec<(String, Option<String>)> = Vec::new();

    // (slice amount, pin, source gateway/account/method)
    #[allow(clippy::type_complexity)]
    let slices: Vec<(
        Decimal,
        Option<String>,
        Option<(Option<String>, Option<String>, Option<String>)>,
    )> = match &allocations {
        Some(allocs) if !allocs.is_empty() => allocs
            .iter()
            .map(|a| {
                (
                    a.amount,
                    Some(a.payment_id.clone()),
                    Some((
                        a.gateway_code.clone(),
                        a.account_id.clone(),
                        a.account.clone(),
                    )),
                )
            })
            .collect(),
        _ => vec![(g.amount, source_payment_id.clone(), single_source.clone())],
    };

    for (slice_amount, pin, source) in &slices {
        let (src_gw, src_acc, src_method) = match source {
            Some((a, b, c)) => (a.clone(), b.clone(), c.clone()),
            None => (None, None, None),
        };
        let slice_gateway = src_gw
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| g.gateway_code.clone());
        let slice_account = src_acc.or_else(|| g.account_id.clone());
        let slice_method = src_method
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| dto.method.clone());
        let persisted = money_str(round_money(*slice_amount));
        let refund_row: (String,) = sqlx::query_as(
            r#"INSERT INTO "Refund"
                 (tenant_id,id,"orderId",amount,reason,status,notes,method,
                  "exchangeOrderId","sourcePaymentId","createdAt","updatedAt")
               VALUES ($1::uuid,gen_random_uuid(),$2,$3::numeric,$4,'pending',
                       $5,$6,$7,$8,(now() AT TIME ZONE 'UTC'),
                       (now() AT TIME ZONE 'UTC'))
               RETURNING id"#,
        )
        .bind(t)
        .bind(&dto.order_id)
        .bind(&persisted)
        .bind(&dto.reason)
        .bind(&dto.notes)
        .bind(&slice_method)
        .bind(&dto.exchange_order_id)
        .bind(pin)
        .fetch_one(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        let staff = format!("staff:{recorded_by}");
        let payment_row: (String,) = sqlx::query_as(
            r#"INSERT INTO "Payment"
                 (tenant_id,id,"orderId","gatewayCode","accountId",amount,
                  account,status,notes,"recordedBy","submittedBy",
                  "recordedAt","createdAt")
               VALUES ($1::uuid,gen_random_uuid(),$2,$3,$4,$5::numeric,$6,
                       'PAID'::"PaymentStatus",$7,$8,$8,
                       ($9::timestamptz AT TIME ZONE 'UTC'),
                       (now() AT TIME ZONE 'UTC'))
               RETURNING id"#,
        )
        .bind(t)
        .bind(&dto.order_id)
        .bind(&slice_gateway)
        .bind(&slice_account)
        .bind(money_str(-round_money(*slice_amount)))
        .bind(&slice_method)
        .bind(&dto.reason)
        .bind(&staff)
        .bind(&at)
        .fetch_one(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        mirrors.push((payment_row.0, pin.clone()));
        let mut entry = json!({
            "type": "refund",
            "amount": persisted.parse::<f64>().unwrap_or(0.0),
            "method": slice_method,
            "reason": dto.reason,
            "timestamp": at,
            "performedBy": actor
        });
        if let Some(pin) = pin {
            entry["sourcePaymentId"] = json!(pin);
        }
        entries.push(entry);
        let row = repo::one(conn, t, &refund_row.0)
            .await?
            .ok_or_else(ApiError::internal)?;
        created.push(row);
    }
    let _ = &g.display_id; // order.displayId rides repo::one join.

    let mut current: Vec<Value> = timeline.as_array().cloned().unwrap_or_default();
    if dto.cancel_too {
        let cancelled: Option<(String,)> = sqlx::query_as(
            r#"SELECT id FROM "OrderStatus"
               WHERE tenant_id=$1::uuid AND name='Cancelled'
               ORDER BY "createdAt" ASC, id ASC LIMIT 1"#,
        )
        .bind(t)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        let cancelled_id = cancelled
            .ok_or_else(|| bad("Cancelled status not configured"))?
            .0;
        current.extend(entries);
        current.push(json!({
            "status": "Cancelled", "timestamp": at,
            "note": format!("Cancelled atomically with refund ({})", dto.reason),
            "performedBy": actor
        }));
        sqlx::query(
            r#"UPDATE "Order" SET timeline=$3::jsonb,"statusId"=$4,
                 "paymentStatus"='REFUNDED'::"PaymentStatus",
                 "updatedAt"=(now() AT TIME ZONE 'UTC')
               WHERE tenant_id=$1::uuid AND id=$2"#,
        )
        .bind(t)
        .bind(&dto.order_id)
        .bind(Value::Array(current).to_string())
        .bind(&cancelled_id)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        core::restore_for_order(conn, t, &dto.order_id, "cancel", Some(recorded_by))
            .await
            .map_err(ApiError)?;
        if let Some(outcomes) = plan {
            apply_dispatch_outcomes(conn, t, &dto.order_id, outcomes, recorded_by).await?;
        }
    } else if let Some((target_id, is_cancelled)) = &g.target {
        current.extend(entries);
        let agg: (String,) = sqlx::query_as(
            r#"SELECT COALESCE(SUM(amount),0)::text FROM "Refund"
               WHERE tenant_id=$1::uuid AND "orderId"=$2
                 AND status IN ('completed','approved')"#,
        )
        .bind(t)
        .bind(&dto.order_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        let is_full = dec(&agg.0) >= g.order_total;
        sqlx::query(
            r#"UPDATE "Order" SET timeline=$3::jsonb,"statusId"=$4,
                 "paymentStatus"=$5::"PaymentStatus",
                 "updatedAt"=(now() AT TIME ZONE 'UTC')
               WHERE tenant_id=$1::uuid AND id=$2"#,
        )
        .bind(t)
        .bind(&dto.order_id)
        .bind(Value::Array(current).to_string())
        .bind(target_id)
        .bind(if is_full {
            "REFUNDED"
        } else {
            "PARTIAL_REFUNDED"
        })
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        if *is_cancelled {
            core::restore_for_order(conn, t, &dto.order_id, "cancel", Some(recorded_by))
                .await
                .map_err(ApiError)?;
        }
    } else {
        current.extend(entries);
        sqlx::query(
            r#"UPDATE "Order" SET timeline=$3::jsonb,
                 "updatedAt"=(now() AT TIME ZONE 'UTC')
               WHERE tenant_id=$1::uuid AND id=$2"#,
        )
        .bind(t)
        .bind(&dto.order_id)
        .bind(Value::Array(current).to_string())
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    }

    // Post-commit legs not reproduced (named gap): WS publish,
    // analytics + COD-alert invalidation, payment-journal mirror
    // per slice, product-cache invalidation. Node runs them
    // resilient/log-only after commit.
    tracing::warn!(
        mirrors = mirrors.len(),
        "refund created; post-commit journal/WS/analytics legs not ported"
    );

    if is_bulk {
        Ok(Value::Array(created))
    } else {
        Ok(created.into_iter().next().unwrap_or(Value::Null))
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn money_formatting() {
        assert_eq!(money_str(dec("300.00")), "300");
        assert_eq!(money_str(dec("0.10")), "0.1");
        assert_eq!(money_str(round_money(dec("10.005"))), "10.01");
        assert_eq!(money_str(-round_money(dec("10.5"))), "-10.5");
    }

    #[test]
    fn eligibility_matrix() {
        // Pre-pickup API courier: eligible, needs push.
        let e = eligibility("pathao", "DISPATCHED", false, false, false, None);
        assert!(e.0 && e.4 && !e.2);
        // Steadfast: manual panel.
        let e = eligibility("steadfast", "DISPATCHED", false, false, false, None);
        assert!(e.0 && e.2 && e.3.is_some());
        // Picked up: blocked with collected date.
        let e = eligibility(
            "steadfast",
            "DISPATCHED",
            true,
            false,
            false,
            Some("2026-10-21T04:30:00.000Z"),
        );
        assert!(!e.0);
        assert!(e.1.unwrap().contains("21 Oct 2026, 10:30"));
        // Post-pickup status blocked even without timestamps.
        let e = eligibility("redx", "IN_TRANSIT", false, false, false, None);
        assert!(!e.0);
        // Unknown courier fails closed.
        let e = eligibility("unknownco", "DISPATCHED", false, false, false, None);
        assert!(!e.0 && e.1.unwrap().contains("panel first"));
        // PICKUP_FAILED pre-pickup eligible.
        let e = eligibility("carrybee", "PICKUP_FAILED", false, false, false, None);
        assert!(e.0);
    }
}
