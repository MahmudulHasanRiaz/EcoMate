//! Invoice operator ops (console cycle 2/3): over-credit server
//! reject, record payment, void, delete-draft, and the derived
//! CREDITED effective status (the DB enum has no CREDITED value;
//! a fully credit-settled invoice stays PAID in storage so paid
//! effects/subscription extension keep working, and surfaces
//! `effectiveStatus: "CREDITED"` for display/gating).

use super::*;

/// Pure credit validation: an applied credit note may never
/// exceed the invoice's remaining balance (total - paid - prior
/// credit). Returns remaining after this note.
pub fn validate_applied_credit(
    amount_poisha: i128,
    total_poisha: i128,
    paid_poisha: i128,
    prior_credit_poisha: i128,
) -> Result<i128, String> {
    if amount_poisha <= 0 {
        return Err("Credit amount must be greater than zero".to_string());
    }
    let remaining = total_poisha - paid_poisha - prior_credit_poisha;
    if remaining <= 0 {
        return Err("This invoice has no remaining balance to apply credit to".to_string());
    }
    if amount_poisha > remaining {
        return Err(format!(
            "Credit amount {} exceeds the invoice remaining balance {}",
            fmt_poisha(amount_poisha),
            fmt_poisha(remaining)
        ));
    }
    Ok(remaining - amount_poisha)
}

/// Pure payment validation: recorded payment may not exceed the
/// remaining balance (overpayment belongs in a credit note).
pub fn validate_recorded_payment(
    amount_poisha: i128,
    remaining_poisha: i128,
) -> Result<i128, String> {
    if amount_poisha <= 0 {
        return Err("Payment amount must be greater than zero".to_string());
    }
    if remaining_poisha <= 0 {
        return Err("This invoice has no remaining balance".to_string());
    }
    if amount_poisha > remaining_poisha {
        return Err(format!(
            "Payment amount {} exceeds the invoice remaining balance {}",
            fmt_poisha(amount_poisha),
            fmt_poisha(remaining_poisha)
        ));
    }
    Ok(remaining_poisha - amount_poisha)
}

/// Derived display status. CREDITED = settled entirely by credit
/// notes (no cash paid); VOID/DRAFT/OPEN/PAID pass through.
pub fn effective_status(
    status: &str,
    total_poisha: i128,
    paid_poisha: i128,
    credit_poisha: i128,
) -> &'static str {
    match status {
        "VOID" => "VOID",
        "DRAFT" => "DRAFT",
        "UNCOLLECTIBLE" => "UNCOLLECTIBLE",
        _ if total_poisha > 0 && paid_poisha == 0 && credit_poisha >= total_poisha => "CREDITED",
        "PAID" => "PAID",
        _ => "OPEN",
    }
}

/// Which operator transitions are legal from a stored status.
/// void: DRAFT/OPEN with no payments and no applied credit.
/// delete: DRAFT only, same no-money guard (checked in SQL leg).
pub fn can_void(status: &str, paid_poisha: i128, credit_poisha: i128) -> Result<(), String> {
    match status {
        "DRAFT" | "OPEN" => {}
        "VOID" => return Err("This invoice is already void".to_string()),
        "PAID" => {
            return Err("A paid invoice cannot be voided; issue a credit note instead".to_string());
        }
        other => return Err(format!("A {other} invoice cannot be voided")),
    }
    if paid_poisha > 0 || credit_poisha > 0 {
        return Err(
            "This invoice already has payments or applied credit and cannot be voided".to_string(),
        );
    }
    Ok(())
}

/// Applied credit may only settle an OPEN invoice. DRAFT must be
/// issued first (same rule as record-payment): crediting a draft
/// would strand it — settle only transitions OPEN -> PAID, while
/// void/delete/payment all reject once credit exists.
pub fn can_apply_credit(status: &str) -> Result<(), String> {
    match status {
        "OPEN" => Ok(()),
        "DRAFT" => Err("Issue this draft invoice before applying credit".to_string()),
        "PAID" => {
            Err("This invoice is already paid; issue an open credit note instead".to_string())
        }
        "VOID" => Err("This invoice is void".to_string()),
        _ => Err("Credit cannot be applied to this invoice".to_string()),
    }
}

/// Proof approval may settle OPEN, or PAID (whole amount becomes
/// overpayment credit — existing Node behaviour). VOID/DRAFT/
/// UNCOLLECTIBLE must never take a payment row.
pub fn can_approve_proof(status: &str) -> Result<(), String> {
    match status {
        "OPEN" | "PAID" => Ok(()),
        "VOID" => Err("This invoice is void".to_string()),
        "DRAFT" => Err("Issue this draft invoice before approving a payment".to_string()),
        _ => Err("A payment cannot be approved for this invoice".to_string()),
    }
}

pub fn can_delete(status: &str, paid_poisha: i128, credit_poisha: i128) -> Result<(), String> {
    if status != "DRAFT" {
        return Err("Only a draft invoice can be deleted; void it instead".to_string());
    }
    if paid_poisha > 0 || credit_poisha > 0 {
        return Err(
            "This draft already has payments or applied credit and cannot be deleted".to_string(),
        );
    }
    Ok(())
}

async fn locked_invoice(
    conn: &mut PgConnection,
    invoice_id: &str,
) -> Result<InvoiceEffect, ApiError> {
    invoice_effect(conn, invoice_id, true)
        .await?
        .ok_or_else(|| not_found("Invoice not found"))
}

/// POST /api/billing/invoices/{id}/record-payment — operator
/// records a manual payment (cash/bank) against the remaining
/// balance; settles + paid effects exactly like proof approval.
#[allow(clippy::too_many_arguments)]
pub async fn record_payment(
    conn: &mut PgConnection,
    invoice_id: &str,
    amount_poisha: i128,
    method_id: Option<&str>,
    reference: Option<&str>,
    received_at: Option<&str>,
    actor_id: &str,
) -> Result<Value, ApiError> {
    let invoice = locked_invoice(conn, invoice_id).await?;
    match invoice.status.as_str() {
        "OPEN" => {}
        "PAID" => return Err(conflict("This invoice is already paid")),
        "VOID" => return Err(conflict("This invoice is void")),
        "DRAFT" => {
            return Err(conflict(
                "Issue this draft invoice before recording a payment",
            ));
        }
        other => {
            return Err(conflict(format!(
                "Cannot record a payment on a {other} invoice"
            )));
        }
    }
    let (total, _paid_before, credit, remaining) = invoice_balance(conn, invoice_id).await?;
    validate_recorded_payment(amount_poisha, remaining).map_err(bad)?;
    if let Some(mid) = method_id {
        let method = fetch_row(
            conn,
            "SELECT id FROM \"PaymentMethod\" WHERE id = $1 LIMIT 1",
            &vec![s(mid)],
        )
        .await?;
        if method.is_none() {
            return Err(bad("Payment method not found"));
        }
    }
    let now = received_at.map(str::to_string).unwrap_or_else(wall_now);
    let payment_id = new_id();
    fetch_row(
        conn,
        "INSERT INTO \"Payment\" (\"id\",\"invoiceId\",\"tenantId\",\"methodId\",\"proofId\",\
         \"amount\",\"currency\",\"reference\",\"receivedAt\",\"recordedBy\",\"createdAt\") \
         VALUES ($1,$2,$3::uuid,$4,NULL,$5::numeric,$6,$7,$8::timestamp,$9,$8::timestamp) \
         RETURNING id",
        &vec![
            s(&payment_id),
            s(invoice_id),
            s(&invoice.tenant_id),
            method_id.map(str::to_string),
            s(&fmt_poisha(amount_poisha)),
            s(&invoice.currency),
            reference.map(str::to_string),
            s(&now),
            s(actor_id),
        ],
    )
    .await?;
    let (status, transitioned, _, paid, _) = settle_invoice(conn, invoice_id).await?;
    if status == "PAID" && transitioned {
        paid_effects(conn, &invoice, true).await?;
    }
    Ok(json!({
        "paymentId": payment_id,
        "invoiceId": invoice_id,
        "tenantId": invoice.tenant_id,
        "amount": num_poisha(amount_poisha),
        "currency": invoice.currency,
        "reference": reference,
        "receivedAt": now,
        "recordedBy": actor_id,
        "invoiceStatus": status,
        "effectiveStatus": effective_status(&status, total, paid, credit),
        "paidAmount": num_poisha(paid),
        "creditAmount": num_poisha(credit),
        "remaining": num_poisha((total - paid - credit).max(0)),
        "total": num_poisha(total),
    }))
}

/// POST /api/billing/invoices/{id}/void
pub async fn void_invoice(conn: &mut PgConnection, invoice_id: &str) -> Result<Value, ApiError> {
    let invoice = locked_invoice(conn, invoice_id).await?;
    let (total, paid, credit, _) = invoice_balance(conn, invoice_id).await?;
    can_void(&invoice.status, paid, credit).map_err(conflict)?;
    let now = wall_now();
    let claimed = fetch_row(
        conn,
        "UPDATE \"Invoice\" SET status = 'VOID'::\"InvoiceStatus\", \
         \"updatedAt\" = $2::timestamp WHERE id = $1 \
         AND status IN ('DRAFT'::\"InvoiceStatus\",'OPEN'::\"InvoiceStatus\") RETURNING id",
        &vec![s(invoice_id), s(&now)],
    )
    .await?;
    if claimed.is_none() {
        return Err(conflict(
            "This invoice changed while voiding — please retry",
        ));
    }
    Ok(json!({
        "id": invoice_id,
        "number": invoice.number,
        "tenantId": invoice.tenant_id,
        "status": "VOID",
        "effectiveStatus": "VOID",
        "total": num_poisha(total),
        "paidAmount": num_poisha(paid),
        "creditAmount": num_poisha(credit),
        "remaining": num_poisha(0),
        "voidedAt": now,
    }))
}

/// DELETE /api/billing/invoices/{id} — draft only, no money legs.
/// Lines cascade by FK in Node schema; delete lines first so the
/// op is safe either way.
pub async fn delete_invoice(conn: &mut PgConnection, invoice_id: &str) -> Result<Value, ApiError> {
    let invoice = locked_invoice(conn, invoice_id).await?;
    let (_total, paid, credit, _) = invoice_balance(conn, invoice_id).await?;
    can_delete(&invoice.status, paid, credit).map_err(conflict)?;
    fetch_row(
        conn,
        "DELETE FROM \"InvoiceLine\" WHERE \"invoiceId\" = $1 RETURNING id",
        &vec![s(invoice_id)],
    )
    .await?;
    let deleted = fetch_row(
        conn,
        "DELETE FROM \"Invoice\" WHERE id = $1 \
         AND status = 'DRAFT'::\"InvoiceStatus\" RETURNING id",
        &vec![s(invoice_id)],
    )
    .await?;
    if deleted.is_none() {
        return Err(conflict(
            "This invoice changed while deleting — please retry",
        ));
    }
    Ok(json!({
        "id": invoice_id,
        "number": invoice.number,
        "tenantId": invoice.tenant_id,
        "deleted": true,
    }))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn over_credit_rejected() {
        // Audit case: total 2.00, prior credit 1.00, new 5.00.
        let err = validate_applied_credit(500, 200, 0, 100).unwrap_err();
        assert!(
            err.contains("exceeds the invoice remaining balance 1.00"),
            "{err}"
        );
        assert_eq!(validate_applied_credit(100, 200, 0, 100).unwrap(), 0);
        assert!(validate_applied_credit(1, 200, 200, 0).is_err());
        assert!(validate_applied_credit(0, 200, 0, 0).is_err());
        // Paid portion reduces the creditable remainder.
        assert!(validate_applied_credit(101, 200, 100, 0).is_err());
        assert_eq!(validate_applied_credit(100, 200, 100, 0).unwrap(), 0);
    }

    #[test]
    fn payment_cap_and_status_machine() {
        assert_eq!(validate_recorded_payment(100, 100).unwrap(), 0);
        assert!(validate_recorded_payment(101, 100).is_err());
        assert_eq!(effective_status("PAID", 200, 0, 200), "CREDITED");
        assert_eq!(effective_status("PAID", 200, 200, 0), "PAID");
        assert_eq!(effective_status("PAID", 200, 100, 100), "PAID");
        assert_eq!(effective_status("VOID", 200, 0, 0), "VOID");
        assert!(can_void("OPEN", 0, 0).is_ok());
        assert!(can_void("DRAFT", 0, 0).is_ok());
        assert!(can_void("PAID", 200, 0).is_err());
        assert!(can_void("OPEN", 1, 0).is_err());
        assert!(can_delete("DRAFT", 0, 0).is_ok());
        assert!(can_delete("OPEN", 0, 0).is_err());
    }

    #[test]
    fn money_lifecycle_edges() {
        // Partial payment leaves the remainder open.
        assert_eq!(validate_recorded_payment(40, 100).unwrap(), 60);
        // Credit + payment mix may not exceed the total, either order.
        assert_eq!(validate_applied_credit(60, 100, 40, 0).unwrap(), 0);
        assert!(validate_applied_credit(61, 100, 40, 0).is_err());
        assert!(validate_recorded_payment(61, 100 - 40).is_err());
        // Negative / zero amounts never move money.
        assert!(validate_recorded_payment(0, 100).is_err());
        assert!(validate_recorded_payment(-50, 100).is_err());
        assert!(validate_applied_credit(-1, 100, 0, 0).is_err());
        // Void after payment, after credit, and double void reject.
        assert!(can_void("OPEN", 1, 0).is_err());
        assert!(can_void("OPEN", 0, 1).is_err());
        assert!(can_void("VOID", 0, 0).is_err());
        // Fully credited invoice is PAID/CREDITED: void + payment reject.
        assert!(can_void("PAID", 0, 100).is_err());
        assert!(can_apply_credit("PAID").is_err());
        assert!(can_apply_credit("VOID").is_err());
        assert!(can_apply_credit("DRAFT").is_err());
        assert!(can_apply_credit("OPEN").is_ok());
        // Proof approval never lands on void/draft invoices.
        assert!(can_approve_proof("VOID").is_err());
        assert!(can_approve_proof("DRAFT").is_err());
        assert!(can_approve_proof("OPEN").is_ok());
        assert!(can_approve_proof("PAID").is_ok());
    }
}
