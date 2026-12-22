//! Wave 17 settlement remainder: commission reports, earning
//! reverse, courier column-mapping writes. Node evidence fetched
//! 2026-12-22 (commission-reports, commissions-drizzle,
//! commission-engine reverseEarning, column-mapping). Money exact
//! Decimal, HALF_UP round2 once; tenant_id $1::uuid always.

use std::collections::HashMap;
use std::str::FromStr;

use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection, Row};
use uuid::Uuid;

use super::dto::ApiError;
use super::repo::db_err;
use ecomate_core::error::HttpError;

fn num(d: Decimal) -> Value {
    let r = d
        .round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
        .normalize();
    serde_json::from_str(&r.to_string()).unwrap_or_else(|_| json!(0))
}

fn dec(v: &Value) -> Decimal {
    match v {
        Value::String(s) => Decimal::from_str(s).unwrap_or(Decimal::ZERO),
        Value::Number(n) => Decimal::from_str(&n.to_string()).unwrap_or(Decimal::ZERO),
        _ => Decimal::ZERO,
    }
}

pub struct Range {
    pub employee_id: Option<String>,
    pub department_id: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
}

/// Ledger WHERE ($1 tenant, $2 employee, $3 department, $4 from,
/// $5 to) — Node ledgerWhere + Dhaka day bounds.
const LEDGER_WHERE: &str = "l.tenant_id = $1::uuid \
 AND ($3::text IS NULL OR l.\"employeeId\" IN (SELECT id FROM \"Employee\" \
   WHERE tenant_id = $1::uuid AND \"departmentId\" = $3)) \
 AND ($3::text IS NOT NULL OR $2::text IS NULL OR l.\"employeeId\" = $2) \
 AND ($4::text IS NULL OR l.\"qualifiedAt\" >= ($4::timestamp - interval '6 hours')) \
 AND ($5::text IS NULL OR l.\"qualifiedAt\" <= ($5::timestamp + interval '18 hours' - interval '1 millisecond'))";

async fn rows(
    conn: &mut PgConnection,
    sql: String,
    binds: &[Option<&str>],
    tenant_id: Uuid,
) -> Result<Vec<Value>, ApiError> {
    let mut q = sqlx::query(AssertSqlSafe(sql.as_str())).bind(tenant_id);
    for b in binds {
        q = q.bind(*b);
    }
    let r = q.fetch_all(&mut *conn).await.map_err(db_err)?;
    Ok(r.iter().map(|x| x.get::<Value, _>("j")).collect())
}

fn range_binds(r: &Range) -> [Option<&str>; 4] {
    [
        r.employee_id.as_deref(),
        r.department_id.as_deref(),
        r.from.as_deref(),
        r.to.as_deref(),
    ]
}

fn empty_totals() -> Value {
    json!({"totalEarned":0,"totalPaid":0,"totalUnpaid":0,"employeeCount":0})
}

/// GET report — per-employee totals + purpose breakdown + paid split.
pub async fn report_summary(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    range: &Range,
) -> Result<Value, ApiError> {
    let binds = range_binds(range);
    let by_emp = rows(conn, format!(
        "SELECT jsonb_build_object('employeeId',l.\"employeeId\",'amount',sum(l.amount)::text,\
         'n',count(*)::int,'paid',COALESCE(sum(l.amount) FILTER (WHERE l.\"payslipId\" IS NOT NULL),0)::text) AS j \
         FROM \"CommissionLedgerV2\" l WHERE {LEDGER_WHERE} GROUP BY l.\"employeeId\""),
        &binds, tenant_id).await?;
    if by_emp.is_empty() {
        return Ok(json!({"data": [], "totals": empty_totals()}));
    }
    let by_purpose = rows(
        conn,
        format!(
            "SELECT jsonb_build_object('employeeId',l.\"employeeId\",'purpose',l.purpose,\
         'amount',sum(l.amount)::text,'n',count(*)::int) AS j \
         FROM \"CommissionLedgerV2\" l WHERE {LEDGER_WHERE} \
         GROUP BY l.\"employeeId\", l.purpose ORDER BY l.purpose ASC"
        ),
        &binds,
        tenant_id,
    )
    .await?;
    let ids: Vec<String> = by_emp
        .iter()
        .filter_map(|r| r["employeeId"].as_str().map(str::to_owned))
        .collect();
    let emps = sqlx::query(
        "SELECT jsonb_build_object('id',e.id,'employeeId',e.\"employeeId\",\
         'avatar',e.\"profilePictureUrl\",'department',d.name,\
         'name',NULLIF(TRIM(COALESCE(u.\"firstName\",'')||' '||COALESCE(u.\"lastName\",'')),'')) AS j \
         FROM \"Employee\" e \
         LEFT JOIN \"Department\" d ON d.id=e.\"departmentId\" AND d.tenant_id=$1::uuid \
         LEFT JOIN \"User\" u ON u.\"betterAuthUserId\"=e.\"betterAuthUserId\" AND u.tenant_id=$1::uuid \
         WHERE e.tenant_id=$1::uuid AND e.id=ANY($2::text[])",
    )
    .bind(tenant_id)
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let emp_map: HashMap<String, Value> = emps
        .iter()
        .map(|r| r.get::<Value, _>("j"))
        .filter_map(|j| Some((j["id"].as_str()?.to_string(), j)))
        .collect();
    let mut data: Vec<Value> = by_emp
        .iter()
        .map(|r| {
            let eid = r["employeeId"].as_str().unwrap_or_default();
            let emp = emp_map.get(eid);
            let total = dec(&r["amount"]);
            let paid = dec(&r["paid"]);
            json!({
                "employeeId": eid,
                "employeeCode": emp.map(|e| e["employeeId"].clone()).unwrap_or(Value::Null),
                "name": emp.and_then(|e| e["name"].as_str()).unwrap_or("Unknown"),
                "avatar": emp.map(|e| e["avatar"].clone()).unwrap_or(Value::Null),
                "department": emp.map(|e| e["department"].clone()).unwrap_or(Value::Null),
                "totalEarned": num(total), "paid": num(paid),
                "unpaid": num(total - paid), "earningCount": r["n"],
                "byPurpose": by_purpose.iter()
                    .filter(|p| p["employeeId"].as_str() == Some(eid))
                    .map(|p| json!({"purpose": p["purpose"], "amount": num(dec(&p["amount"])), "count": p["n"]}))
                    .collect::<Vec<_>>(),
            })
        })
        .collect();
    data.sort_by(|a, b| dec(&b["totalEarned"]).cmp(&dec(&a["totalEarned"])));
    let total: Decimal = data.iter().map(|r| dec(&r["totalEarned"])).sum();
    let paid: Decimal = data.iter().map(|r| dec(&r["paid"])).sum();
    Ok(json!({"data": data, "totals": {
        "totalEarned": num(total), "totalPaid": num(paid),
        "totalUnpaid": num(total - paid), "employeeCount": data.len()}}))
}

/// GET report/by-rule.
pub async fn report_by_rule(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    range: &Range,
) -> Result<Value, ApiError> {
    let grouped = rows(conn, format!(
        "SELECT jsonb_build_object('ruleId',l.\"ruleId\",'purpose',l.purpose,\
         'amount',sum(l.amount)::text,'n',count(*)::int,\
         'ruleName',r.name,'employeeId',r.\"employeeId\",'ruleAmount',r.amount::text,\
         'amountType',r.\"amountType\"::text,\
         'employeeName',NULLIF(TRIM(COALESCE(u.\"firstName\",'')||' '||COALESCE(u.\"lastName\",'')),'')) AS j \
         FROM \"CommissionLedgerV2\" l \
         LEFT JOIN \"CommissionRuleV2\" r ON r.id=l.\"ruleId\" AND r.tenant_id=$1::uuid \
         LEFT JOIN \"Employee\" e ON e.id=r.\"employeeId\" AND e.tenant_id=$1::uuid \
         LEFT JOIN \"User\" u ON u.\"betterAuthUserId\"=e.\"betterAuthUserId\" AND u.tenant_id=$1::uuid \
         WHERE {LEDGER_WHERE} GROUP BY l.\"ruleId\", l.purpose, r.name, r.\"employeeId\", \
         r.amount, r.\"amountType\", u.\"firstName\", u.\"lastName\""),
        &range_binds(range), tenant_id).await?;
    if grouped.is_empty() {
        return Ok(json!({"data": [], "totals": empty_totals()}));
    }
    let mut data: Vec<Value> = grouped
        .iter()
        .map(|g| {
            json!({
                "ruleId": g["ruleId"], "ruleName": g["ruleName"],
                "employeeId": g["employeeId"],
                "employeeName": g["employeeName"].as_str().unwrap_or("Unknown"),
                "purpose": g["purpose"],
                "ruleAmount": if g["ruleAmount"].is_null() { Value::Null } else { num(dec(&g["ruleAmount"])) },
                "amountType": g["amountType"],
                "amount": num(dec(&g["amount"])), "count": g["n"],
            })
        })
        .collect();
    data.sort_by(|a, b| dec(&b["amount"]).cmp(&dec(&a["amount"])));
    let total: Decimal = data.iter().map(|r| dec(&r["amount"])).sum();
    Ok(json!({"data": data, "totals": {"totalEarned": num(total)}}))
}

/// GET report/trend — bucket by stored periodKey (Node verbatim).
pub async fn report_trend(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    employee_id: Option<&str>,
    days: i64,
) -> Result<Value, ApiError> {
    let days = days.clamp(1, 365);
    let r = sqlx::query(
        "SELECT jsonb_build_object('amount',amount::text,'periodKey',\"periodKey\",\
         'qualifiedAt',to_char(\"qualifiedAt\",'YYYY-MM-DD')) AS j \
         FROM \"CommissionLedgerV2\" WHERE tenant_id=$1::uuid \
         AND ($2::text IS NULL OR \"employeeId\"=$2) \
         AND \"qualifiedAt\" >= (now() AT TIME ZONE 'UTC') - ($3::bigint * interval '1 day') \
         ORDER BY id ASC",
    )
    .bind(tenant_id)
    .bind(employee_id)
    .bind(days - 1)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let found: Vec<Value> = r.iter().map(|x| x.get::<Value, _>("j")).collect();
    let mut buckets: HashMap<String, Decimal> = HashMap::new();
    let mut total = Decimal::ZERO;
    for r in &found {
        let key = r["periodKey"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| r["qualifiedAt"].as_str())
            .unwrap_or_default()
            .to_string();
        *buckets.entry(key).or_default() += dec(&r["amount"]);
        total += dec(&r["amount"]);
    }
    let mut data: Vec<Value> = buckets
        .into_iter()
        .map(|(k, v)| json!({"periodKey": k, "amount": num(v)}))
        .collect();
    data.sort_by(|a, b| a["periodKey"].as_str().cmp(&b["periodKey"].as_str()));
    Ok(json!({"data": data, "totals": {"totalEarned": num(total)}}))
}

/// GET report/drilldown.
pub async fn report_drilldown(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    range: &Range,
    purpose: Option<&str>,
    page: i64,
    per_page: i64,
) -> Result<Value, ApiError> {
    let page = if page > 0 { page } else { 1 };
    let per_page = per_page.clamp(1, 100);
    let mut binds = range_binds(range).to_vec();
    binds.push(purpose);
    let data = rows(
        conn,
        format!(
            "SELECT jsonb_build_object('ledgerId',l.id,'orderId',l.\"orderId\",\
         'displayId',o.\"displayId\",'orderTotal',o.total::text,'orderStatus',s.name,\
         'purpose',l.purpose,'amount',l.amount::text,\
         'qualifiedAt',to_char(l.\"qualifiedAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),\
         'status',l.status::text) AS j \
         FROM \"CommissionLedgerV2\" l \
         LEFT JOIN \"Order\" o ON o.id=l.\"orderId\" AND o.tenant_id=$1::uuid \
         LEFT JOIN \"OrderStatus\" s ON s.id=o.\"statusId\" AND s.tenant_id=$1::uuid \
         WHERE {LEDGER_WHERE} AND ($6::text IS NULL OR l.purpose=$6) \
         ORDER BY l.\"qualifiedAt\" DESC, l.id ASC LIMIT {per_page} OFFSET {}",
            (page - 1) * per_page
        ),
        &binds,
        tenant_id,
    )
    .await?;
    let agg = rows(conn, format!(
        "SELECT jsonb_build_object('total',count(*)::bigint,'amount',COALESCE(sum(l.amount),0)::text) AS j \
         FROM \"CommissionLedgerV2\" l WHERE {LEDGER_WHERE} AND ($6::text IS NULL OR l.purpose=$6)"),
        &binds, tenant_id).await?;
    let total = agg.first().and_then(|a| a["total"].as_i64()).unwrap_or(0);
    let amount = agg.first().map(|a| dec(&a["amount"])).unwrap_or_default();
    let data: Vec<Value> = data
        .into_iter()
        .map(|mut d| {
            d["orderTotal"] = num(dec(&d["orderTotal"]));
            d["amount"] = num(dec(&d["amount"]));
            d
        })
        .collect();
    Ok(
        json!({"data": data, "meta": {"page": page, "perPage": per_page,
        "total": total, "totalPages": (total + per_page - 1) / per_page,
        "totalAmount": num(amount)}}),
    )
}

/// GET v2/earnings/:id — audit detail (null when absent, Node).
pub async fn earning_detail(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
) -> Result<Value, ApiError> {
    let found = rows(conn,
        "SELECT jsonb_build_object('id',l.id,'purpose',l.purpose,\
         'qualifiedAt',to_char(l.\"qualifiedAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),\
         'amountType',l.\"amountType\"::text,'ruleAmount',l.\"ruleAmount\"::text,\
         'valueBasis',l.\"valueBasis\",'sourceAmount',l.\"sourceAmount\"::text,\
         'amount',l.amount::text,'capApplied',l.\"capApplied\",\
         'minimumCount',l.\"minimumCount\",'thresholdPeriod',l.\"thresholdPeriod\",\
         'countAtQualification',l.\"countAtQualification\",'periodKey',l.\"periodKey\",\
         'status',l.status::text,'payslipId',l.\"payslipId\",\
         'createdAt',to_char(l.\"createdAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),\
         'employee',jsonb_build_object('id',e.id,'employeeCode',e.\"employeeId\",\
           'name',COALESCE(NULLIF(TRIM(COALESCE(u.\"firstName\",'')||' '||COALESCE(u.\"lastName\",'')),''),'Unknown'),\
           'department',d.name),\
         'order',jsonb_build_object('id',o.id,'displayId',o.\"displayId\",\
           'total',o.total::text,'subtotal',o.subtotal::text,'status',s.name),\
         'transition',jsonb_build_object('isFirstActor',t.\"isFirstForStatus\",\
           'transitionFrom',t.\"fromStatus\",'transitionTo',t.\"toStatus\",\
           'actorUserId',t.\"actorUserId\"),\
         'rule',(SELECT jsonb_build_object('id',r.id,'name',r.name,\
           'currentAmount',r.amount::text,'isActive',r.\"isActive\") \
           FROM \"CommissionRuleV2\" r WHERE r.tenant_id=$1::uuid AND r.id=l.\"ruleId\" LIMIT 1),\
         'reversals',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',v.id,\
           'amount',v.amount::text,'reason',v.reason,\
           'refundedAmount',v.\"refundedAmount\"::text,\
           'reversedAt',to_char(v.\"reversedAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) \
           ORDER BY v.id ASC) FROM \"CommissionReversalV2\" v \
           WHERE v.tenant_id=$1::uuid AND v.\"ledgerId\"=l.id),'[]'::jsonb)) AS j \
         FROM \"CommissionLedgerV2\" l \
         LEFT JOIN \"Employee\" e ON e.id=l.\"employeeId\" AND e.tenant_id=$1::uuid \
         LEFT JOIN \"Department\" d ON d.id=e.\"departmentId\" AND d.tenant_id=$1::uuid \
         LEFT JOIN \"User\" u ON u.\"betterAuthUserId\"=e.\"betterAuthUserId\" AND u.tenant_id=$1::uuid \
         LEFT JOIN \"Order\" o ON o.id=l.\"orderId\" AND o.tenant_id=$1::uuid \
         LEFT JOIN \"OrderStatus\" s ON s.id=o.\"statusId\" AND s.tenant_id=$1::uuid \
         LEFT JOIN \"OrderStatusTransition\" t ON t.id=l.\"transitionId\" AND t.tenant_id=$1::uuid \
         WHERE l.tenant_id=$1::uuid AND l.id=$2 LIMIT 1".to_string(),
        &[Some(id)], tenant_id).await?;
    let Some(mut r) = found.into_iter().next() else {
        return Ok(Value::Null);
    };
    let reversals = r["reversals"].as_array().cloned().unwrap_or_default();
    let reversed: Decimal = reversals.iter().map(|v| dec(&v["amount"])).sum();
    let amount = dec(&r["amount"]);
    let threshold = if r["minimumCount"].is_null() {
        Value::Null
    } else {
        json!({"required": r["minimumCount"], "period": r["thresholdPeriod"],
               "countAtQualification": r["countAtQualification"],
               "periodKey": r["periodKey"]})
    };
    Ok(json!({
        "id": r["id"], "employee": r["employee"].take(),
        "order": {"id": r["order"]["id"], "displayId": r["order"]["displayId"],
                  "total": num(dec(&r["order"]["total"])),
                  "subtotal": num(dec(&r["order"]["subtotal"])),
                  "status": r["order"]["status"]},
        "purpose": r["purpose"],
        "qualification": {"isFirstActor": r["transition"]["isFirstActor"],
            "transitionFrom": r["transition"]["transitionFrom"],
            "transitionTo": r["transition"]["transitionTo"],
            "actorUserId": r["transition"]["actorUserId"],
            "qualifiedAt": r["qualifiedAt"], "threshold": threshold},
        "calculation": {"amountType": r["amountType"],
            "ruleAmountAtTime": num(dec(&r["ruleAmount"])),
            "valueBasis": r["valueBasis"],
            "sourceAmount": num(dec(&r["sourceAmount"])),
            "capApplied": r["capApplied"], "amount": num(amount)},
        "rule": if r["rule"].is_null() { Value::Null } else {
            json!({"id": r["rule"]["id"], "name": r["rule"]["name"],
                   "currentAmount": num(dec(&r["rule"]["currentAmount"])),
                   "isActive": r["rule"]["isActive"]}) },
        "status": r["status"], "payslipId": r["payslipId"],
        "reversed": num(reversed), "net": num(amount - reversed),
        "reversals": reversals.iter().map(|v| json!({
            "id": v["id"], "amount": num(dec(&v["amount"])), "reason": v["reason"],
            "refundedAmount": if v["refundedAmount"].is_null() { Value::Null }
                              else { num(dec(&v["refundedAmount"])) },
            "reversedAt": v["reversedAt"]})).collect::<Vec<_>>(),
        "createdAt": r["createdAt"],
    }))
}

/// POST earnings/:id/reverse — advisory-locked, idempotent per
/// (earning, orderId); manual repeat = 409 (Node exact messages).
/// Expense-reversal leg: negative Expense row when original exists.
pub async fn reverse_earning(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    earning_id: &str,
    order_id: Option<&str>,
    reason: &str,
    refunded: Option<Decimal>,
    actor_id: Option<&str>,
) -> Result<Value, ApiError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(format!("{tenant_id}:commission-reversal:{earning_id}"))
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    let earning = sqlx::query(
        "SELECT \"orderId\", \"ruleId\", amount::text AS amount, status::text AS status \
         FROM \"CommissionEarning\" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1 FOR UPDATE",
    )
    .bind(tenant_id)
    .bind(earning_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(earning) = earning else {
        return Err(ApiError(HttpError::not_found(
            "Commission earning not found".to_string(),
        )));
    };
    if earning.get::<String, _>("status") == "draft" {
        return Err(ApiError::bad(
            "Draft earnings cannot be reversed — approve the earning first",
        ));
    }
    const REV_JSON: &str = "jsonb_build_object('tenantId',tenant_id,'id',id,\
        'commissionEarningId',\"commissionEarningId\",'orderId',\"orderId\",\
        'amount',amount::text,'reason',reason,'refundedAmount',\"refundedAmount\"::text,\
        'reversedById',\"reversedById\",\
        'reversedAt',to_char(\"reversedAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),\
        'createdAt',to_char(\"createdAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))";
    let existing = sqlx::query(AssertSqlSafe(
        format!(
            "SELECT {REV_JSON} AS j FROM \"CommissionReversal\" \
             WHERE tenant_id=$1::uuid AND \"commissionEarningId\"=$2 \
             AND (($3::text IS NULL AND \"orderId\" IS NULL) OR \"orderId\"=$3) LIMIT 1"
        )
        .as_str(),
    ))
    .bind(tenant_id)
    .bind(earning_id)
    .bind(order_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if let Some(row) = existing {
        if order_id.is_some() {
            return Ok(row.get("j"));
        }
        return Err(ApiError(HttpError::conflict(
            "This commission is already reversed".to_string(),
        )));
    }
    let earning_amount =
        Decimal::from_str(&earning.get::<String, _>("amount")).unwrap_or(Decimal::ZERO);
    let amount = match refunded {
        None => earning_amount,
        Some(refund) => {
            let e_order: Option<String> = earning.get("orderId");
            let total: Option<String> = sqlx::query_scalar(
                "SELECT total::text FROM \"Order\" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1",
            )
            .bind(tenant_id)
            .bind(e_order.as_deref())
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
            let exact = match total.and_then(|t| Decimal::from_str(&t).ok()) {
                None => refund.min(earning_amount),
                Some(order_total) => {
                    let ratio = if order_total > Decimal::ZERO {
                        (refund / order_total).min(Decimal::ONE)
                    } else {
                        Decimal::ONE
                    };
                    (earning_amount * ratio).min(earning_amount)
                }
            };
            exact.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
        }
    };
    let inserted = sqlx::query(AssertSqlSafe(
        format!(
            "INSERT INTO \"CommissionReversal\" (tenant_id,id,\"commissionEarningId\",\
             \"orderId\",amount,reason,\"refundedAmount\",\"reversedById\",\"reversedAt\",\"createdAt\") \
             VALUES ($1::uuid,$2,$3,$4,$5::numeric,$6,$7::numeric,$8,\
             (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC')) RETURNING {REV_JSON} AS j"
        )
        .as_str(),
    ))
    .bind(tenant_id)
    .bind(Uuid::new_v4().to_string())
    .bind(earning_id)
    .bind(order_id)
    .bind(amount.normalize().to_string())
    .bind(reason.trim())
    .bind(refunded.map(|d| d.normalize().to_string()))
    .bind(actor_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    // Expense reversal leg (Node savepoint catch-and-continue):
    // failure here must not roll back the reversal — log only.
    let e_order: Option<String> = earning.get("orderId");
    let e_rule: Option<String> = earning.get("ruleId");
    if let (Some(o), Some(r)) = (e_order, e_rule) {
        let src = format!("{o}:{r}");
        let leg = sqlx::query(
            "INSERT INTO \"Expense\" (tenant_id,id,\"sourceType\",\"sourceId\",amount,\
             \"expenseDate\",description,\"createdAt\",\"updatedAt\") \
             SELECT $1::uuid,$2,'commission_reversal',$3,-abs(amount),\
             (now() AT TIME ZONE 'UTC'),$4,(now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC') \
             FROM \"Expense\" WHERE tenant_id=$1::uuid AND \"sourceType\"='commission' \
             AND \"sourceId\"=$3 LIMIT 1 \
             ON CONFLICT (tenant_id,\"sourceType\",\"sourceId\") DO NOTHING",
        )
        .bind(tenant_id)
        .bind(Uuid::new_v4().to_string())
        .bind(&src)
        .bind(format!("Commission reversal — {}", reason.trim()))
        .execute(&mut *conn)
        .await;
        if let Err(e) = leg {
            tracing::error!(error = %e, "commission expense reversal failed");
        }
    }
    Ok(inserted.get("j"))
}

const MAPPABLE: [&str; 8] = [
    "consignmentId",
    "displayId",
    "trackingCode",
    "orderId",
    "collected",
    "charges",
    "net",
    "collectable",
];

fn normalize_header(h: &str) -> String {
    h.trim()
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join("_")
}

const ALIAS_JSON: &str = "jsonb_build_object('tenantId',tenant_id,'id',id,'courier',courier,\
 'sourceHeader',\"sourceHeader\",'normalizedHeader',\"normalizedHeader\",'field',field,\
 'confidence',confidence::text,'origin',origin::text,'ambiguityCount',\"ambiguityCount\",\
 'active',active,'createdBy',\"createdBy\",\
 'lastUsedAt',to_char(\"lastUsedAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),\
 'createdAt',to_char(\"createdAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),\
 'updatedAt',to_char(\"updatedAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))";

fn alias_out(mut j: Value) -> Value {
    j["confidence"] = num(dec(&j["confidence"]));
    j
}

/// POST mappings — candidate unless alwaysUse (Node propose).
/// Descriptor-slot validation simplified to courier allowlist +
/// mappable field (named gap: per-descriptor slot check).
pub async fn propose_mapping(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    courier: &str,
    source_header: &str,
    field: &str,
    always_use: bool,
    actor: Option<&str>,
) -> Result<Value, ApiError> {
    if courier.is_empty() {
        return Err(ApiError::bad("courier is required"));
    }
    if source_header.trim().is_empty() {
        return Err(ApiError::bad("sourceHeader is required"));
    }
    if !MAPPABLE.contains(&field) {
        return Err(ApiError::bad(format!(
            "field must be one of: {}",
            MAPPABLE.join(", ")
        )));
    }
    if !["pathao", "steadfast", "redx", "carrybee"].contains(&courier) {
        return Err(ApiError::bad(format!(
            "Unsupported courier \"{courier}\". Supported: pathao, steadfast, redx, carrybee."
        )));
    }
    let row = sqlx::query(AssertSqlSafe(
        format!(
            "INSERT INTO \"CourierSettlementColumnAlias\" (tenant_id,id,courier,\"sourceHeader\",\
             \"normalizedHeader\",field,confidence,origin,\"ambiguityCount\",active,\"createdBy\",\
             \"createdAt\",\"updatedAt\") VALUES ($1::uuid,$2,$3,$4,$5,$6,1,'MANUAL',0,$7,$8,\
             (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC')) \
             ON CONFLICT (tenant_id,courier,\"normalizedHeader\",field) DO UPDATE SET \
             \"sourceHeader\"=EXCLUDED.\"sourceHeader\", \
             active=CASE WHEN $7 THEN true ELSE \"CourierSettlementColumnAlias\".active END, \
             \"updatedAt\"=(now() AT TIME ZONE 'UTC') RETURNING {ALIAS_JSON} AS j"
        )
        .as_str(),
    ))
    .bind(tenant_id)
    .bind(Uuid::new_v4().to_string())
    .bind(courier)
    .bind(source_header)
    .bind(normalize_header(source_header))
    .bind(field)
    .bind(always_use)
    .bind(actor)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(alias_out(row.get("j")))
}

/// POST mappings/:id/activate|deactivate — idempotent conditional
/// update; 404 when absent. Activity audit leg named gap.
pub async fn set_mapping_active(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
    active: bool,
) -> Result<Value, ApiError> {
    let row = sqlx::query(AssertSqlSafe(
        format!(
            "UPDATE \"CourierSettlementColumnAlias\" SET active=$3, \
             \"updatedAt\"=(now() AT TIME ZONE 'UTC') \
             WHERE tenant_id=$1::uuid AND id=$2 RETURNING {ALIAS_JSON} AS j"
        )
        .as_str(),
    ))
    .bind(tenant_id)
    .bind(id)
    .bind(active)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    match row {
        Some(r) => Ok(alias_out(r.get("j"))),
        None => Err(ApiError(HttpError::not_found(
            "Column mapping not found".to_string(),
        ))),
    }
}

#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn normalize_and_money() {
        assert_eq!(normalize_header("  Consignment  ID "), "consignment_id");
        assert_eq!(num(Decimal::from_str("10.005").unwrap()), json!(10.01));
        assert_eq!(num(Decimal::ZERO), json!(0));
    }
}
