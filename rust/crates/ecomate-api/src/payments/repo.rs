//! Payments SQL: parameterized, tenant_id=$1::uuid on every table,
//! money ::text exact Decimal, order row FOR UPDATE before money
//! checks. Node evidence: payments-drizzle.repository.ts
//! (listPayments / effectiveSettingsInputs / createPayment /
//! verifyPayment money closures) + payments.service.ts dedupe.
//! Post-commit legs (journal posting, COD alert, analytics cache,
//! bridge notify, WS publish) have no seam in this state yet —
//! named gap, never faked; ledger + order status + overpay grant
//! commit here exactly as Node's tx.

use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection, Row};
use uuid::Uuid;

use super::dto::{ApiError, CreatePaymentBody, dec_text, parse_payment_settings, round2};
use ecomate_core::error::HttpError;

pub(crate) const TS: &str = "'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'";
pub(crate) const NOW: &str = "(now() AT TIME ZONE 'UTC')";

pub(crate) fn db_err(e: sqlx::Error) -> ApiError {
    // Unique violation (tenant, transactionId, gatewayCode) /
    // providerPaymentId: Node surfaces coded P2002 as 500-shape;
    // conflict is the honest client answer for a duplicate txn.
    if e.as_database_error()
        .is_some_and(|d| d.code().as_deref() == Some("23505"))
    {
        return ApiError::conflict("A payment with this transaction ID already exists");
    }
    tracing::error!(error = %e, "payments query failed");
    ApiError(HttpError::internal())
}

/// Payment row JSON, Prisma scalar set in schema order.
pub(crate) fn payment_json(a: &str) -> String {
    format!(
        "jsonb_build_object('tenantId',{a}.tenant_id,'id',{a}.id,\
         'orderId',{a}.\"orderId\",'gatewayCode',{a}.\"gatewayCode\",\
         'accountId',{a}.\"accountId\",'amount',{a}.amount::text,\
         'transactionId',{a}.\"transactionId\",\
         'providerPaymentId',{a}.\"providerPaymentId\",\
         'screenshot',{a}.screenshot,'account',{a}.account,\
         'recordedBy',{a}.\"recordedBy\",'submittedBy',{a}.\"submittedBy\",\
         'recordedAt',to_char({a}.\"recordedAt\",{TS}),\
         'status',{a}.status::text,'verifiedBy',{a}.\"verifiedBy\",\
         'verifiedAt',to_char({a}.\"verifiedAt\",{TS}),\
         'verificationSource',{a}.\"verificationSource\",'notes',{a}.notes,\
         'feeAmount',{a}.\"feeAmount\"::text,'sourceOrderId',{a}.\"sourceOrderId\",\
         'appliedCreditAmount',{a}.\"appliedCreditAmount\"::text,\
         'sourcePaymentId',{a}.\"sourcePaymentId\",\
         'journalEntryId',{a}.\"journalEntryId\",\
         'reversalJournalEntryId',{a}.\"reversalJournalEntryId\",\
         'createdAt',to_char({a}.\"createdAt\",{TS}))"
    )
}

pub(crate) enum Bind {
    Tenant(Uuid),
    Text(Option<String>),
    Int(i64),
    Bool(bool),
}

pub(crate) fn text(v: Option<&str>) -> Bind {
    Bind::Text(v.map(str::to_string))
}

/// Run SQL returning one `j` jsonb column per row.
pub(crate) async fn rows_json(
    conn: &mut PgConnection,
    sql: String,
    binds: Vec<Bind>,
) -> Result<Vec<Value>, ApiError> {
    let mut q = sqlx::query(AssertSqlSafe(sql.as_str()));
    for b in &binds {
        q = match b {
            Bind::Tenant(t) => q.bind(*t),
            Bind::Text(s) => q.bind(s.as_deref()),
            Bind::Int(n) => q.bind(*n),
            Bind::Bool(v) => q.bind(*v),
        };
    }
    let rows = q.fetch_all(&mut *conn).await.map_err(db_err)?;
    Ok(rows.iter().map(|r| r.get::<Value, _>("j")).collect())
}

/// GET /api/payments — page + count; None = unknown orderNumber.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn list_payments(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    page: i64,
    per_page: i64,
    gateway_code: Option<&str>,
    status: Option<&str>,
    order_id: Option<&str>,
    order_number: Option<&str>,
) -> Result<Option<(Vec<Value>, i64)>, ApiError> {
    let mut order_id = order_id.map(str::to_string);
    if let Some(number) = order_number.filter(|s| !s.is_empty()) {
        let found: Option<String> = sqlx::query_scalar(
            "SELECT id FROM \"Order\" WHERE tenant_id = $1::uuid \
             AND \"displayId\" = $2 LIMIT 1",
        )
        .bind(tenant_id)
        .bind(number)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        match found {
            Some(id) => order_id = Some(id),
            None => return Ok(None),
        }
    }
    let mut binds = vec![Bind::Tenant(tenant_id)];
    let mut where_ = "p.tenant_id = $1::uuid".to_string();
    if let Some(g) = gateway_code.filter(|s| !s.is_empty()) {
        binds.push(text(Some(g)));
        where_ += &format!(" AND p.\"gatewayCode\" = ${}", binds.len());
    }
    if let Some(s) = status.filter(|s| !s.is_empty()) {
        binds.push(text(Some(s)));
        where_ += &format!(" AND p.status = ${}::\"PaymentStatus\"", binds.len());
    } else {
        where_ += " AND p.status <> 'VOID'::\"PaymentStatus\"";
    }
    if let Some(o) = &order_id {
        binds.push(text(Some(o)));
        where_ += &format!(" AND p.\"orderId\" = ${}", binds.len());
    }
    let count_sql = format!("SELECT count(*)::bigint AS total FROM \"Payment\" p WHERE {where_}");
    let mut q = sqlx::query(AssertSqlSafe(count_sql.as_str()));
    for b in &binds {
        q = match b {
            Bind::Tenant(t) => q.bind(*t),
            Bind::Text(s) => q.bind(s.as_deref()),
            _ => q,
        };
    }
    let total: i64 = q.fetch_one(&mut *conn).await.map_err(db_err)?.get("total");
    let limit_at = binds.len() + 1;
    let offset_at = binds.len() + 2;
    binds.push(Bind::Int(per_page));
    binds.push(Bind::Int((page - 1) * per_page));
    let sql = format!(
        "SELECT {} || jsonb_build_object(\
           'order', CASE WHEN o.id IS NULL THEN NULL \
             ELSE jsonb_build_object('displayId', o.\"displayId\") END,\
           'verifier', CASE WHEN v.id IS NULL THEN NULL ELSE \
             jsonb_build_object('id',v.id,'firstName',v.\"firstName\",\
             'lastName',v.\"lastName\") END,\
           'sourceRefunds', COALESCE((SELECT jsonb_agg(\
             jsonb_build_object('id',r.id,'amount',r.amount::text,\
             'status',r.status) ORDER BY r.id) FROM \"Refund\" r \
             WHERE r.tenant_id = $1::uuid AND r.\"sourcePaymentId\" = p.id),\
             '[]'::jsonb),\
           'recorder', CASE WHEN p.\"recordedBy\" LIKE 'staff:%' THEN \
             (SELECT jsonb_build_object('id',u.id,'firstName',u.\"firstName\",\
              'lastName',u.\"lastName\") FROM \"User\" u \
              WHERE u.tenant_id = $1::uuid \
              AND u.id = substring(p.\"recordedBy\" FROM 7) LIMIT 1) \
             ELSE NULL END) AS j \
         FROM \"Payment\" p \
         LEFT JOIN \"Order\" o ON o.id = p.\"orderId\" AND o.tenant_id = $1::uuid \
         LEFT JOIN \"User\" v ON v.id = p.\"verifiedBy\" AND v.tenant_id = $1::uuid \
         WHERE {where_} ORDER BY p.\"createdAt\" DESC, p.id DESC \
         LIMIT ${limit_at} OFFSET ${offset_at}",
        payment_json("p")
    );
    let data = rows_json(conn, sql, binds).await?;
    Ok(Some((data, total)))
}

/// GET /api/payments/settings — global + per-gateway effective.
pub(crate) async fn effective_settings(
    conn: &mut PgConnection,
    tenant_id: Uuid,
) -> Result<Value, ApiError> {
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT key, value FROM \"SystemSetting\" \
         WHERE tenant_id = $1::uuid AND key = ANY($2::text[])",
    )
    .bind(tenant_id)
    .bind(
        super::dto::PAYMENT_SETTING_KEYS
            .iter()
            .map(|s| s.to_string())
            .collect::<Vec<_>>(),
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let global = parse_payment_settings(&rows);
    // Credentials never selected — override columns only.
    let gateways = rows_json(
        conn,
        "SELECT jsonb_build_object('code',code,'name',name,'type',type,\
         'staffAutoVerifiedOverride',\"staffAutoVerifiedOverride\",\
         'editAllowedOverride',\"editAllowedOverride\") AS j \
         FROM \"PaymentGateway\" WHERE tenant_id = $1::uuid \
         ORDER BY \"sortOrder\" ASC, id ASC"
            .to_string(),
        vec![Bind::Tenant(tenant_id)],
    )
    .await?;
    let gateways: Vec<Value> = gateways
        .into_iter()
        .map(|mut g| {
            let eff =
                |key: &str, fallback: bool| g.get(key).and_then(Value::as_bool).unwrap_or(fallback);
            let effective = json!({
                "staffAutoVerified": eff("staffAutoVerifiedOverride", global.staff_auto_verified),
                "editAllowed": eff("editAllowedOverride", global.edit_allowed),
            });
            if let Some(obj) = g.as_object_mut() {
                obj.insert("effective".into(), effective);
            }
            g
        })
        .collect();
    Ok(json!({
        "global": {
            "staffAutoVerified": global.staff_auto_verified,
            "editAllowed": global.edit_allowed,
            "staffRefundsAllowed": global.staff_refunds_allowed,
        },
        "gateways": gateways,
    }))
}

/// Marginal-overpay customer-credit grant (grantFromOverpayment):
/// exact Decimal, reason overpayment:{orderId}, same tx.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn grant_overpay(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    customer_id: &str,
    order_id: &str,
    payment_id: &str,
    order_total: Decimal,
    paid_before: Decimal,
    new_amount: Decimal,
) -> Result<(), ApiError> {
    if new_amount <= Decimal::ZERO {
        return Ok(());
    }
    let excess_before = (paid_before - order_total).max(Decimal::ZERO);
    let excess_after = (paid_before + new_amount - order_total).max(Decimal::ZERO);
    let marginal = round2(excess_after - excess_before);
    if marginal <= Decimal::ZERO {
        return Ok(());
    }
    sqlx::query(
        "INSERT INTO \"CustomerCreditEntry\" \
         (tenant_id, id, \"customerId\", \"orderId\", \"paymentId\", amount, \
          reason, \"createdAt\") \
         VALUES ($1::uuid, $2, $3, $4, $5, $6::numeric, $7, \
                 (now() AT TIME ZONE 'UTC'))",
    )
    .bind(tenant_id)
    .bind(Uuid::new_v4().to_string())
    .bind(customer_id)
    .bind(order_id)
    .bind(payment_id)
    .bind(marginal.to_string())
    .bind(format!("overpayment:{order_id}"))
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

/// Inputs for create (actor resolved in handler).
pub(crate) struct CreateInput<'a> {
    pub order_id: &'a str,
    pub body: &'a CreatePaymentBody,
    pub amount: Decimal,
    pub user_id: Option<&'a str>,
    pub is_staff: bool,
}

/// POST /api/payments/:orderId money closure (Node createPayment +
/// service dedupe, dedupe rechecked inside the order lock).
pub(crate) async fn create_payment(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    input: CreateInput<'_>,
) -> Result<Value, ApiError> {
    let body = input.body;
    sqlx::query("SELECT id FROM \"Order\" WHERE tenant_id = $1::uuid AND id = $2 FOR UPDATE")
        .bind(tenant_id)
        .bind(input.order_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    let order = sqlx::query(
        "SELECT id, \"customerId\", total::text AS total, \
         \"paymentOptionType\"::text AS \"paymentOptionType\", \
         \"partialAmount\"::text AS \"partialAmount\", \"viewToken\" \
         FROM \"Order\" WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(input.order_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(order) = order else {
        return Err(ApiError::not_found("Order not found"));
    };
    let customer_id: Option<String> = order.get("customerId");
    let view_token: Option<String> = order.get("viewToken");
    let owns = input.user_id.is_some() && customer_id.as_deref() == input.user_id;
    let token_ok = body
        .token
        .as_deref()
        .is_some_and(|t| !t.is_empty() && view_token.as_deref() == Some(t));
    if !input.is_staff && !owns && !token_ok {
        // Ownership/token gate is 404, never a 403 leak.
        return Err(ApiError::not_found("Order not found"));
    }
    // Idempotency: same (orderId, gatewayCode, transactionId),
    // status <> VOID; different amount = 409 (Node service).
    let dedupe_txn = body
        .transaction_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            body.idempotency_key
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|k| format!("idem:{k}"))
        });
    if let Some(txn) = &dedupe_txn {
        let existing = rows_json(
            conn,
            format!(
                "SELECT {} AS j FROM \"Payment\" p \
                 WHERE p.tenant_id = $1::uuid AND p.\"orderId\" = $2 \
                 AND p.\"gatewayCode\" = $3 AND p.\"transactionId\" = $4 \
                 AND p.status <> 'VOID'::\"PaymentStatus\" LIMIT 1",
                payment_json("p")
            ),
            vec![
                Bind::Tenant(tenant_id),
                text(Some(input.order_id)),
                text(body.gateway_code.as_deref()),
                text(Some(txn)),
            ],
        )
        .await?;
        if let Some(row) = existing.into_iter().next() {
            let existing_amount = dec_text(
                row.get("amount")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            );
            if existing_amount != round2(input.amount) && existing_amount != input.amount {
                return Err(ApiError::conflict(
                    "A payment with this transaction ID already exists with a different amount",
                ));
            }
            return Ok(row);
        }
    }
    if input.amount == Decimal::ZERO {
        return Err(ApiError::bad("Payment amount must be a non-zero number"));
    }
    if input.amount < Decimal::ZERO && body.notes.as_deref().is_none_or(|n| n.trim().is_empty()) {
        return Err(ApiError::bad(
            "Reason (notes) is required for correction/refund entries",
        ));
    }
    let existing = sqlx::query(
        "SELECT amount::text AS amount, status::text AS status \
         FROM \"Payment\" WHERE tenant_id = $1::uuid AND \"orderId\" = $2",
    )
    .bind(tenant_id)
    .bind(input.order_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let payment_option: Option<String> = order.get("paymentOptionType");
    let partial: Option<String> = order.get("partialAmount");
    if payment_option.as_deref() == Some("PARTIAL_PAYMENT")
        && existing.is_empty()
        && let Some(required) = partial
    {
        let required_dec = dec_text(Some(required.clone()));
        if input.amount < required_dec {
            return Err(ApiError::bad(format!(
                "Initial payment for partial payment order must be at least ৳{}",
                required_dec.normalize()
            )));
        }
    }
    let setting_rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT key, value FROM \"SystemSetting\" \
         WHERE tenant_id = $1::uuid AND key = ANY($2::text[])",
    )
    .bind(tenant_id)
    .bind(
        super::dto::PAYMENT_SETTING_KEYS
            .iter()
            .map(|s| s.to_string())
            .collect::<Vec<_>>(),
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let global = parse_payment_settings(&setting_rows);
    let gateway_code = body.gateway_code.as_deref().unwrap_or_default();
    if input.is_staff && gateway_code.trim().is_empty() {
        return Err(ApiError::bad("Payment gateway is required"));
    }
    let gateway = if gateway_code.is_empty() {
        None
    } else {
        sqlx::query(
            "SELECT code, type, \"accountId\", \"staffAutoVerifiedOverride\" \
             FROM \"PaymentGateway\" \
             WHERE tenant_id = $1::uuid AND code = $2 LIMIT 1",
        )
        .bind(tenant_id)
        .bind(gateway_code)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?
    };
    if input.is_staff && gateway.is_none() {
        return Err(ApiError::bad(format!(
            "Unknown payment gateway \"{gateway_code}\". Configure it in Settings → Payment Gateways."
        )));
    }
    let (gateway_type, gateway_account, override_auto) = match &gateway {
        Some(g) => (
            g.get::<String, _>("type"),
            g.get::<Option<String>, _>("accountId"),
            g.get::<Option<bool>, _>("staffAutoVerifiedOverride"),
        ),
        None => (String::new(), None, None),
    };
    let staff_auto_verified = override_auto.unwrap_or(global.staff_auto_verified);
    let is_manual = gateway.is_none() || gateway_type == "manual";
    let account_id = if let Some(supplied) = body.account_id.as_deref().filter(|s| !s.is_empty()) {
        super::repo_gateway_write::assert_eligible_account(conn, tenant_id, supplied, "Account")
            .await?;
        Some(supplied.to_string())
    } else {
        gateway_account
    };
    if is_manual
        && !input.is_staff
        && account_id.is_none()
        && body.account.as_deref().is_none_or(|a| a.trim().is_empty())
    {
        return Err(ApiError::bad(
            "Account is required for manual gateway payments",
        ));
    }
    let auto_verified = input.is_staff && staff_auto_verified;
    let status = if is_manual && !auto_verified {
        "PENDING"
    } else {
        "PAID"
    };
    let stored_txn = body
        .transaction_id
        .clone()
        .filter(|t| !t.trim().is_empty())
        .or_else(|| dedupe_txn.clone());
    if status == "PENDING" && stored_txn.as_deref().is_none_or(|t| t.trim().is_empty()) {
        return Err(ApiError::bad(
            "Transaction ID is required for payments awaiting verification",
        ));
    }
    let stored_amount = round2(input.amount);
    let recorded_by = if input.is_staff {
        input.user_id.map(|u| format!("staff:{u}"))
    } else {
        None
    };
    let submitted_by = recorded_by
        .clone()
        .or_else(|| customer_id.as_ref().map(|c| format!("customer:{c}")));
    let verified_by = if auto_verified { input.user_id } else { None };
    let rows = rows_json(
        conn,
        format!(
            "INSERT INTO \"Payment\" p (tenant_id, id, \"orderId\", \
             \"gatewayCode\", \"accountId\", amount, \"transactionId\", \
             \"providerPaymentId\", screenshot, account, \"recordedBy\", \
             \"submittedBy\", \"recordedAt\", status, \"verifiedBy\", \
             \"verifiedAt\", \"verificationSource\", notes, \"feeAmount\", \
             \"sourceOrderId\", \"appliedCreditAmount\", \"sourcePaymentId\", \
             \"journalEntryId\", \"reversalJournalEntryId\", \"createdAt\") \
             VALUES ($1::uuid, $2, $3, $4, $5, $6::numeric, $7, NULL, $8, \
             $9, $10, $11, {NOW}, $12::\"PaymentStatus\", $13, \
             {}, $14, $15, NULL, NULL, NULL, NULL, NULL, NULL, {NOW}) \
             RETURNING {} AS j",
            if verified_by.is_some() { NOW } else { "NULL" },
            payment_json("p")
        ),
        vec![
            Bind::Tenant(tenant_id),
            text(Some(&Uuid::new_v4().to_string())),
            text(Some(input.order_id)),
            text(body.gateway_code.as_deref()),
            text(account_id.as_deref()),
            text(Some(&stored_amount.to_string())),
            text(stored_txn.as_deref()),
            text(body.screenshot.as_deref()),
            text(body.account.as_deref()),
            text(recorded_by.as_deref()),
            text(submitted_by.as_deref()),
            text(Some(status)),
            text(verified_by),
            text(if status == "PAID" { Some("auto") } else { None }),
            text(body.notes.as_deref()),
        ],
    )
    .await?;
    let created = rows
        .into_iter()
        .next()
        .ok_or_else(|| ApiError(HttpError::internal()))?;
    if let (Some(customer), Some(payment_id)) = (
        customer_id.as_deref(),
        created.get("id").and_then(Value::as_str),
    ) {
        let paid_before: Decimal = existing
            .iter()
            .filter(|p| p.get::<String, _>("status") == "PAID")
            .map(|p| dec_text(p.get("amount")))
            .sum();
        grant_overpay(
            conn,
            tenant_id,
            customer,
            input.order_id,
            payment_id,
            dec_text(order.get("total")),
            paid_before,
            if status == "PAID" {
                stored_amount
            } else {
                Decimal::ZERO
            },
        )
        .await?;
    }
    Ok(created)
}
