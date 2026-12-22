//! Wave 18 finance-rule approve, reconciliation queue, cost
//! projection. Node evidence: reconciliation.service.ts,
//! controller reconciliationQueue, cost-projection.ts.

use ecomate_core::error::HttpError;
use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::dto::ApiError;
use super::repo::db_err;
use super::repo_courier::{Bind, TS, dec_text, num, round2, rows_json, text};

/// POST finance-rules (approveFinanceRule + version archive).
#[allow(clippy::too_many_arguments)]
pub async fn approve_finance_rule(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    courier: &str,
    format: Option<&str>,
    net_rule: &str,
    charge_components: &Value,
    identifier_order: &Value,
    residual_threshold: Decimal,
    tolerance: Decimal,
    note: Option<&str>,
    actor: Option<&str>,
) -> Result<Value, ApiError> {
    // Courier must be enabled (Node credentials probe).
    let configured: Option<i64> = sqlx::query_scalar(
        "SELECT 1::bigint FROM \"CourierCredentials\" \
         WHERE tenant_id = $1::uuid AND courier = $2 AND enabled = true \
         LIMIT 1",
    )
    .bind(tenant_id)
    .bind(courier)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if configured.is_none() {
        return Err(ApiError::bad(format!(
            "Courier \"{courier}\" is not enabled. Enable it in Settings → Couriers before approving a settlement rule."
        )));
    }
    let existing = rows_json(
        conn,
        format!(
            "SELECT jsonb_build_object('id',f.id,'courier',f.courier,\
         'format',f.format,'netRule',f.\"netRule\",\
         'chargeComponents',f.\"chargeComponents\",\
         'residualThreshold',f.\"residualThreshold\"::text,\
         'tolerance',f.tolerance::text,'identifierOrder',f.\"identifierOrder\",\
         'version',f.version,'note',f.note,'approvedById',f.\"approvedById\",\
         'approvedAt',to_char(f.\"approvedAt\",{TS})) AS j \
         FROM \"CourierSettlementFinanceRule\" f \
         WHERE f.tenant_id = $1::uuid AND f.courier = $2 \
         AND f.format IS NOT DISTINCT FROM $3 ORDER BY f.id ASC LIMIT 1"
        ),
        vec![Bind::Tenant(tenant_id), text(Some(courier)), text(format)],
    )
    .await?;
    let rule_json = |alias: &str| {
        format!(
            "jsonb_build_object('tenantId',{alias}.tenant_id,'id',{alias}.id,\
         'courier',{alias}.courier,'format',{alias}.format,\
         'netRule',{alias}.\"netRule\",\
         'chargeComponents',{alias}.\"chargeComponents\",\
         'residualThreshold',{alias}.\"residualThreshold\"::text,\
         'tolerance',{alias}.tolerance::text,\
         'identifierOrder',{alias}.\"identifierOrder\",\
         'isPrecedence',{alias}.\"isPrecedence\",'version',{alias}.version,\
         'note',{alias}.note,'approved',{alias}.approved,\
         'approvedById',{alias}.\"approvedById\",\
         'approvedAt',to_char({alias}.\"approvedAt\",{TS}),\
         'createdAt',to_char({alias}.\"createdAt\",{TS}),\
         'updatedAt',to_char({alias}.\"updatedAt\",{TS}))"
        )
    };
    if let Some(ex) = existing.into_iter().next() {
        let ex_id = ex
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let snapshot = json!({
            "courier": ex.get("courier"), "format": ex.get("format"),
            "netRule": ex.get("netRule"),
            "chargeComponents": ex.get("chargeComponents").cloned().unwrap_or_else(|| json!([])),
            "residualThreshold": num(dec_text(ex.get("residualThreshold")
                .and_then(Value::as_str).map(str::to_string))),
            "tolerance": num(dec_text(ex.get("tolerance")
                .and_then(Value::as_str).map(str::to_string))),
            "identifierOrder": ex.get("identifierOrder").cloned().unwrap_or_else(|| json!([])),
            "note": ex.get("note"),
        });
        sqlx::query(
            "INSERT INTO \"CourierSettlementFinanceRuleVersion\" (tenant_id, id, \
             \"ruleId\", version, snapshot, \"approvedById\", \"approvedAt\", \
             \"createdAt\") VALUES ($1::uuid, gen_random_uuid(), $2, $3, \
             $4::jsonb, $5, $6::timestamp, (now() AT TIME ZONE 'UTC'))",
        )
        .bind(tenant_id)
        .bind(&ex_id)
        .bind(ex.get("version").and_then(Value::as_i64).unwrap_or(1))
        .bind(snapshot.to_string())
        .bind(ex.get("approvedById").and_then(Value::as_str))
        .bind(
            ex.get("approvedAt")
                .and_then(Value::as_str)
                .map(|s| s.trim_end_matches('Z').to_string()),
        )
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        let rows = rows_json(
            conn,
            format!(
                "UPDATE \"CourierSettlementFinanceRule\" f SET \"netRule\" = $3, \
             \"chargeComponents\" = $4::jsonb, \"identifierOrder\" = $5::jsonb, \
             \"residualThreshold\" = $6::numeric, tolerance = $7::numeric, \
             note = $8, approved = true, \"approvedById\" = $9, \
             \"approvedAt\" = (now() AT TIME ZONE 'UTC'), \
             version = version + 1, \
             \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
             WHERE f.tenant_id = $1::uuid AND f.id = $2 \
             RETURNING {} AS j",
                rule_json("f")
            ),
            vec![
                Bind::Tenant(tenant_id),
                text(Some(&ex_id)),
                text(Some(net_rule)),
                text(Some(&charge_components.to_string())),
                text(Some(&identifier_order.to_string())),
                text(Some(&residual_threshold.to_string())),
                text(Some(&tolerance.to_string())),
                text(note),
                text(actor),
            ],
        )
        .await?;
        return rows
            .into_iter()
            .next()
            .ok_or_else(|| ApiError(HttpError::internal()));
    }
    let rows = rows_json(
        conn,
        format!(
            "INSERT INTO \"CourierSettlementFinanceRule\" AS f (tenant_id, id, courier, \
         format, \"netRule\", \"chargeComponents\", \"residualThreshold\", \
         tolerance, \"identifierOrder\", \"isPrecedence\", version, note, \
         approved, \"approvedById\", \"approvedAt\", \"createdAt\", \"updatedAt\") \
         VALUES ($1::uuid, gen_random_uuid(), $2, $3, $4, $5::jsonb, \
         $6::numeric, $7::numeric, $8::jsonb, 0, 1, $9, true, $10, \
         (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'), \
         (now() AT TIME ZONE 'UTC')) RETURNING {} AS j",
            rule_json("f")
        ),
        vec![
            Bind::Tenant(tenant_id),
            text(Some(courier)),
            text(format),
            text(Some(net_rule)),
            text(Some(&charge_components.to_string())),
            text(Some(&residual_threshold.to_string())),
            text(Some(&tolerance.to_string())),
            text(Some(&identifier_order.to_string())),
            text(note),
            text(actor),
        ],
    )
    .await?;
    rows.into_iter()
        .next()
        .ok_or_else(|| ApiError(HttpError::internal()))
}

/// GET reconciliation queue (controller reconciliationQueue).
pub async fn reconciliation_queue(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    page: i64,
    limit: i64,
    courier: Option<&str>,
    account_mode: i64,
    account_id: Option<&str>,
) -> Result<Value, ApiError> {
    let where_sql = "i.tenant_id = $1::uuid \
        AND i.state::text NOT IN ('DISCARDED','UPLOADED','ANALYZED') \
        AND ($2::text IS NULL OR i.courier = $2) \
        AND ($3::bigint = 0 OR ($3::bigint = 1 AND i.\"credentialSetId\" IS NULL) \
             OR ($3::bigint = 2 AND i.\"credentialSetId\" = $4))";
    let binds = || {
        vec![
            Bind::Tenant(tenant_id),
            text(courier),
            Bind::Int(account_mode),
            text(account_id),
        ]
    };
    let total_rows = rows_json(
        conn,
        format!(
            "SELECT jsonb_build_object('total', count(*)) AS j \
         FROM \"CourierSettlementInvoice\" i WHERE {where_sql}"
        ),
        binds(),
    )
    .await?;
    let total = total_rows
        .first()
        .and_then(|r| r.get("total"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let mut page_binds = binds();
    page_binds.push(Bind::Int(limit));
    page_binds.push(Bind::Int((page - 1) * limit));
    let items = rows_json(
        conn,
        format!(
            "SELECT jsonb_build_object('invoiceId',i.id,'displayId',i.\"displayId\",\
         'courier',i.courier,'provider',i.provider,\
         'credentialSetId',i.\"credentialSetId\",'state',i.state::text,\
         'rows',(SELECT count(*) FROM \"CourierSettlementRow\" r \
           WHERE r.tenant_id = $1::uuid AND r.\"invoiceId\" = i.id),\
         'createdAt',to_char(i.\"createdAt\",{TS}),\
         'finalizedAt',to_char(i.\"finalizedAt\",{TS}),\
         'red',(SELECT count(*) FROM \"CourierSettlementException\" e \
           WHERE e.tenant_id = $1::uuid AND e.\"invoiceId\" = i.id \
           AND e.severity = 'red' AND e.status = 'open'),\
         'yellow',(SELECT count(*) FROM \"CourierSettlementException\" e \
           WHERE e.tenant_id = $1::uuid AND e.\"invoiceId\" = i.id \
           AND e.severity = 'yellow' AND e.status = 'open'),\
         'acknowledged',(SELECT count(*) FROM \"CourierSettlementException\" e \
           WHERE e.tenant_id = $1::uuid AND e.\"invoiceId\" = i.id \
           AND e.severity = 'yellow' AND e.status = 'acknowledged'),\
         'matched',(SELECT count(*) FROM \"CourierSettlementRow\" r \
           WHERE r.tenant_id = $1::uuid AND r.\"invoiceId\" = i.id \
           AND r.\"matchMethod\" <> 'NONE')) AS j \
         FROM \"CourierSettlementInvoice\" i WHERE {where_sql} \
         ORDER BY i.\"createdAt\" DESC, i.id ASC LIMIT $5 OFFSET $6"
        ),
        page_binds,
    )
    .await?;
    let items: Vec<Value> = items
        .into_iter()
        .map(|mut i| {
            let red = i.get("red").and_then(Value::as_i64).unwrap_or(0);
            let yellow = i.get("yellow").and_then(Value::as_i64).unwrap_or(0);
            if let Value::Object(m) = &mut i {
                m.insert("needsAttention".into(), json!(red + yellow));
            }
            i
        })
        .collect();
    Ok(json!({"data": items, "meta": {"page": page, "limit": limit,
        "total": total,
        "pages": if total == 0 { 0 } else { (total + limit - 1) / limit }}}))
}

/// GET orders/:orderId/cost-projection (projectOrderCost exact).
pub async fn cost_projection(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    order_id: &str,
) -> Result<Value, ApiError> {
    let rows = sqlx::query(
        "SELECT i.state::text AS state, r.\"rowClass\"::text AS \"rowClass\", \
         r.\"supersededByRowId\", \
         r.\"effectiveCharges\"::text AS eff, \
         r.\"declaredCharges\"::text AS decl \
         FROM \"CourierSettlementRow\" r \
         JOIN \"CourierSettlementInvoice\" i ON i.id = r.\"invoiceId\" \
         AND i.tenant_id = $1::uuid \
         WHERE r.tenant_id = $1::uuid AND r.\"orderId\" = $2 ORDER BY r.id ASC",
    )
    .bind(tenant_id)
    .bind(order_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    const FINALIZED: [&str; 5] = [
        "ACCOUNTING_POSTED",
        "FINALIZED_PENDING_ACCOUNTING",
        "ACCOUNTING_SKIPPED_ACCOUNTING_DISABLED",
        "ADJUSTED",
        "RECONCILED",
    ];
    let contributing: Vec<_> = rows
        .iter()
        .filter(|r| {
            FINALIZED.contains(&r.get::<String, _>("state").as_str())
                && r.get::<String, _>("rowClass") == "DATA"
                && r.get::<Option<String>, _>("supersededByRowId").is_none()
        })
        .collect();
    if contributing.is_empty() {
        return Ok(json!({"hasContributingRows": false, "projection": 0,
            "zeroDeclaredChargeRows": 0, "zeroCostReview": false}));
    }
    let projection = round2(contributing.iter().map(|r| dec_text(r.get("eff"))).sum());
    let zero_declared = contributing
        .iter()
        .filter(|r| dec_text(r.get("decl")).abs() <= Decimal::new(5, 3))
        .count();
    Ok(
        json!({"hasContributingRows": true, "projection": num(projection),
        "zeroDeclaredChargeRows": zero_declared,
        "zeroCostReview": projection == Decimal::ZERO && zero_declared > 0}),
    )
}
