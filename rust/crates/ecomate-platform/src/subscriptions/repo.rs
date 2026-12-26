//! Billing SQL legs (wave 8 lane C). Node evidence: main
//! 69d487c `billing.drizzle.ts` (reads) + `billing.writes.drizzle.ts`
//! (methods/coupons) + `billing.service.ts` shaping. Shapes are
//! exact Prisma selects; money BigNumber strings; dates ISO UTC.
//! Money-effect writes (approve proof, create invoice/credit
//! note, enforcement grant/review) stay honest 501 in handlers.

use serde_json::{Value, json};
use sqlx::PgConnection;

use crate::error::ApiError;
use crate::rowjson::{
    Col, Kind, db_err, fetch_count, fetch_json, fetch_json_one, joined_json, money_f64, money_text,
    new_id, num, obj_json, round2, wall_now,
};
use ecomate_core::error::HttpError;

use Kind::{D, M, V};

const TENANT: &[Col] = &[("id", V), ("name", V), ("slug", V)];
const TENANT_EMAIL: &[Col] = &[("id", V), ("name", V), ("slug", V), ("ownerEmail", V)];
const PROOF: &[Col] = &[
    ("id", V),
    ("invoiceId", V),
    ("tenantId", V),
    ("methodId", V),
    ("amount", M),
    ("transactionId", V),
    ("senderNumber", V),
    ("screenshotUrl", V),
    ("note", V),
    ("status", V),
    ("reviewedBy", V),
    ("reviewedAt", D),
    ("rejectionReason", V),
    ("createdAt", D),
    ("updatedAt", D),
];
const INVOICE: &[Col] = &[
    ("id", V),
    ("tenantId", V),
    ("subscriptionId", V),
    ("number", V),
    ("status", V),
    ("subtotal", M),
    ("discount", M),
    ("tax", M),
    ("total", M),
    ("currency", V),
    ("dueAt", D),
    ("paidAt", D),
    ("periodStart", D),
    ("periodEnd", D),
    ("notes", V),
    ("kind", V),
    ("metadata", V),
    ("createdAt", D),
    ("updatedAt", D),
];
const INVOICE_LINE: &[Col] = &[
    ("id", V),
    ("invoiceId", V),
    ("description", V),
    ("quantity", V),
    ("unitPrice", M),
    ("amount", M),
];
const METHOD: &[Col] = &[
    ("id", V),
    ("type", V),
    ("name", V),
    ("accountName", V),
    ("accountNumber", V),
    ("instructions", V),
    ("qrMediaUrl", V),
    ("isActive", V),
    ("visibility", V),
    ("sortOrder", V),
    ("createdAt", D),
    ("updatedAt", D),
];
const PAYMENT: &[Col] = &[
    ("id", V),
    ("invoiceId", V),
    ("tenantId", V),
    ("methodId", V),
    ("proofId", V),
    ("amount", M),
    ("currency", V),
    ("reference", V),
    ("receivedAt", D),
    ("recordedBy", V),
    ("createdAt", D),
];
const CREDIT_NOTE: &[Col] = &[
    ("id", V),
    ("tenantId", V),
    ("amount", M),
    ("currency", V),
    ("reason", V),
    ("appliedInvoiceId", V),
    ("createdAt", D),
];
const COUPON: &[Col] = &[
    ("id", V),
    ("code", V),
    ("type", V),
    ("value", M),
    ("duration", V),
    ("durationMonths", V),
    ("planIds", V),
    ("maxRedemptions", V),
    ("redeemedCount", V),
    ("expiresAt", D),
    ("isActive", V),
    ("createdAt", D),
    ("updatedAt", D),
];
const SUBSCRIPTION: &[Col] = &[
    ("id", V),
    ("tenantId", V),
    ("planVersionId", V),
    ("status", V),
    ("startedAt", D),
    ("currentPeriodStart", D),
    ("currentPeriodEnd", D),
    ("trialEndsAt", D),
    ("cancelAtPeriodEnd", V),
    ("canceledAt", D),
    ("endedAt", D),
    ("pendingPlanVersionId", V),
    ("pendingPlanEffectiveAt", D),
    ("entitlementsSnapshot", V),
    ("freePeriodsRemaining", V),
    ("createdAt", D),
    ("updatedAt", D),
];
const PLAN_VERSION: &[Col] = &[
    ("id", V),
    ("planId", V),
    ("version", V),
    ("price", M),
    ("currency", V),
    ("interval", V),
    ("intervalDays", V),
    ("trialDays", V),
    ("features", V),
    ("limits", V),
    ("pricing", V),
    ("graceDays", V),
    ("effectiveFrom", D),
    ("archivedAt", D),
    ("isDefault", V),
    ("createdAt", D),
    ("updatedAt", D),
];
const ADD_ON: &[Col] = &[
    ("id", V),
    ("slug", V),
    ("name", V),
    ("description", V),
    ("price", M),
    ("currency", V),
    ("interval", V),
    ("intervalDays", V),
    ("features", V),
    ("limits", V),
    ("isActive", V),
    ("isPublic", V),
    ("sortOrder", V),
    ("metering", V),
    ("createdAt", D),
    ("updatedAt", D),
];
const SUB_ADD_ON: &[Col] = &[
    ("id", V),
    ("subscriptionId", V),
    ("addOnId", V),
    ("startedAt", D),
    ("endedAt", D),
    ("trialGranted", V),
    ("quantity", V),
    ("confirmedAt", D),
];
const GRANT: &[Col] = &[
    ("id", V),
    ("tenantId", V),
    ("metric", V),
    ("grantedById", V),
    ("reason", V),
    ("revokedAt", D),
    ("revokedById", V),
    ("depositHeldAmount", M),
    ("peakMonthlyAmount", M),
    ("createdAt", D),
    ("updatedAt", D),
];
const REFUND: &[Col] = &[
    ("id", V),
    ("tenantId", V),
    ("subscriptionId", V),
    ("invoiceId", V),
    ("amount", M),
    ("currency", V),
    ("reason", V),
    ("status", V),
    ("reviewedById", V),
    ("rejectionReason", V),
    ("decidedAt", D),
    ("createdAt", D),
    ("updatedAt", D),
];
const DEPOSIT: &[Col] = &[
    ("id", V),
    ("tenantId", V),
    ("amount", M),
    ("currency", V),
    ("methodId", V),
    ("transactionId", V),
    ("status", V),
    ("reviewedById", V),
    ("rejectionReason", V),
    ("decidedAt", D),
    ("creditNoteId", V),
    ("createdAt", D),
    ("updatedAt", D),
];

type Binds = Vec<Option<String>>;

fn some(s: &str) -> Option<String> {
    Some(s.to_string())
}

/// Paged list helper: rows + total with Node meta inputs.
async fn paged(
    conn: &mut PgConnection,
    select_sql: String,
    count_sql: String,
    binds: &Binds,
    limit: i64,
    skip: i64,
) -> Result<(Vec<Value>, i64), ApiError> {
    let total = fetch_count(conn, &count_sql, binds).await?;
    let mut all = binds.clone();
    all.push(some(&limit.to_string()));
    all.push(some(&skip.to_string()));
    let data = fetch_json(conn, &select_sql, &all).await?;
    Ok((data, total))
}

/// GET /api/billing/summary aggregates (one snapshot).
pub async fn summary(conn: &mut PgConnection) -> Result<Value, ApiError> {
    let now = wall_now();
    let row = fetch_json_one(
        conn,
        "SELECT jsonb_build_object(\
         'pendingProofs', (SELECT count(*) FROM \"PaymentProof\" WHERE status = 'PENDING'), \
         'openInvoices', (SELECT count(*) FROM \"Invoice\" WHERE status = 'OPEN'), \
         'overdueInvoices', (SELECT count(*) FROM \"Invoice\" WHERE status = 'OPEN' AND \"dueAt\" < $1::timestamp), \
         'collectedAmount', coalesce((SELECT sum(amount) FROM \"Payment\"), 0)::text, \
         'collectedCurrency', (SELECT CASE WHEN count(DISTINCT currency) = 1 THEN min(currency) ELSE NULL END FROM \"Payment\"))",
        &[some(&now)],
    )
    .await?
    .unwrap_or_else(|| json!({}));
    // Counts are numbers in Node; never null (frontend arithmetic).
    let count = |key: &str| row[key].as_i64().unwrap_or(0);
    Ok(json!({
        "pendingProofs": count("pendingProofs"),
        "openInvoices": count("openInvoices"),
        "overdueInvoices": count("overdueInvoices"),
        "collectedAmount": num(money_f64(&row["collectedAmount"])),
        "collectedCurrency": row["collectedCurrency"],
    }))
}

/// GET /api/billing/methods — every method, sortOrder/name.
pub async fn list_methods(conn: &mut PgConnection) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        "SELECT {} FROM \"PaymentMethod\" ORDER BY \"sortOrder\" ASC, name ASC, id ASC",
        obj_json("", METHOD)
    );
    fetch_json(conn, &sql, &[]).await
}

/// POST /api/billing/methods.
#[allow(clippy::too_many_arguments)]
pub async fn create_method(
    conn: &mut PgConnection,
    ty: &str,
    name: &str,
    account_name: Option<&str>,
    account_number: Option<&str>,
    instructions: Option<&str>,
    qr_media_url: Option<&str>,
    is_active: bool,
    visibility: &str,
    sort_order: i64,
) -> Result<Value, ApiError> {
    let now = wall_now();
    let sql = format!(
        "INSERT INTO \"PaymentMethod\" (id, type, name, \"accountName\", \"accountNumber\", \
         instructions, \"qrMediaUrl\", \"isActive\", visibility, \"sortOrder\", \"createdAt\", \"updatedAt\") \
         VALUES ($1, $2::\"PaymentMethodType\", $3, $4, $5, $6, $7, $8::boolean, \
         $9::\"PaymentMethodVisibility\", $10::int, $11::timestamp, $11::timestamp) RETURNING {}",
        obj_json("", METHOD)
    );
    let binds: Binds = vec![
        some(&new_id()),
        some(ty),
        some(name),
        account_name.map(str::to_string),
        account_number.map(str::to_string),
        instructions.map(str::to_string),
        qr_media_url.map(str::to_string),
        some(if is_active { "true" } else { "false" }),
        some(visibility),
        some(&sort_order.to_string()),
        some(&now),
    ];
    fetch_json_one(conn, &sql, &binds)
        .await?
        .ok_or_else(|| ApiError(HttpError::internal()))
}

/// PATCH /api/billing/methods/{id}; `sets` are (column, bind,
/// cast) from the handler allowlist only.
pub async fn update_method(
    conn: &mut PgConnection,
    id: &str,
    sets: Vec<(&'static str, Option<String>, &'static str)>,
) -> Result<Value, ApiError> {
    let exists = fetch_json_one(
        conn,
        "SELECT to_jsonb(id) FROM \"PaymentMethod\" WHERE id = $1 LIMIT 1",
        &[some(id)],
    )
    .await?;
    if exists.is_none() {
        return Err(ApiError::not_found("Payment method"));
    }
    let mut binds: Binds = Vec::new();
    let mut clauses: Vec<String> = Vec::new();
    for (col, value, cast) in sets {
        binds.push(value);
        clauses.push(format!("\"{col}\" = ${}{cast}", binds.len()));
    }
    binds.push(some(&wall_now()));
    clauses.push(format!("\"updatedAt\" = ${}::timestamp", binds.len()));
    binds.push(some(id));
    let sql = format!(
        "UPDATE \"PaymentMethod\" SET {} WHERE id = ${} RETURNING {}",
        clauses.join(", "),
        binds.len(),
        obj_json("", METHOD)
    );
    fetch_json_one(conn, &sql, &binds)
        .await?
        .ok_or_else(|| ApiError::not_found("Payment method"))
}

/// DELETE /api/billing/methods/{id} — referenced = 409 Node exact.
pub async fn delete_method(conn: &mut PgConnection, id: &str) -> Result<Value, ApiError> {
    let locked = fetch_json_one(
        conn,
        "SELECT to_jsonb(id) FROM \"PaymentMethod\" WHERE id = $1 LIMIT 1 FOR UPDATE",
        &[some(id)],
    )
    .await?;
    if locked.is_none() {
        return Err(ApiError::not_found("Payment method"));
    }
    let counts = fetch_json_one(
        conn,
        "SELECT jsonb_build_object(\
         'proofs', (SELECT count(*) FROM \"PaymentProof\" WHERE \"methodId\" = $1), \
         'payments', (SELECT count(*) FROM \"Payment\" WHERE \"methodId\" = $1), \
         'deposits', (SELECT count(*) FROM \"PrepaidDeposit\" WHERE \"methodId\" = $1))",
        &[some(id)],
    )
    .await?
    .unwrap_or_else(|| json!({}));
    let referenced = ["proofs", "payments", "deposits"]
        .iter()
        .any(|k| counts[*k].as_i64().unwrap_or(0) > 0);
    if referenced {
        return Err(ApiError(HttpError::conflict(
            "Payment method is referenced by payment proofs, payments or deposits; deactivate it instead of deleting",
        )));
    }
    let deleted = fetch_json_one(
        conn,
        "DELETE FROM \"PaymentMethod\" WHERE id = $1 RETURNING to_jsonb(id)",
        &[some(id)],
    )
    .await?;
    if deleted.is_none() {
        return Err(ApiError::not_found("Payment method"));
    }
    Ok(json!({ "id": id, "deleted": true }))
}

/// GET /api/billing/proofs queue page + total.
pub async fn list_proofs(
    conn: &mut PgConnection,
    status: &str,
    tenant_id: Option<&str>,
    search: Option<&str>,
    limit: i64,
    skip: i64,
) -> Result<(Vec<Value>, i64), ApiError> {
    let mut binds: Binds = vec![some(status)];
    let mut wheres = vec!["p.status = $1::\"PaymentProofStatus\"".to_string()];
    if let Some(t) = tenant_id {
        binds.push(some(t));
        wheres.push(format!("p.\"tenantId\"::text = ${}::text", binds.len()));
    }
    if let Some(q) = search {
        binds.push(some(&format!("%{q}%")));
        let n = binds.len();
        wheres.push(format!(
            "(p.\"transactionId\" ILIKE ${n} OR t.name ILIKE ${n} OR t.slug ILIKE ${n} OR i.number ILIKE ${n})"
        ));
    }
    let where_sql = wheres.join(" AND ");
    let from = "\"PaymentProof\" p LEFT JOIN \"Tenant\" t ON t.id = p.\"tenantId\" \
                LEFT JOIN \"Invoice\" i ON i.id = p.\"invoiceId\" \
                LEFT JOIN \"PaymentMethod\" me ON me.id = p.\"methodId\"";
    let invoice_cols: &[Col] = &[
        ("id", V),
        ("number", V),
        ("status", V),
        ("kind", V),
        ("total", M),
        ("currency", V),
    ];
    let method_cols: &[Col] = &[("id", V), ("type", V), ("name", V)];
    let select = format!(
        "SELECT ({} || jsonb_build_object('tenant', {}, 'invoice', {}, 'method', {})) \
         FROM {from} WHERE {where_sql} ORDER BY p.\"createdAt\" ASC, p.id ASC \
         LIMIT ${}::int OFFSET ${}::int",
        obj_json("p.", PROOF),
        joined_json("t.", TENANT),
        joined_json("i.", invoice_cols),
        joined_json("me.", method_cols),
        binds.len() + 1,
        binds.len() + 2,
    );
    let count = format!(
        "SELECT count(*)::text FROM \"PaymentProof\" p \
         LEFT JOIN \"Tenant\" t ON t.id = p.\"tenantId\" \
         LEFT JOIN \"Invoice\" i ON i.id = p.\"invoiceId\" WHERE {where_sql}"
    );
    paged(conn, select, count, &binds, limit, skip).await
}

async fn payments_with_method(
    conn: &mut PgConnection,
    where_sql: &str,
    id: &str,
) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        "SELECT ({} || jsonb_build_object('method', {})) FROM \"Payment\" pay \
         LEFT JOIN \"PaymentMethod\" me ON me.id = pay.\"methodId\" \
         {where_sql} ORDER BY pay.\"receivedAt\" DESC, pay.id DESC",
        obj_json("pay.", PAYMENT),
        joined_json("me.", METHOD),
    );
    fetch_json(conn, &sql, &[some(id)]).await
}

async fn proofs_with_method(
    conn: &mut PgConnection,
    where_sql: &str,
    id: &str,
) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        "SELECT ({} || jsonb_build_object('method', {})) FROM \"PaymentProof\" p \
         LEFT JOIN \"PaymentMethod\" me ON me.id = p.\"methodId\" \
         {where_sql} ORDER BY p.\"createdAt\" DESC, p.id DESC",
        obj_json("p.", PROOF),
        joined_json("me.", METHOD),
    );
    fetch_json(conn, &sql, &[some(id)]).await
}

/// GET /api/billing/proofs/{id} detail or None.
pub async fn proof_detail(conn: &mut PgConnection, id: &str) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT ({} || jsonb_build_object('tenant', {}, 'method', {})) \
         FROM \"PaymentProof\" p LEFT JOIN \"Tenant\" t ON t.id = p.\"tenantId\" \
         LEFT JOIN \"PaymentMethod\" me ON me.id = p.\"methodId\" \
         WHERE p.id = $1 LIMIT 1",
        obj_json("p.", PROOF),
        joined_json("t.", TENANT),
        joined_json("me.", METHOD),
    );
    let Some(mut proof) = fetch_json_one(conn, &sql, &[some(id)]).await? else {
        return Ok(None);
    };
    let invoice_id = proof["invoiceId"].as_str().unwrap_or_default().to_string();
    let invoice_sql = format!(
        "SELECT {} FROM \"Invoice\" WHERE id = $1 LIMIT 1",
        obj_json("", INVOICE)
    );
    let invoice = fetch_json_one(conn, &invoice_sql, &[some(&invoice_id)]).await?;
    let invoice_value = match invoice {
        Some(mut inv) => {
            let payments =
                payments_with_method(conn, "WHERE pay.\"invoiceId\" = $1", &invoice_id).await?;
            let proofs =
                proofs_with_method(conn, "WHERE p.\"invoiceId\" = $1", &invoice_id).await?;
            if let Some(obj) = inv.as_object_mut() {
                obj.insert("payments".into(), Value::Array(payments));
                obj.insert("proofs".into(), Value::Array(proofs));
            }
            inv
        }
        None => Value::Null,
    };
    let payments_sql = format!(
        "SELECT {} FROM \"Payment\" WHERE \"proofId\" = $1 \
         ORDER BY \"receivedAt\" DESC, id DESC",
        obj_json("", PAYMENT)
    );
    let payments = fetch_json(conn, &payments_sql, &[some(id)]).await?;
    if let Some(obj) = proof.as_object_mut() {
        obj.insert("invoice".into(), invoice_value);
        obj.insert("payments".into(), Value::Array(payments));
    }
    Ok(Some(proof))
}

/// GET /api/billing/invoices page (paidAmount shaping in handler
/// via `_payments` amounts carried here).
pub async fn list_invoices(
    conn: &mut PgConnection,
    status: Option<&str>,
    kind: Option<&str>,
    tenant_id: Option<&str>,
    search: Option<&str>,
    limit: i64,
    skip: i64,
) -> Result<(Vec<Value>, i64), ApiError> {
    let mut binds: Binds = Vec::new();
    let mut wheres: Vec<String> = Vec::new();
    if let Some(s) = status {
        binds.push(some(s));
        wheres.push(format!("i.status = ${}::\"InvoiceStatus\"", binds.len()));
    }
    if let Some(k) = kind {
        binds.push(some(k));
        wheres.push(format!("i.kind = ${}::\"InvoiceKind\"", binds.len()));
    }
    if let Some(t) = tenant_id {
        binds.push(some(t));
        wheres.push(format!("i.\"tenantId\"::text = ${}::text", binds.len()));
    }
    if let Some(q) = search {
        // Node SQL leg searches number only (service OR also has
        // tenant name/slug on the Prisma leg — named divergence
        // inherited from Node's own SQL path).
        binds.push(some(&crate::tenants::dto::like_pattern(q)));
        wheres.push(format!("i.number ILIKE ${} ESCAPE '\\'", binds.len()));
    }
    let where_sql = if wheres.is_empty() {
        String::new()
    } else {
        format!("WHERE {} ", wheres.join(" AND "))
    };
    let select = format!(
        "SELECT ({} || jsonb_build_object('tenant', {}, \
         '_count', jsonb_build_object(\
           'lines', (SELECT count(*) FROM \"InvoiceLine\" l WHERE l.\"invoiceId\" = i.id), \
           'proofs', (SELECT count(*) FROM \"PaymentProof\" p WHERE p.\"invoiceId\" = i.id)), \
         '_payments', coalesce((SELECT jsonb_agg(jsonb_build_object('amount', amount::text) \
           ORDER BY \"receivedAt\" ASC, id ASC) FROM \"Payment\" WHERE \"invoiceId\" = i.id), '[]'::jsonb))) \
         FROM \"Invoice\" i LEFT JOIN \"Tenant\" t ON t.id = i.\"tenantId\" \
         {where_sql}ORDER BY i.\"createdAt\" DESC, i.id DESC \
         LIMIT ${}::int OFFSET ${}::int",
        obj_json("i.", INVOICE),
        joined_json("t.", TENANT),
        binds.len() + 1,
        binds.len() + 2,
    );
    let count = format!("SELECT count(*)::text FROM \"Invoice\" i {where_sql}");
    let (mut data, total) = paged(conn, select, count, &binds, limit, skip).await?;
    for inv in &mut data {
        let paid: f64 = inv["_payments"]
            .as_array()
            .map(|rows| rows.iter().map(|r| money_f64(&r["amount"])).sum())
            .unwrap_or(0.0);
        let credit = money_f64(&inv["_credit"]);
        let total = money_f64(&inv["total"]);
        let status = inv["status"].as_str().unwrap_or_default().to_string();
        if let Some(obj) = inv.as_object_mut() {
            obj.remove("_payments");
            obj.remove("_credit");
            obj.insert("paidAmount".into(), num(round2(paid)));
            obj.insert("creditAmount".into(), num(round2(credit)));
            obj.insert(
                "remaining".into(),
                num(round2((total - paid - credit).max(0.0))),
            );
            obj.insert(
                "effectiveStatus".into(),
                serde_json::json!(super::repo_money::effective_status(
                    &status,
                    (total * 100.0).round() as i128,
                    (paid * 100.0).round() as i128,
                    (credit * 100.0).round() as i128,
                )),
            );
        }
    }
    Ok((data, total))
}

/// Invoice detail + balance (Node invoiceDetail/balanceOf).
pub async fn invoice_detail(conn: &mut PgConnection, id: &str) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT ({} || jsonb_build_object('tenant', {})) FROM \"Invoice\" i \
         LEFT JOIN \"Tenant\" t ON t.id = i.\"tenantId\" WHERE i.id = $1 LIMIT 1",
        obj_json("i.", INVOICE),
        joined_json("t.", TENANT_EMAIL),
    );
    let Some(mut invoice) = fetch_json_one(conn, &sql, &[some(id)]).await? else {
        return Ok(None);
    };
    let lines_sql = format!(
        "SELECT {} FROM \"InvoiceLine\" WHERE \"invoiceId\" = $1 ORDER BY id ASC",
        obj_json("", INVOICE_LINE)
    );
    let lines = fetch_json(conn, &lines_sql, &[some(id)]).await?;
    let payments = payments_with_method(conn, "WHERE pay.\"invoiceId\" = $1", id).await?;
    let proofs = proofs_with_method(conn, "WHERE p.\"invoiceId\" = $1", id).await?;
    let credit_sql = format!(
        "SELECT {} FROM \"CreditNote\" WHERE \"appliedInvoiceId\" = $1 \
         ORDER BY \"createdAt\" DESC, id DESC",
        obj_json("", CREDIT_NOTE)
    );
    let credit_notes = fetch_json(conn, &credit_sql, &[some(id)]).await?;
    let purchase_cols: &[Col] = &[
        ("id", V),
        ("feeKey", V),
        ("label", V),
        ("type", V),
        ("status", V),
        ("appliedAt", D),
    ];
    let purchase_sql = format!(
        "SELECT {} FROM \"TenantPurchase\" WHERE \"invoiceId\" = $1 LIMIT 1",
        obj_json("", purchase_cols)
    );
    let purchase = fetch_json_one(conn, &purchase_sql, &[some(id)]).await?;
    let total = money_f64(&invoice["total"]);
    let paid: f64 = payments.iter().map(|p| money_f64(&p["amount"])).sum();
    let credit: f64 = credit_notes.iter().map(|c| money_f64(&c["amount"])).sum();
    let status = invoice["status"].as_str().unwrap_or_default().to_string();
    if let Some(obj) = invoice.as_object_mut() {
        obj.insert("lines".into(), Value::Array(lines));
        obj.insert("payments".into(), Value::Array(payments));
        obj.insert("proofs".into(), Value::Array(proofs));
        obj.insert("creditNotes".into(), Value::Array(credit_notes));
        obj.insert("purchase".into(), purchase.unwrap_or(Value::Null));
        obj.insert("paidAmount".into(), num(round2(paid)));
        obj.insert("creditAmount".into(), num(round2(credit)));
        obj.insert(
            "remaining".into(),
            num(round2((total - paid - credit).max(0.0))),
        );
        obj.insert(
            "effectiveStatus".into(),
            serde_json::json!(super::repo_money::effective_status(
                &status,
                (total * 100.0).round() as i128,
                (paid * 100.0).round() as i128,
                (credit * 100.0).round() as i128,
            )),
        );
    }
    Ok(Some(invoice))
}

/// GET /api/billing/payments page + total.
pub async fn list_payments(
    conn: &mut PgConnection,
    tenant_id: Option<&str>,
    search: Option<&str>,
    limit: i64,
    skip: i64,
) -> Result<(Vec<Value>, i64), ApiError> {
    let mut binds: Binds = Vec::new();
    let mut wheres: Vec<String> = Vec::new();
    if let Some(t) = tenant_id {
        binds.push(some(t));
        wheres.push(format!("pay.\"tenantId\"::text = ${}::text", binds.len()));
    }
    if let Some(q) = search {
        binds.push(some(&format!("%{q}%")));
        let n = binds.len();
        wheres.push(format!(
            "(pay.reference ILIKE ${n} OR t.name ILIKE ${n} OR t.slug ILIKE ${n} OR i.number ILIKE ${n})"
        ));
    }
    let where_sql = if wheres.is_empty() {
        String::new()
    } else {
        format!("WHERE {} ", wheres.join(" AND "))
    };
    let from = "\"Payment\" pay LEFT JOIN \"Tenant\" t ON t.id = pay.\"tenantId\" \
                LEFT JOIN \"Invoice\" i ON i.id = pay.\"invoiceId\" \
                LEFT JOIN \"PaymentMethod\" me ON me.id = pay.\"methodId\" \
                LEFT JOIN \"PaymentProof\" pr ON pr.id = pay.\"proofId\"";
    let select = format!(
        "SELECT ({} || jsonb_build_object('tenant', {}, 'invoice', {}, 'method', {}, 'proof', {})) \
         FROM {from} {where_sql}ORDER BY pay.\"receivedAt\" DESC, pay.id DESC \
         LIMIT ${}::int OFFSET ${}::int",
        obj_json("pay.", PAYMENT),
        joined_json("t.", TENANT),
        joined_json("i.", &[("id", V), ("number", V)]),
        joined_json("me.", &[("id", V), ("type", V), ("name", V)]),
        joined_json("pr.", &[("id", V), ("transactionId", V)]),
        binds.len() + 1,
        binds.len() + 2,
    );
    let count = format!(
        "SELECT count(*)::text FROM \"Payment\" pay \
         LEFT JOIN \"Tenant\" t ON t.id = pay.\"tenantId\" \
         LEFT JOIN \"Invoice\" i ON i.id = pay.\"invoiceId\" {where_sql}"
    );
    paged(conn, select, count, &binds, limit, skip).await
}

/// GET /api/billing/subscriptions — Node exact shape/order
/// (currentPeriodEnd ASC; full subscription + planVersion{plan}
/// + addOns). Replaces the earlier provisional slice.
pub async fn list_subscriptions(
    conn: &mut PgConnection,
    status: Option<&str>,
    search: Option<&str>,
    limit: i64,
    skip: i64,
) -> Result<(Vec<Value>, i64), ApiError> {
    let mut binds: Binds = Vec::new();
    let mut wheres: Vec<String> = Vec::new();
    if let Some(s) = status {
        binds.push(some(s));
        wheres.push(format!(
            "s.status = ${}::\"SubscriptionStatus\"",
            binds.len()
        ));
    }
    if let Some(q) = search {
        binds.push(some(&format!("%{q}%")));
        let n = binds.len();
        wheres.push(format!(
            "(t.name ILIKE ${n} OR t.slug ILIKE ${n} OR pl.name ILIKE ${n})"
        ));
    }
    let where_sql = if wheres.is_empty() {
        String::new()
    } else {
        format!("WHERE {} ", wheres.join(" AND "))
    };
    let from = "\"Subscription\" s LEFT JOIN \"Tenant\" t ON t.id = s.\"tenantId\" \
                LEFT JOIN \"PlanVersion\" pv ON pv.id = s.\"planVersionId\" \
                LEFT JOIN \"Plan\" pl ON pl.id = pv.\"planId\"";
    let select = format!(
        "SELECT ({} || jsonb_build_object('tenant', {}, 'planVersion', \
         CASE WHEN pv.id IS NULL THEN NULL ELSE {} || jsonb_build_object('plan', {}) END, \
         'addOns', coalesce((SELECT jsonb_agg(x ORDER BY x_started, x_id) FROM (\
           SELECT ({} || jsonb_build_object('addOn', {})) AS x, \
                  sa.\"startedAt\" AS x_started, sa.id AS x_id \
           FROM \"SubscriptionAddOn\" sa LEFT JOIN \"AddOn\" ao ON ao.id = sa.\"addOnId\" \
           WHERE sa.\"subscriptionId\" = s.id) sub), '[]'::jsonb))) \
         FROM {from} {where_sql}ORDER BY s.\"currentPeriodEnd\" ASC, s.id ASC \
         LIMIT ${}::int OFFSET ${}::int",
        obj_json("s.", SUBSCRIPTION),
        joined_json("t.", TENANT),
        obj_json("pv.", PLAN_VERSION),
        joined_json("pl.", TENANT),
        obj_json("sa.", SUB_ADD_ON),
        joined_json("ao.", ADD_ON),
        binds.len() + 1,
        binds.len() + 2,
    );
    let count = format!("SELECT count(*)::text FROM {from} {where_sql}");
    paged(conn, select, count, &binds, limit, skip).await
}

/// GET /api/billing/credit-notes page + total.
pub async fn list_credit_notes(
    conn: &mut PgConnection,
    tenant_id: Option<&str>,
    search: Option<&str>,
    limit: i64,
    skip: i64,
) -> Result<(Vec<Value>, i64), ApiError> {
    let mut binds: Binds = Vec::new();
    let mut wheres: Vec<String> = Vec::new();
    if let Some(t) = tenant_id {
        binds.push(some(t));
        wheres.push(format!("cn.\"tenantId\"::text = ${}::text", binds.len()));
    }
    if let Some(q) = search {
        binds.push(some(&format!("%{q}%")));
        let n = binds.len();
        wheres.push(format!(
            "(cn.reason ILIKE ${n} OR t.name ILIKE ${n} OR t.slug ILIKE ${n} OR i.number ILIKE ${n})"
        ));
    }
    let where_sql = if wheres.is_empty() {
        String::new()
    } else {
        format!("WHERE {} ", wheres.join(" AND "))
    };
    let from = "\"CreditNote\" cn LEFT JOIN \"Tenant\" t ON t.id = cn.\"tenantId\" \
                LEFT JOIN \"Invoice\" i ON i.id = cn.\"appliedInvoiceId\"";
    let select = format!(
        "SELECT ({} || jsonb_build_object('tenant', {}, 'appliedInvoice', {})) \
         FROM {from} {where_sql}ORDER BY cn.\"createdAt\" DESC, cn.id DESC \
         LIMIT ${}::int OFFSET ${}::int",
        obj_json("cn.", CREDIT_NOTE),
        joined_json("t.", TENANT),
        joined_json("i.", &[("id", V), ("number", V)]),
        binds.len() + 1,
        binds.len() + 2,
    );
    let count = format!("SELECT count(*)::text FROM {from} {where_sql}");
    paged(conn, select, count, &binds, limit, skip).await
}

/// GET /api/billing/coupons page + total (+ _count.redemptions).
pub async fn list_coupons(
    conn: &mut PgConnection,
    active: Option<bool>,
    search: Option<&str>,
    limit: i64,
    skip: i64,
) -> Result<(Vec<Value>, i64), ApiError> {
    let mut binds: Binds = Vec::new();
    let mut wheres: Vec<String> = Vec::new();
    if let Some(a) = active {
        binds.push(some(if a { "true" } else { "false" }));
        wheres.push(format!("c.\"isActive\" = ${}::boolean", binds.len()));
    }
    if let Some(q) = search {
        binds.push(some(&format!("%{q}%")));
        wheres.push(format!("c.code ILIKE ${}", binds.len()));
    }
    let where_sql = if wheres.is_empty() {
        String::new()
    } else {
        format!("WHERE {} ", wheres.join(" AND "))
    };
    let select = format!(
        "SELECT ({} || jsonb_build_object('_count', jsonb_build_object('redemptions', \
         (SELECT count(*) FROM \"CouponRedemption\" r WHERE r.\"couponId\" = c.id)))) \
         FROM \"Coupon\" c {where_sql}ORDER BY c.\"createdAt\" DESC, c.id DESC \
         LIMIT ${}::int OFFSET ${}::int",
        obj_json("c.", COUPON),
        binds.len() + 1,
        binds.len() + 2,
    );
    let count = format!("SELECT count(*)::text FROM \"Coupon\" c {where_sql}");
    paged(conn, select, count, &binds, limit, skip).await
}

/// POST /api/billing/coupons (advisory lock + exact value text;
/// duplicate code = Node 409).
#[allow(clippy::too_many_arguments)]
pub async fn create_coupon(
    conn: &mut PgConnection,
    code: &str,
    ty: &str,
    value: f64,
    duration: &str,
    duration_months: Option<i64>,
    plan_ids: &[String],
    max_redemptions: Option<i64>,
    expires_at: Option<&str>,
    is_active: bool,
) -> Result<Value, ApiError> {
    let value_text = money_text(value).map_err(|m| ApiError(HttpError::bad_request(m)))?;
    if value_text == "0.00" {
        return Err(ApiError(HttpError::bad_request(
            "Coupon value must be at least 0.01",
        )));
    }
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1))")
        .bind(format!("ecomate:coupon-code:{code}"))
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    let now = wall_now();
    let sql = format!(
        "INSERT INTO \"Coupon\" (id, code, type, value, duration, \"durationMonths\", \
         \"planIds\", \"maxRedemptions\", \"redeemedCount\", \"expiresAt\", \"isActive\", \
         \"createdAt\", \"updatedAt\") VALUES ($1, $2, $3::\"CouponType\", $4::numeric, \
         $5::\"CouponDuration\", $6::int, $7::text[], $8::int, 0, \
         ($9::timestamptz AT TIME ZONE 'UTC'), $10::boolean, $11::timestamp, $11::timestamp) \
         RETURNING {}",
        obj_json("", COUPON)
    );
    let plan_ids_text = format!(
        "{{{}}}",
        plan_ids
            .iter()
            .map(|p| format!("\"{}\"", p.replace('\\', "\\\\").replace('"', "\\\"")))
            .collect::<Vec<_>>()
            .join(",")
    );
    let binds: Binds = vec![
        some(&new_id()),
        some(code),
        some(ty),
        some(&value_text),
        some(duration),
        duration_months.map(|n| n.to_string()),
        some(&plan_ids_text),
        max_redemptions.map(|n| n.to_string()),
        expires_at.map(str::to_string),
        some(if is_active { "true" } else { "false" }),
        some(&now),
    ];
    let mut q = sqlx::query_scalar::<_, Value>(sqlx::AssertSqlSafe(sql.as_str()));
    for b in &binds {
        q = q.bind(b.as_deref());
    }
    q.fetch_one(conn).await.map_err(|e| {
        if e.as_database_error()
            .is_some_and(|d| d.code().as_deref() == Some("23505"))
        {
            ApiError(HttpError::conflict(
                "A coupon with this code already exists",
            ))
        } else {
            db_err(e)
        }
    })
}

/// PATCH /api/billing/coupons/{id} (FOR UPDATE + cap guard).
pub async fn update_coupon(
    conn: &mut PgConnection,
    id: &str,
    is_active: Option<bool>,
    max_redemptions: Option<i64>,
    expires_at: Option<&str>,
) -> Result<Value, ApiError> {
    let before_sql = format!(
        "SELECT {} FROM \"Coupon\" WHERE id = $1 LIMIT 1 FOR UPDATE",
        obj_json("", COUPON)
    );
    let before = fetch_json_one(conn, &before_sql, &[some(id)]).await?;
    let Some(before) = before else {
        return Err(ApiError::not_found("Coupon"));
    };
    let redeemed = before["redeemedCount"].as_i64().unwrap_or(0);
    if let Some(cap) = max_redemptions
        && cap < redeemed
    {
        return Err(ApiError(HttpError::bad_request(
            "maxRedemptions cannot be below the redeemed count",
        )));
    }
    let mut binds: Binds = Vec::new();
    let mut clauses: Vec<String> = Vec::new();
    if let Some(a) = is_active {
        binds.push(some(if a { "true" } else { "false" }));
        clauses.push(format!("\"isActive\" = ${}::boolean", binds.len()));
    }
    if let Some(cap) = max_redemptions {
        binds.push(some(&cap.to_string()));
        clauses.push(format!("\"maxRedemptions\" = ${}::int", binds.len()));
    }
    if let Some(exp) = expires_at {
        binds.push(some(exp));
        clauses.push(format!(
            "\"expiresAt\" = (${}::timestamptz AT TIME ZONE 'UTC')",
            binds.len()
        ));
    }
    binds.push(some(&wall_now()));
    clauses.push(format!("\"updatedAt\" = ${}::timestamp", binds.len()));
    binds.push(some(id));
    let id_param = binds.len();
    let guard = if let Some(cap) = max_redemptions {
        binds.push(some(&cap.to_string()));
        format!(" AND \"redeemedCount\" <= ${}::int", binds.len())
    } else {
        String::new()
    };
    let sql = format!(
        "UPDATE \"Coupon\" SET {} WHERE id = ${id_param}{guard} RETURNING {}",
        clauses.join(", "),
        obj_json("", COUPON)
    );
    match fetch_json_one(conn, &sql, &binds).await? {
        Some(row) => Ok(row),
        None if max_redemptions.is_some() => Err(ApiError(HttpError::bad_request(
            "maxRedemptions cannot be below the redeemed count",
        ))),
        None => Err(ApiError::not_found("Coupon")),
    }
}

/// DELETE /api/billing/coupons/{id} — only never-redeemed coupons
/// delete; redeemed ones keep their history (disable instead).
pub async fn delete_coupon(conn: &mut PgConnection, id: &str) -> Result<Value, ApiError> {
    let counts = fetch_json_one(
        conn,
        "SELECT jsonb_build_object(\
         'exists', (SELECT count(*) FROM \"Coupon\" WHERE id = $1), \
         'redemptions', (SELECT count(*) FROM \"CouponRedemption\" WHERE \"couponId\" = $1))",
        &[some(id)],
    )
    .await?
    .unwrap_or_else(|| json!({}));
    if counts["exists"].as_i64().unwrap_or(0) == 0 {
        return Err(ApiError::not_found("Coupon"));
    }
    if counts["redemptions"].as_i64().unwrap_or(0) > 0 {
        return Err(ApiError(HttpError::conflict(
            "Coupon has redemptions; disable it instead of deleting",
        )));
    }
    let deleted = fetch_json_one(
        conn,
        "DELETE FROM \"Coupon\" WHERE id = $1 RETURNING to_jsonb(id)",
        &[some(id)],
    )
    .await?;
    if deleted.is_none() {
        return Err(ApiError::not_found("Coupon"));
    }
    Ok(json!({ "id": id, "deleted": true }))
}

/// GET enforcement/postpaid/{tenantId} — grants newest first.
pub async fn list_grants(conn: &mut PgConnection, tenant_id: &str) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        "SELECT {} FROM \"PostpaidGrant\" WHERE \"tenantId\"::text = $1::text \
         ORDER BY \"createdAt\" DESC, id DESC LIMIT 200",
        obj_json("", GRANT)
    );
    fetch_json(conn, &sql, &[some(tenant_id)]).await
}

/// GET enforcement/trusted-postpaid/{tenantId} status view.
pub async fn trusted_status(conn: &mut PgConnection, tenant_id: &str) -> Result<Value, ApiError> {
    let grant_sql = format!(
        "SELECT {} FROM \"PostpaidGrant\" WHERE \"tenantId\"::text = $1::text AND metric = $2 LIMIT 1",
        obj_json("", GRANT)
    );
    let grant = fetch_json_one(conn, &grant_sql, &[some(tenant_id), some("*")]).await?;
    let unpaid = if grant.is_some() {
        let rows = fetch_json(
            conn,
            "SELECT metadata FROM \"Invoice\" WHERE \"tenantId\"::text = $1::text AND status = 'OPEN' \
             AND (metadata->>'trustedDepositKind' = $2 OR metadata->>'trustedDepositKind' = $3)",
            &[some(tenant_id), some("initial"), some("topup")],
        )
        .await?;
        let sum: f64 = rows
            .iter()
            .filter(|m| m.get("trustedDepositAppliedAt").is_none_or(Value::is_null))
            .map(|m| money_f64(&m["trustedDepositAmount"]).max(0.0))
            .sum();
        round2(sum)
    } else {
        0.0
    };
    let peak = round2(
        grant
            .as_ref()
            .map_or(0.0, |g| money_f64(&g["peakMonthlyAmount"])),
    );
    Ok(json!({
        "enabled": grant.as_ref().is_some_and(|g| g["revokedAt"].is_null()),
        "depositHeld": num(round2(grant.as_ref().map_or(0.0, |g| money_f64(&g["depositHeldAmount"])))),
        "peakMonthly": num(peak),
        "requiredDeposit": num(peak),
        "unpaidDepositDue": num(unpaid),
        "currency": "BDT",
        "reason": grant.as_ref().map_or(Value::Null, |g| g["reason"].clone()),
        "grantedAt": grant.as_ref().map_or(Value::Null, |g| g["createdAt"].clone()),
    }))
}

/// GET enforcement/offers — coupons, optionally active only.
pub async fn list_offers(
    conn: &mut PgConnection,
    active_only: bool,
) -> Result<Vec<Value>, ApiError> {
    let sql = if active_only {
        format!(
            "SELECT {} FROM \"Coupon\" WHERE \"isActive\" = $1::boolean \
             ORDER BY \"createdAt\" DESC, id DESC LIMIT 200",
            obj_json("", COUPON)
        )
    } else {
        format!(
            "SELECT {} FROM \"Coupon\" ORDER BY \"createdAt\" DESC, id DESC LIMIT 200",
            obj_json("", COUPON)
        )
    };
    let binds: Binds = if active_only {
        vec![some("true")]
    } else {
        Vec::new()
    };
    fetch_json(conn, &sql, &binds).await
}

/// GET enforcement/refunds console list.
pub async fn list_refunds(
    conn: &mut PgConnection,
    status: Option<&str>,
) -> Result<Vec<Value>, ApiError> {
    list_by_status(conn, "RefundRequest", REFUND, status).await
}

/// GET enforcement/deposits console list.
pub async fn list_deposits(
    conn: &mut PgConnection,
    status: Option<&str>,
) -> Result<Vec<Value>, ApiError> {
    list_by_status(conn, "PrepaidDeposit", DEPOSIT, status).await
}

async fn list_by_status(
    conn: &mut PgConnection,
    table: &'static str,
    cols: &[Col],
    status: Option<&str>,
) -> Result<Vec<Value>, ApiError> {
    let (sql, binds) = match status {
        Some(s) => (
            format!(
                "SELECT {} FROM \"{table}\" WHERE status::text = $1 \
                 ORDER BY \"createdAt\" DESC, id DESC LIMIT 200",
                obj_json("", cols)
            ),
            vec![some(s)],
        ),
        None => (
            format!(
                "SELECT {} FROM \"{table}\" ORDER BY \"createdAt\" DESC, id DESC LIMIT 200",
                obj_json("", cols)
            ),
            Vec::new(),
        ),
    };
    fetch_json(conn, &sql, &binds).await
}
