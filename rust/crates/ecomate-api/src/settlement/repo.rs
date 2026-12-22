//! Wave 10 settlement SQL: commission purposes, v2 rules list/get,
//! legacy rules CRUD, legacy earnings list, customer credit
//! profile. Node: commissions-drizzle.repository.ts +
//! customer-credit-drizzle.repository.ts (main 69d487c).
//! tenant_id binds Uuid; money ::text exact. Remaining legs
//! (reports, reverse, courier settlement, apply-credit) stay
//! honest 501 — see SETTLEMENT-COVERAGE.md.

use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection, Row};
use uuid::Uuid;

use super::dto::ApiError;
use ecomate_core::error::HttpError;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "settlement query failed");
    ApiError(HttpError::internal())
}

fn not_found(msg: &str) -> ApiError {
    ApiError(HttpError::not_found(msg.to_string()))
}

/// Commissionable purposes from OrderStatus (Node exact).
pub async fn purposes(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    names: &[&str],
) -> Result<Vec<Value>, ApiError> {
    let names: Vec<String> = names.iter().map(|s| s.to_string()).collect();
    let rows = sqlx::query(
        "SELECT jsonb_build_object('id',id,'name',name,'color',color) AS j \
         FROM \"OrderStatus\" WHERE tenant_id = $1::uuid AND name = ANY($2::text[]) \
         ORDER BY \"sortOrder\" ASC, id ASC",
    )
    .bind(tenant_id)
    .bind(&names)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(rows.iter().map(|r| r.get("j")).collect())
}

const RULE_V2_JSON: &str = "jsonb_build_object(\
 'tenantId',r.tenant_id,'id',r.id,'employeeId',r.\"employeeId\",'name',r.name,\
 'purpose',r.purpose,'amountType',r.\"amountType\"::text,'amount',r.amount::text,\
 'valueBasis',r.\"valueBasis\",'minOrderAmount',r.\"minOrderAmount\"::text,\
 'capPerOrder',r.\"capPerOrder\"::text,'minimumCount',r.\"minimumCount\",\
 'thresholdPeriod',r.\"thresholdPeriod\",'effectiveFrom',to_char(r.\"effectiveFrom\" + interval '6 hours','YYYY-MM-DD'),\
 'effectiveTo',to_char(r.\"effectiveTo\" + interval '6 hours','YYYY-MM-DD'),'isActive',r.\"isActive\",\
 'createdById',r.\"createdById\",'createdAt',r.\"createdAt\",'updatedAt',r.\"updatedAt\",\
 'employee',CASE WHEN e.id IS NULL THEN NULL ELSE jsonb_build_object(\
 'id',e.id,'employeeId',e.\"employeeId\",'betterAuthUserId',e.\"betterAuthUserId\",\
 'profilePictureUrl',e.\"profilePictureUrl\",\
 'department',CASE WHEN d.name IS NULL THEN NULL ELSE \
 jsonb_build_object('name',d.name) END,\
 'displayName',NULLIF(TRIM(COALESCE(up.\"firstName\",'') || ' ' || \
 COALESCE(up.\"lastName\",'')),'')) END)";

const RULE_V2_FROM: &str = "FROM \"CommissionRuleV2\" r \
 LEFT JOIN \"Employee\" e ON e.id = r.\"employeeId\" AND e.tenant_id = $1::uuid \
 LEFT JOIN \"Department\" d ON d.id = e.\"departmentId\" AND d.tenant_id = $1::uuid \
 LEFT JOIN \"UserProfile\" up ON up.\"betterAuthUserId\" = e.\"betterAuthUserId\" \
 AND up.tenant_id = $1::uuid";

/// describeRule (Node commission-math.ts verbatim).
#[allow(clippy::too_many_arguments)]
pub fn describe_rule(
    employee_name: Option<&str>,
    purpose: &str,
    amount_type: &str,
    amount: Decimal,
    minimum_count: Option<i64>,
    threshold_period: Option<&str>,
    min_order_amount: Option<Decimal>,
    cap_per_order: Option<Decimal>,
) -> String {
    let who = employee_name.unwrap_or("This employee");
    let two = |d: Decimal| {
        format!(
            "{:.2}",
            d.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
        )
    };
    let value = if amount_type == "fixed" {
        format!("৳{} per qualifying {purpose} order", two(amount))
    } else {
        format!(
            "{}% of the order total for each qualifying {purpose} order",
            two(amount)
        )
    };
    let mut parts = vec![format!("{who} earns {value}")];
    if let (Some(min), Some(period)) = (minimum_count, threshold_period)
        && min != 0
    {
        parts.push(format!(
            "after completing {min} qualifying {purpose} orders each {period} \
             (the first {min} do not pay; from order #{} onward)",
            min + 1
        ));
    }
    if let Some(min) = min_order_amount {
        parts.push(format!("for orders of at least ৳{}", two(min)));
    }
    if let Some(cap) = cap_per_order {
        parts.push(format!("(capped at ৳{} per order)", two(cap)));
    }
    format!("{}.", parts.join(" "))
}

fn dec(v: &Value) -> Option<Decimal> {
    v.as_str().and_then(|s| s.parse().ok())
}

fn num(v: &Value) -> Value {
    match dec(v) {
        Some(d) => serde_json::from_str::<Value>(&d.normalize().to_string()).unwrap_or_default(),
        None => Value::Null,
    }
}

fn dhaka_day(v: &Value) -> Value {
    match v.as_str() {
        Some(s) if s.len() >= 10 => json!(s[..10].to_string()),
        _ => Value::Null,
    }
}

/// Node CommissionRulesService.toResponse shape.
pub fn rule_v2_response(rule: &Value) -> Value {
    let employee = rule.get("employee");
    let display_name = employee
        .and_then(|e| e.get("displayName"))
        .and_then(Value::as_str);
    let amount = dec(rule.get("amount").unwrap_or(&Value::Null)).unwrap_or(Decimal::ZERO);
    json!({
        "id": rule.get("id"),
        "employeeId": rule.get("employeeId"),
        "employeeName": display_name,
        "employeeCode": employee.and_then(|e| e.get("employeeId")),
        "department": employee
            .and_then(|e| e.get("department"))
            .and_then(|d| d.get("name")),
        "avatar": employee.and_then(|e| e.get("profilePictureUrl")),
        "name": rule.get("name"),
        "purpose": rule.get("purpose"),
        "amountType": rule.get("amountType"),
        "amount": num(rule.get("amount").unwrap_or(&Value::Null)),
        "valueBasis": rule.get("valueBasis"),
        "minOrderAmount": num(rule.get("minOrderAmount").unwrap_or(&Value::Null)),
        "capPerOrder": num(rule.get("capPerOrder").unwrap_or(&Value::Null)),
        "minimumCount": rule.get("minimumCount"),
        "thresholdPeriod": rule.get("thresholdPeriod"),
        "effectiveFrom": dhaka_day(rule.get("effectiveFrom").unwrap_or(&Value::Null)),
        "effectiveTo": dhaka_day(rule.get("effectiveTo").unwrap_or(&Value::Null)),
        "isActive": rule.get("isActive"),
        "createdAt": rule.get("createdAt"),
        "summary": describe_rule(
            display_name,
            rule.get("purpose").and_then(Value::as_str).unwrap_or_default(),
            rule.get("amountType").and_then(Value::as_str).unwrap_or_default(),
            amount,
            rule.get("minimumCount").and_then(Value::as_i64),
            rule.get("thresholdPeriod").and_then(Value::as_str),
            dec(rule.get("minOrderAmount").unwrap_or(&Value::Null)),
            dec(rule.get("capPerOrder").unwrap_or(&Value::Null)),
        ),
    })
}

/// V2 rules list (employeeId/isActive filters, Node order).
pub async fn list_rules_v2(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    employee_id: Option<&str>,
    is_active: Option<bool>,
) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        "SELECT {RULE_V2_JSON} AS j {RULE_V2_FROM} \
         WHERE r.tenant_id = $1::uuid \
         AND ($2::text IS NULL OR r.\"employeeId\" = $2) \
         AND ($3::bool IS NULL OR r.\"isActive\" = $3) \
         ORDER BY r.\"employeeId\" ASC, r.purpose ASC, r.\"createdAt\" ASC, r.id ASC"
    );
    let rows = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(employee_id)
        .bind(is_active)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(rows
        .iter()
        .map(|r| rule_v2_response(&r.get::<Value, _>("j")))
        .collect())
}

/// One V2 rule response or None.
pub async fn get_rule_v2(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT {RULE_V2_JSON} AS j {RULE_V2_FROM} \
         WHERE r.tenant_id = $1::uuid AND r.id = $2 LIMIT 1"
    );
    let row = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(row.map(|r| rule_v2_response(&r.get::<Value, _>("j"))))
}

const LEGACY_RULE_JSON: &str = "jsonb_build_object(\
 'tenantId',r.tenant_id,'id',r.id,'employeeId',r.\"employeeId\",\
 'triggerStatusId',r.\"triggerStatusId\",'amountType',r.\"amountType\"::text,\
 'amount',r.amount::text,'valueBasis',r.\"valueBasis\",\
 'minOrderAmount',r.\"minOrderAmount\"::text,'capPerOrder',r.\"capPerOrder\"::text,\
 'isActive',r.\"isActive\",'createdById',r.\"createdById\",\
 'createdAt',r.\"createdAt\",'updatedAt',r.\"updatedAt\")";

/// Legacy rules list with employee + triggerStatus.
pub async fn list_legacy_rules(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    employee_id: Option<&str>,
    is_active: Option<bool>,
) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        "SELECT {LEGACY_RULE_JSON} || jsonb_build_object(\
         'employee',CASE WHEN e.id IS NULL THEN NULL ELSE \
          jsonb_build_object('id',e.id,'employeeId',e.\"employeeId\") END,\
         'triggerStatus',CASE WHEN s.id IS NULL THEN NULL ELSE \
          jsonb_build_object('tenantId',s.tenant_id,'id',s.id,'name',s.name,\
          'color',s.color,'nextStatuses',s.\"nextStatuses\",'isInitial',s.\"isInitial\",\
          'isFinal',s.\"isFinal\",'sortOrder',s.\"sortOrder\",'createdAt',s.\"createdAt\") END) AS j \
         FROM \"CommissionRule\" r \
         LEFT JOIN \"Employee\" e ON e.id = r.\"employeeId\" AND e.tenant_id = $1::uuid \
         LEFT JOIN \"OrderStatus\" s ON s.id = r.\"triggerStatusId\" AND s.tenant_id = $1::uuid \
         WHERE r.tenant_id = $1::uuid \
         AND ($2::text IS NULL OR r.\"employeeId\" = $2) \
         AND ($3::bool IS NULL OR r.\"isActive\" = $3) \
         ORDER BY r.\"createdAt\" DESC, r.id ASC"
    );
    let rows = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(employee_id)
        .bind(is_active)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(rows.iter().map(|r| r.get("j")).collect())
}

async fn legacy_rule_row(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT {LEGACY_RULE_JSON} AS j FROM \"CommissionRule\" r \
         WHERE r.tenant_id = $1::uuid AND r.id = $2 LIMIT 1"
    );
    let row = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(row.map(|r| r.get("j")))
}

async fn assert_employee(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    employee_id: &str,
) -> Result<(), ApiError> {
    let row: Option<i64> = sqlx::query_scalar(
        "SELECT 1::bigint FROM \"Employee\" WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(employee_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if row.is_none() {
        return Err(not_found("Employee not found"));
    }
    Ok(())
}

async fn assert_trigger(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    trigger_id: &str,
) -> Result<(), ApiError> {
    let row: Option<i64> = sqlx::query_scalar(
        "SELECT 1::bigint FROM \"OrderStatus\" WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(trigger_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if row.is_none() {
        return Err(not_found("Trigger status not found"));
    }
    Ok(())
}

/// Legacy rule write input.
pub struct LegacyRuleInput<'a> {
    pub employee_id: Option<&'a str>,
    pub trigger_status_id: Option<Option<&'a str>>,
    pub amount_type: Option<&'a str>,
    pub amount: Option<Decimal>,
    pub value_basis: Option<Option<&'a str>>,
    pub min_order_amount: Option<Option<Decimal>>,
    pub cap_per_order: Option<Option<Decimal>>,
    pub is_active: Option<bool>,
}

/// Create legacy rule (employee/trigger guards, Node defaults).
pub async fn create_legacy_rule(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    input: &LegacyRuleInput<'_>,
    actor_id: Option<&str>,
) -> Result<Value, ApiError> {
    let employee_id = input.employee_id.unwrap_or_default();
    assert_employee(conn, tenant_id, employee_id).await?;
    let trigger = input.trigger_status_id.flatten();
    if let Some(t) = trigger.filter(|t| !t.is_empty()) {
        assert_trigger(conn, tenant_id, t).await?;
    }
    let id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO \"CommissionRule\" (tenant_id,id,\"employeeId\",\"triggerStatusId\",\
         \"amountType\",amount,\"valueBasis\",\"minOrderAmount\",\"capPerOrder\",\
         \"isActive\",\"createdById\",\"createdAt\",\"updatedAt\") \
         VALUES ($1::uuid,$2,$3,$4,$5::\"CommissionAmountType\",$6::numeric,$7,\
         $8::numeric,$9::numeric,$10,$11,(now() AT TIME ZONE 'UTC'),\
         (now() AT TIME ZONE 'UTC'))",
    )
    .bind(tenant_id)
    .bind(&id)
    .bind(employee_id)
    .bind(trigger)
    .bind(input.amount_type.unwrap_or_default())
    .bind(input.amount.unwrap_or(Decimal::ZERO).to_string())
    .bind(input.value_basis.flatten().unwrap_or("order_total"))
    .bind(input.min_order_amount.flatten().map(|d| d.to_string()))
    .bind(input.cap_per_order.flatten().map(|d| d.to_string()))
    .bind(input.is_active.unwrap_or(true))
    .bind(actor_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    legacy_rule_row(conn, tenant_id, &id)
        .await?
        .ok_or_else(|| ApiError(HttpError::internal()))
}

/// Update legacy rule (absent keeps, explicit null clears).
pub async fn update_legacy_rule(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
    input: &LegacyRuleInput<'_>,
) -> Result<Value, ApiError> {
    if legacy_rule_row(conn, tenant_id, id).await?.is_none() {
        return Err(not_found("Commission rule not found"));
    }
    if let Some(t) = input.trigger_status_id.flatten().filter(|t| !t.is_empty()) {
        assert_trigger(conn, tenant_id, t).await?;
    }
    if let Some(e) = input.employee_id.filter(|e| !e.is_empty()) {
        assert_employee(conn, tenant_id, e).await?;
    }
    sqlx::query(
        "UPDATE \"CommissionRule\" SET \
         \"employeeId\" = COALESCE($3,\"employeeId\"), \
         \"triggerStatusId\" = CASE WHEN $4 THEN $5 ELSE \"triggerStatusId\" END, \
         \"amountType\" = COALESCE($6::\"CommissionAmountType\",\"amountType\"), \
         amount = COALESCE($7::numeric,amount), \
         \"valueBasis\" = CASE WHEN $8 THEN $9 ELSE \"valueBasis\" END, \
         \"minOrderAmount\" = CASE WHEN $10 THEN $11::numeric ELSE \"minOrderAmount\" END, \
         \"capPerOrder\" = CASE WHEN $12 THEN $13::numeric ELSE \"capPerOrder\" END, \
         \"isActive\" = COALESCE($14,\"isActive\"), \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2",
    )
    .bind(tenant_id)
    .bind(id)
    .bind(input.employee_id)
    .bind(input.trigger_status_id.is_some())
    .bind(input.trigger_status_id.flatten())
    .bind(input.amount_type)
    .bind(input.amount.map(|d| d.to_string()))
    .bind(input.value_basis.is_some())
    .bind(input.value_basis.flatten())
    .bind(input.min_order_amount.is_some())
    .bind(input.min_order_amount.flatten().map(|d| d.to_string()))
    .bind(input.cap_per_order.is_some())
    .bind(input.cap_per_order.flatten().map(|d| d.to_string()))
    .bind(input.is_active)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    legacy_rule_row(conn, tenant_id, id)
        .await?
        .ok_or_else(|| not_found("Commission rule not found"))
}

/// Set legacy rule active.
pub async fn set_legacy_active(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
    is_active: bool,
) -> Result<Value, ApiError> {
    if legacy_rule_row(conn, tenant_id, id).await?.is_none() {
        return Err(not_found("Commission rule not found"));
    }
    sqlx::query(
        "UPDATE \"CommissionRule\" SET \"isActive\" = $3, \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2",
    )
    .bind(tenant_id)
    .bind(id)
    .bind(is_active)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    legacy_rule_row(conn, tenant_id, id)
        .await?
        .ok_or_else(|| not_found("Commission rule not found"))
}

/// Delete legacy rule (FOR UPDATE guard; FK cascade as Node).
pub async fn delete_legacy_rule(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
) -> Result<Value, ApiError> {
    let existing: Option<String> = sqlx::query_scalar(
        "SELECT id FROM \"CommissionRule\" WHERE tenant_id = $1::uuid AND id = $2 \
         LIMIT 1 FOR UPDATE",
    )
    .bind(tenant_id)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if existing.is_none() {
        return Err(not_found("Commission rule not found"));
    }
    let deleted: Option<String> = sqlx::query_scalar(
        "DELETE FROM \"CommissionRule\" WHERE tenant_id = $1::uuid AND id = $2 RETURNING id",
    )
    .bind(tenant_id)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if deleted.is_none() {
        return Err(not_found("Commission rule not found"));
    }
    Ok(json!({ "success": true, "id": id }))
}

/// Legacy earnings page + totals (Node listEarningsRaw shape).
pub async fn list_earnings(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    employee_id: Option<&str>,
    reversed: Option<&str>,
    in_payroll: Option<&str>,
    page: i64,
    per_page: i64,
) -> Result<Value, ApiError> {
    let mut conds =
        String::from("e.tenant_id = $1::uuid AND ($2::text IS NULL OR e.\"employeeId\" = $2)");
    if in_payroll == Some("true") {
        conds.push_str(" AND e.\"payslipId\" IS NOT NULL");
    }
    if in_payroll == Some("false") {
        conds.push_str(" AND e.\"payslipId\" IS NULL");
    }
    if reversed == Some("true") {
        conds.push_str(
            " AND EXISTS (SELECT 1 FROM \"CommissionReversal\" rv \
             WHERE rv.tenant_id = $1::uuid AND rv.\"commissionEarningId\" = e.id)",
        );
    }
    if reversed == Some("false") {
        conds.push_str(
            " AND NOT EXISTS (SELECT 1 FROM \"CommissionReversal\" rv \
             WHERE rv.tenant_id = $1::uuid AND rv.\"commissionEarningId\" = e.id)",
        );
    }
    let sql = format!(
        "SELECT jsonb_build_object('tenantId',e.tenant_id,'id',e.id,\
         'employeeId',e.\"employeeId\",'ruleId',e.\"ruleId\",'orderId',e.\"orderId\",\
         'amount',e.amount::text,'status',e.status::text,'payslipId',e.\"payslipId\",\
         'createdAt',e.\"createdAt\",\
         'employee',CASE WHEN emp.id IS NULL THEN NULL ELSE \
          jsonb_build_object('id',emp.id,'employeeId',emp.\"employeeId\") END,\
         'order',CASE WHEN o.id IS NULL THEN NULL ELSE \
          jsonb_build_object('id',o.id,'displayId',o.\"displayId\",'total',o.total::text) END,\
         'rule',(SELECT {LEGACY_RULE_JSON} FROM \"CommissionRule\" r \
          WHERE r.tenant_id = $1::uuid AND r.id = e.\"ruleId\" LIMIT 1),\
         'reversals',COALESCE((SELECT jsonb_agg(jsonb_build_object(\
          'id',rv.id,'amount',rv.amount::text,'reason',rv.reason,\
          'reversedAt',rv.\"reversedAt\",'reversedById',rv.\"reversedById\") \
          ORDER BY rv.id ASC) FROM \"CommissionReversal\" rv \
          WHERE rv.tenant_id = $1::uuid AND rv.\"commissionEarningId\" = e.id),\
          '[]'::jsonb)) AS j \
         FROM \"CommissionEarning\" e \
         LEFT JOIN \"Employee\" emp ON emp.id = e.\"employeeId\" AND emp.tenant_id = $1::uuid \
         LEFT JOIN \"Order\" o ON o.id = e.\"orderId\" AND o.tenant_id = $1::uuid \
         WHERE {conds} ORDER BY e.\"createdAt\" DESC, e.id ASC LIMIT $3 OFFSET $4"
    );
    let rows = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(employee_id)
        .bind(per_page)
        .bind((page - 1) * per_page)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    let agg_sql = format!(
        "SELECT count(*)::bigint AS total, sum(e.amount)::text AS amount, \
         (SELECT sum(rv.amount)::text FROM \"CommissionReversal\" rv \
          JOIN \"CommissionEarning\" e2 ON e2.id = rv.\"commissionEarningId\" \
          AND e2.tenant_id = $1::uuid WHERE rv.tenant_id = $1::uuid \
          AND {}) AS reversal_amount \
         FROM \"CommissionEarning\" e WHERE {conds}",
        conds.replace("e.", "e2.")
    );
    let agg = sqlx::query(AssertSqlSafe(agg_sql.as_str()))
        .bind(tenant_id)
        .bind(employee_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
    let total: i64 = agg.get("total");
    Ok(json!({
        "data": rows.iter().map(|r| r.get::<Value, _>("j")).collect::<Vec<_>>(),
        "meta": { "total": total, "page": page, "perPage": per_page,
                  "totalPages": ((total + per_page - 1) / per_page).max(1) },
        "totalAmount": agg.get::<Option<String>, _>("amount"),
        "reversalAmount": agg.get::<Option<String>, _>("reversal_amount"),
    }))
}

/// Customer credit profile: exact balance + entries newest-first.
pub async fn credit_profile(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    customer_id: &str,
) -> Result<Value, ApiError> {
    let sum: String = sqlx::query_scalar(
        "SELECT COALESCE(SUM(amount),0)::text FROM \"CustomerCreditEntry\" \
         WHERE tenant_id = $1::uuid AND \"customerId\" = $2",
    )
    .bind(tenant_id)
    .bind(customer_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let rows = sqlx::query(
        "SELECT jsonb_build_object('tenantId',e.tenant_id,'id',e.id,\
         'customerId',e.\"customerId\",'orderId',e.\"orderId\",'paymentId',e.\"paymentId\",\
         'amount',e.amount::text,'reason',e.reason,'createdBy',e.\"createdBy\",\
         'createdAt',e.\"createdAt\") AS j \
         FROM \"CustomerCreditEntry\" e \
         WHERE e.tenant_id = $1::uuid AND e.\"customerId\" = $2 \
         ORDER BY e.\"createdAt\" DESC, e.id DESC",
    )
    .bind(tenant_id)
    .bind(customer_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let balance = sum.parse::<Decimal>().unwrap_or(Decimal::ZERO);
    Ok(json!({
        "balance": serde_json::from_str::<Value>(
            &balance.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
                .normalize().to_string()).unwrap_or_default(),
        "entries": rows.iter().map(|r| r.get::<Value, _>("j")).collect::<Vec<_>>(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn describe_fixed_with_threshold() {
        let s = describe_rule(
            Some("Rahim"),
            "Delivered",
            "fixed",
            Decimal::new(5000, 2),
            Some(50),
            Some("monthly"),
            None,
            None,
        );
        assert_eq!(
            s,
            "Rahim earns ৳50.00 per qualifying Delivered order after completing 50 \
             qualifying Delivered orders each monthly (the first 50 do not pay; \
             from order #51 onward)."
        );
    }

    #[test]
    fn describe_percent_cap() {
        let s = describe_rule(
            None,
            "Confirmed",
            "percent",
            Decimal::new(250, 2),
            None,
            None,
            Some(Decimal::new(100000, 2)),
            Some(Decimal::new(20000, 2)),
        );
        assert!(s.contains("2.50% of the order total"));
        assert!(s.contains("at least ৳1000.00"));
        assert!(s.contains("capped at ৳200.00"));
    }
}
