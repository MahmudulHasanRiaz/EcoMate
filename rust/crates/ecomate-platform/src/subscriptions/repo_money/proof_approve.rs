use super::*;

/// POST /api/billing/proofs/{id}/approve — claim + payment +
/// settle + paid effects + overpayment credit, one tx.
pub async fn approve_proof(
    conn: &mut PgConnection,
    id: &str,
    actor_id: &str,
) -> Result<Value, ApiError> {
    let proof = fetch_row(
        conn,
        "SELECT p.\"invoiceId\",p.\"tenantId\"::text AS \"tenantId\",p.\"methodId\",p.amount::text AS amount,\
         p.\"transactionId\",p.status::text AS status \
         FROM \"PaymentProof\" p WHERE p.id = $1 LIMIT 1",
        &vec![s(id)],
    )
    .await?
    .ok_or_else(|| not_found("Payment proof not found"))?;
    if proof.get::<String, _>("status") != "PENDING" {
        return Err(conflict("This payment proof was already reviewed"));
    }
    let invoice_id: String = proof.get("invoiceId");
    let tenant_id: String = proof.get("tenantId");
    let method_id: Option<String> = proof.get("methodId");
    let transaction_id: Option<String> = proof.get("transactionId");
    let proof_poisha = parse_poisha(&proof.get::<String, _>("amount"));
    if proof_poisha <= 0 {
        return Err(bad("Payment amount must be greater than zero"));
    }
    // TOPUP invoices settle like any other; paid_effects credits
    // the email/SMS lot exactly once on PAID.
    let invoice = invoice_effect(conn, &invoice_id, true)
        .await?
        .ok_or_else(|| not_found("Invoice not found"))?;
    // Void/draft/uncollectible invoices never take a payment row
    // (previously only the proof status was checked).
    can_approve_proof(&invoice.status).map_err(conflict)?;
    if let (Some(mid), Some(tid)) = (&method_id, &transaction_id) {
        let dup = fetch_row(
            conn,
            "SELECT id FROM \"PaymentProof\" WHERE id <> $1 AND \"methodId\" = $2 \
             AND \"transactionId\" = $3 AND status = 'APPROVED'::\"PaymentProofStatus\" LIMIT 1",
            &vec![s(id), s(mid), s(tid)],
        )
        .await?;
        if dup.is_some() {
            return Err(conflict(
                "This transaction id was already used for another approved payment",
            ));
        }
    }
    let now = wall_now();
    let claimed = fetch_row(
        conn,
        "UPDATE \"PaymentProof\" SET status = 'APPROVED'::\"PaymentProofStatus\", \
         \"reviewedBy\" = $2, \"reviewedAt\" = $3::timestamp, \"rejectionReason\" = NULL, \
         \"updatedAt\" = $3::timestamp WHERE id = $1 \
         AND status = 'PENDING'::\"PaymentProofStatus\" RETURNING id",
        &vec![s(id), s(actor_id), s(&now)],
    )
    .await?;
    if claimed.is_none() {
        return Err(conflict("This payment proof was already reviewed"));
    }
    let invoice_was_paid = invoice.status == "PAID";
    let (_, _, _, due) = invoice_balance(conn, &invoice_id).await?;
    let applied = proof_poisha.min(due);
    let excess = proof_poisha - applied;
    let payment_id = new_id();
    fetch_row(
        conn,
        "INSERT INTO \"Payment\" (\"id\",\"invoiceId\",\"tenantId\",\"methodId\",\"proofId\",\
         \"amount\",\"currency\",\"reference\",\"receivedAt\",\"recordedBy\",\"createdAt\") \
         VALUES ($1,$2,$3::uuid,$4,$5,$6::numeric,$7,$8,$9::timestamp,$10,$9::timestamp) \
         RETURNING id",
        &vec![
            s(&payment_id),
            s(&invoice_id),
            s(&tenant_id),
            method_id.clone(),
            s(id),
            s(&fmt_poisha(applied)),
            s(&invoice.currency),
            transaction_id.clone(),
            s(&now),
            s(actor_id),
        ],
    )
    .await?;
    let (status, _transitioned, total, paid, _credit) = settle_invoice(conn, &invoice_id).await?;
    let effects = if status == "PAID" {
        Some(paid_effects(conn, &invoice, !invoice_was_paid).await?)
    } else {
        None
    };
    if excess > 0 {
        insert_credit_note(
            conn,
            &tenant_id,
            excess,
            &invoice.currency,
            &format!("Overpayment on invoice {}", invoice.number),
            None,
        )
        .await?;
    }
    Ok(json!({
        "warmup": Value::Null,
        "proofId": id,
        "invoiceId": invoice_id,
        "paymentId": payment_id,
        "paidAmount": num_poisha(paid),
        "appliedAmount": num_poisha(applied),
        "invoiceTotal": num_poisha(total),
        "invoiceStatus": status,
        "overpaymentCredit": num_poisha(excess),
        "reactivated": effects.as_ref().is_some_and(|e| e.reactivated),
        "currentPeriodEnd": effects.as_ref().and_then(|e| e.extended_end)
            .map(|t| format!("{}Z", wall_text(t))),
        "purchaseApplied": effects.and_then(|e| e.purchase_applied),
    }))
}

/// POST /api/billing/credit-notes — open mint or applied settle.
pub async fn create_credit_note(
    conn: &mut PgConnection,
    tenant_id: &str,
    amount_poisha: i128,
    currency: &str,
    reason: &str,
    applied_invoice_id: Option<&str>,
) -> Result<Value, ApiError> {
    if amount_poisha <= 0 {
        return Err(bad("Credit amount must be greater than zero"));
    }
    let tenant = fetch_row(
        conn,
        "SELECT id,name,slug FROM \"Tenant\" WHERE id = $1 LIMIT 1",
        &vec![s(tenant_id)],
    )
    .await?
    .ok_or_else(|| not_found("Tenant not found"))?;
    let tenant_json = json!({
        "id": tenant.get::<String, _>("id"),
        "name": tenant.get::<String, _>("name"),
        "slug": tenant.get::<String, _>("slug"),
    });
    let Some(invoice_id) = applied_invoice_id else {
        // Open branch: tenant FOR UPDATE serialises mints (Node).
        fetch_row(
            conn,
            "SELECT id FROM \"Tenant\" WHERE id = $1 LIMIT 1 FOR UPDATE",
            &vec![s(tenant_id)],
        )
        .await?;
        let mut note =
            insert_credit_note(conn, tenant_id, amount_poisha, currency, reason, None).await?;
        if let Some(obj) = note.as_object_mut() {
            obj.insert("tenant".into(), tenant_json);
            obj.insert("appliedInvoice".into(), Value::Null);
        }
        return Ok(note);
    };
    let invoice = invoice_effect(conn, invoice_id, true)
        .await?
        .ok_or_else(|| not_found("Invoice not found"))?;
    if invoice.tenant_id != tenant_id {
        return Err(bad("The invoice does not belong to this tenant"));
    }
    // Over-credit root fix (console cycle 3): applied credit may
    // never exceed the remaining balance; checked under the
    // invoice row lock (invoice_effect FOR UPDATE above). OPEN
    // only (draft must be issued first) and same currency — an
    // applied note counts 1:1 against the invoice total.
    can_apply_credit(&invoice.status).map_err(conflict)?;
    if !currency.eq_ignore_ascii_case(&invoice.currency) {
        return Err(bad(format!(
            "Credit currency {currency} does not match the invoice currency {}",
            invoice.currency
        )));
    }
    let (total, paid, prior_credit, _remaining) = invoice_balance(conn, invoice_id).await?;
    validate_applied_credit(amount_poisha, total, paid, prior_credit).map_err(bad)?;
    let was_open = invoice.status == "OPEN";
    let mut note = insert_credit_note(
        conn,
        tenant_id,
        amount_poisha,
        currency,
        reason,
        Some(invoice_id),
    )
    .await?;
    if let Some(obj) = note.as_object_mut() {
        obj.insert("tenant".into(), tenant_json);
        obj.insert(
            "appliedInvoice".into(),
            json!({ "id": invoice.id, "number": invoice.number }),
        );
    }
    let (status, _transitioned, total, paid, credit) = settle_invoice(conn, invoice_id).await?;
    if status == "PAID" {
        paid_effects(conn, &invoice, was_open).await?;
    }
    if let Some(obj) = note.as_object_mut() {
        obj.insert("invoiceStatus".into(), json!(status));
        obj.insert(
            "effectiveStatus".into(),
            json!(effective_status(&status, total, paid, credit)),
        );
        obj.insert(
            "remaining".into(),
            num_poisha((total - paid - credit).max(0)),
        );
    }
    Ok(note)
}
