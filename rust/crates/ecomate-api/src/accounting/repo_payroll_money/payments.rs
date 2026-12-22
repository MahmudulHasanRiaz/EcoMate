use super::*;

/// Payment create input (amount already exact-rounded by handler).
pub struct PaymentInput<'a> {
    /// Exact amount, HALF_UP 2dp once.
    pub amount: Decimal,
    /// Gateway code (method).
    pub method: Option<&'a str>,
    /// Explicit CoA account id.
    pub account_id: Option<&'a str>,
    /// Reference number.
    pub reference_no: Option<&'a str>,
    /// Note.
    pub note: Option<&'a str>,
}

async fn payment_and_payslip(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    payment_id: &str,
    payslip_id: &str,
) -> Result<Value, ApiError> {
    let sql = format!(
        "SELECT {PAYMENT_JSON} AS j FROM \"PayrollPayment\" pay \
         WHERE pay.tenant_id = $1::uuid AND pay.id = $2 LIMIT 1"
    );
    let payment: Value = sqlx::query_scalar(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(payment_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
    let sql = format!(
        "SELECT {PAYSLIP_JSON} AS j FROM \"Payslip\" p \
         WHERE p.tenant_id = $1::uuid AND p.id = $2 LIMIT 1"
    );
    let payslip: Value = sqlx::query_scalar(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(payslip_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(json!({ "payment": payment, "payslip": payslip }))
}

/// createPaymentMoney: guard, live-sum, gateway/account
/// resolution and status flip in one tx under the payslip lock.
/// Journal leg: honest 501 before commit when an account
/// resolves (see module doc) — no partial money movement.
pub async fn create_payment(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    payslip_id: &str,
    input: &PaymentInput<'_>,
    actor_id: Option<&str>,
) -> Result<Value, ApiError> {
    let slip = sqlx::query(
        "SELECT p.status::text AS status, p.\"netPay\"::text AS net_pay \
         FROM \"Payslip\" p WHERE p.tenant_id = $1::uuid AND p.id = $2 \
         LIMIT 1 FOR UPDATE OF p",
    )
    .bind(tenant_id)
    .bind(payslip_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(slip) = slip else {
        return Err(not_found(format!("Payslip with ID {payslip_id} not found")));
    };
    let status: String = slip.get("status");
    if ["draft", "reviewed", "cancelled"].contains(&status.as_str()) {
        return Err(bad("Payslip must be approved before payment".to_string()));
    }
    let amount = round_money(input.amount);
    let paid_so_far: String = sqlx::query_scalar(
        "SELECT COALESCE(SUM(amount), 0)::text FROM \"PayrollPayment\" \
         WHERE tenant_id = $1::uuid AND \"payslipId\" = $2 \
         AND \"voidedAt\" IS NULL",
    )
    .bind(tenant_id)
    .bind(payslip_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let paid_so_far = parse_dec(&paid_so_far);
    let net_pay = parse_dec(&slip.get::<String, _>("net_pay"));
    if paid_so_far + amount > net_pay {
        return Err(bad("Payment exceeds net pay".to_string()));
    }

    let mut gateway_account_id: Option<String> = None;
    if let Some(method) = input.method {
        if method.trim().is_empty() {
            return Err(bad("Payment gateway is required".to_string()));
        }
        let gw: Option<Option<String>> = sqlx::query_scalar(
            "SELECT \"accountId\" FROM \"PaymentGateway\" \
             WHERE tenant_id = $1::uuid AND code = $2 LIMIT 1",
        )
        .bind(tenant_id)
        .bind(method)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        let Some(account_id) = gw else {
            return Err(bad(format!(
                "Unknown payment gateway \"{method}\". Configure it in Settings → Payment Gateways."
            )));
        };
        gateway_account_id = account_id;
    }
    let mut account_id: Option<String> = gateway_account_id;
    if let Some(explicit) = input.account_id {
        let acct = sqlx::query(
            "SELECT name, type::text AS type, \"isGroup\", \"isActive\" \
             FROM \"Account\" WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1",
        )
        .bind(tenant_id)
        .bind(explicit)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        let Some(acct) = acct else {
            return Err(not_found(format!("Account {explicit} not found")));
        };
        if acct.get::<String, _>("type") != "asset"
            || acct.get::<bool, _>("isGroup")
            || !acct.get::<bool, _>("isActive")
        {
            return Err(bad(format!(
                "Account \"{}\" is not an active, non-group Asset account (Cash/Bank)",
                acct.get::<String, _>("name")
            )));
        }
        account_id = Some(explicit.to_string());
    }

    if account_id.is_some() {
        // Journal leg unproven (PaymentJournalService absent
        // from evidence): refuse whole tx, never fake/skip.
        return Err(ApiError::not_ported(
            "payroll payment journal leg (PaymentJournalService.tryPostPayrollPayment)",
        ));
    }

    let payment_id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO \"PayrollPayment\" (tenant_id, id, \"payslipId\", \
         amount, \"paidAt\", method, \"accountId\", \"referenceNo\", note, \
         \"recordedById\", \"createdAt\") VALUES ($1::uuid, $2, $3, \
         $4::numeric, (now() AT TIME ZONE 'UTC'), $5, $6, $7, $8, $9, \
         (now() AT TIME ZONE 'UTC'))",
    )
    .bind(tenant_id)
    .bind(&payment_id)
    .bind(payslip_id)
    .bind(dec(amount))
    .bind(input.method)
    .bind(account_id.as_deref())
    .bind(input.reference_no)
    .bind(input.note)
    .bind(actor_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;

    let paid = paid_so_far + amount >= net_pay;
    let updated = if paid {
        sqlx::query(
            "UPDATE \"Payslip\" SET status = 'paid', \
             \"paidAt\" = (now() AT TIME ZONE 'UTC'), \
             \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
             WHERE tenant_id = $1::uuid AND id = $2 \
             AND status IN ('approved', 'partially_paid', 'paid') RETURNING id",
        )
        .bind(tenant_id)
        .bind(payslip_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?
    } else {
        sqlx::query(
            "UPDATE \"Payslip\" SET status = 'partially_paid', \
             \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
             WHERE tenant_id = $1::uuid AND id = $2 \
             AND status IN ('approved', 'partially_paid', 'paid') RETURNING id",
        )
        .bind(tenant_id)
        .bind(payslip_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?
    };
    if updated.is_none() {
        return Err(ApiError(HttpError::internal()));
    }
    payment_and_payslip(conn, tenant_id, &payment_id, payslip_id).await
}

/// voidPaymentMoney: void + status recompute, payslip-locked,
/// conditional on voidedAt IS NULL. Journal reversal leg:
/// honest 501 before commit when journalEntryId is present.
pub async fn void_payment(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    payslip_id: &str,
    payment_id: &str,
    reason: &str,
    actor_id: Option<&str>,
) -> Result<Value, ApiError> {
    let slip = sqlx::query(
        "SELECT p.\"netPay\"::text AS net_pay FROM \"Payslip\" p \
         WHERE p.tenant_id = $1::uuid AND p.id = $2 \
         LIMIT 1 FOR UPDATE OF p",
    )
    .bind(tenant_id)
    .bind(payslip_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(slip) = slip else {
        return Err(not_found(format!("Payslip with ID {payslip_id} not found")));
    };
    let pay = sqlx::query(
        "SELECT pay.\"payslipId\" AS payslip_id, \
         pay.\"voidedAt\" IS NOT NULL AS voided, pay.\"journalEntryId\" \
         AS journal_entry_id \
         FROM \"PayrollPayment\" pay \
         WHERE pay.tenant_id = $1::uuid AND pay.id = $2 \
         LIMIT 1 FOR UPDATE OF pay",
    )
    .bind(tenant_id)
    .bind(payment_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(pay) = pay else {
        return Err(not_found(format!("Payment with ID {payment_id} not found")));
    };
    if pay.get::<String, _>("payslip_id") != payslip_id {
        return Err(not_found(format!("Payment with ID {payment_id} not found")));
    }
    if pay.get::<bool, _>("voided") {
        return Err(bad("Payment is already voided".to_string()));
    }
    if pay.get::<Option<String>, _>("journal_entry_id").is_some() {
        return Err(ApiError::not_ported(
            "payroll payment journal reversal leg (PaymentJournalService.tryReversePayrollPayment)",
        ));
    }

    let voided = sqlx::query(
        "UPDATE \"PayrollPayment\" SET \
         \"voidedAt\" = (now() AT TIME ZONE 'UTC'), \
         \"voidedById\" = $3, \"voidReason\" = $4 \
         WHERE tenant_id = $1::uuid AND id = $2 AND \"voidedAt\" IS NULL \
         RETURNING id",
    )
    .bind(tenant_id)
    .bind(payment_id)
    .bind(actor_id)
    .bind(reason)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if voided.is_none() {
        return Err(bad("Payment is already voided".to_string()));
    }

    let total_valid: String = sqlx::query_scalar(
        "SELECT COALESCE(SUM(amount), 0)::text FROM \"PayrollPayment\" \
         WHERE tenant_id = $1::uuid AND \"payslipId\" = $2 \
         AND \"voidedAt\" IS NULL",
    )
    .bind(tenant_id)
    .bind(payslip_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let total_valid = parse_dec(&total_valid);
    let net_pay = parse_dec(&slip.get::<String, _>("net_pay"));
    let status = if total_valid >= net_pay {
        "paid"
    } else if total_valid > Decimal::ZERO {
        "partially_paid"
    } else {
        "approved"
    };
    // Node: paidAt = now when paid, else NULL.
    let paid_at_sql = if status == "paid" {
        "(now() AT TIME ZONE 'UTC')"
    } else {
        "NULL"
    };
    // status is one of three fixed literals (enum column: a
    // text bind would not coerce, a literal does).
    let sql = format!(
        "UPDATE \"Payslip\" SET status = '{status}', \
         \"paidAt\" = {paid_at_sql}, \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2 RETURNING id"
    );
    sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(payslip_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
    payment_and_payslip(conn, tenant_id, payment_id, payslip_id).await
}
