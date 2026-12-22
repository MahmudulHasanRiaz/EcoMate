//! Wave 14 courier read tranche (detail half): exceptions list,
//! adjustments/activity lists, mappings, finance-rules, invoice
//! detail/historical/effective. Evidence: see repo_courier.rs.

use std::collections::HashMap;

use ecomate_core::error::HttpError;
use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::dto::ApiError;
use super::repo_courier::{Bind, TS, dec_text, dec_value, num, round2, rows_json, text};

// ── Exceptions / adjustments / activity / mappings / finance rules ──

/// GET /api/courier-settlement/exceptions (exceptions.list).
pub async fn list_exceptions(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: Option<&str>,
    status: Option<&str>,
    severity: Option<&str>,
    limit: i64,
) -> Result<Value, ApiError> {
    let items = rows_json(
        conn,
        format!(
            "SELECT jsonb_build_object('id',e.id,'invoiceId',e.\"invoiceId\",\
             'rowId',e.\"rowId\",'orderId',e.\"orderId\",'ruleId',e.\"ruleId\",\
             'severity',e.severity,'blocked',e.blocked,'status',e.status,\
             'message',e.message,'context',e.context,\
             'createdAt',to_char(e.\"createdAt\",{TS}),\
             'resolvedAt',to_char(e.\"resolvedAt\",{TS}),'resolvedBy',e.\"resolvedBy\",\
             'invoice',CASE WHEN i.id IS NULL THEN NULL ELSE jsonb_build_object(\
               'displayId',i.\"displayId\",'courier',i.courier,\
               'state',i.state::text,'provider',i.provider) END,\
             'row',CASE WHEN r.id IS NULL THEN NULL ELSE jsonb_build_object(\
               'rowNumber',r.\"rowNumber\",'identifier',r.identifier,\
               'matchMethod',r.\"matchMethod\") END) AS j \
             FROM \"CourierSettlementException\" e \
             LEFT JOIN \"CourierSettlementInvoice\" i ON i.id = e.\"invoiceId\" \
               AND i.tenant_id = $1::uuid \
             LEFT JOIN \"CourierSettlementRow\" r ON r.id = e.\"rowId\" \
               AND r.tenant_id = $1::uuid \
             WHERE e.tenant_id = $1::uuid \
             AND ($2::text IS NULL OR e.\"invoiceId\" = $2) \
             AND ($3::text IS NULL OR e.status = $3) \
             AND ($4::text IS NULL OR e.severity = $4) \
             ORDER BY e.severity ASC, e.\"createdAt\" ASC, e.id ASC LIMIT $5"
        ),
        vec![
            Bind::Tenant(tenant_id),
            text(invoice_id),
            text(status),
            text(severity),
            Bind::Int(limit.clamp(1, 2000)),
        ],
    )
    .await?;
    Ok(json!(items))
}

const ADJUSTMENT_JSON: &str = "jsonb_build_object('tenantId',a.tenant_id,'id',a.id,\
 'invoiceId',a.\"invoiceId\",'rowId',a.\"rowId\",'orderId',a.\"orderId\",\
 'adjustmentClass',a.\"adjustmentClass\",'field',a.field,\
 'originalValue',a.\"originalValue\",'adjustedValue',a.\"adjustedValue\",\
 'difference',a.difference::text,'reason',a.reason,'counterpart',a.counterpart,\
 'userId',a.\"userId\",'journalEntryId',a.\"journalEntryId\",\
 'createdAt',to_char(a.\"createdAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),\
 'reversalOfId',a.\"reversalOfId\",'reversedById',a.\"reversedById\")";

/// GET /api/courier-settlement/invoices/:id/adjustments.
pub async fn list_adjustments(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: &str,
) -> Result<Value, ApiError> {
    let items = rows_json(
        conn,
        format!(
            "SELECT {ADJUSTMENT_JSON} AS j FROM \"CourierSettlementAdjustment\" a \
             WHERE a.tenant_id = $1::uuid AND a.\"invoiceId\" = $2 \
             ORDER BY a.\"createdAt\" ASC, a.id ASC"
        ),
        vec![Bind::Tenant(tenant_id), text(Some(invoice_id))],
    )
    .await?;
    Ok(json!(items))
}

/// GET /api/courier-settlement/invoices/:id/activity.
pub async fn list_activity(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: &str,
) -> Result<Value, ApiError> {
    let items = rows_json(
        conn,
        format!(
            "SELECT jsonb_build_object('tenantId',a.tenant_id,'id',a.id,\
             'invoiceId',a.\"invoiceId\",'action',a.action::text,'actor',a.actor,\
             'timestamp',to_char(a.\"timestamp\",{TS}),'detail',a.detail,\
             'dedupeKey',a.\"dedupeKey\") AS j \
             FROM \"CourierSettlementActivity\" a \
             WHERE a.tenant_id = $1::uuid AND a.\"invoiceId\" = $2 \
             ORDER BY a.\"timestamp\" ASC, a.id ASC"
        ),
        vec![Bind::Tenant(tenant_id), text(Some(invoice_id))],
    )
    .await?;
    Ok(json!(items))
}

const MAPPABLE: [(&str, &str); 8] = [
    ("consignmentId", "Consignment / tracking ID"),
    ("displayId", "Order number"),
    ("trackingCode", "Tracking code"),
    ("orderId", "Order ID"),
    ("collected", "Collected amount (gross COD)"),
    ("charges", "Courier charges"),
    ("net", "Net settlement (payout)"),
    ("collectable", "Collectable amount"),
];

/// GET /api/courier-settlement/mappings (column-mapping.list:
/// confidence Number(), fieldLabel, active-conflict flag).
pub async fn list_mappings(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    courier: Option<&str>,
) -> Result<Value, ApiError> {
    let aliases = rows_json(
        conn,
        format!(
            "SELECT jsonb_build_object('tenantId',a.tenant_id,'id',a.id,\
             'courier',a.courier,'sourceHeader',a.\"sourceHeader\",\
             'normalizedHeader',a.\"normalizedHeader\",'field',a.field,\
             'confidence',a.confidence::text,'origin',a.origin::text,\
             'ambiguityCount',a.\"ambiguityCount\",'active',a.active,\
             'createdBy',a.\"createdBy\",'lastUsedAt',to_char(a.\"lastUsedAt\",{TS}),\
             'createdAt',to_char(a.\"createdAt\",{TS}),\
             'updatedAt',to_char(a.\"updatedAt\",{TS})) AS j \
             FROM \"CourierSettlementColumnAlias\" a \
             WHERE a.tenant_id = $1::uuid AND ($2::text IS NULL OR a.courier = $2) \
             ORDER BY a.courier ASC, a.\"sourceHeader\" ASC, a.id ASC"
        ),
        vec![Bind::Tenant(tenant_id), text(courier)],
    )
    .await?;
    let mut active_by: HashMap<String, Vec<String>> = HashMap::new();
    for a in &aliases {
        if a.get("active").and_then(Value::as_bool) == Some(true) {
            let key = format!(
                "{}:{}",
                a.get("courier").and_then(Value::as_str).unwrap_or_default(),
                a.get("field").and_then(Value::as_str).unwrap_or_default()
            );
            if let Some(id) = a.get("id").and_then(Value::as_str) {
                active_by.entry(key).or_default().push(id.to_string());
            }
        }
    }
    let conflicts: Vec<String> = active_by
        .values()
        .filter(|ids| ids.len() > 1)
        .flatten()
        .cloned()
        .collect();
    let data: Vec<Value> = aliases
        .into_iter()
        .map(|mut a| {
            let field = a
                .get("field")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let label = MAPPABLE
                .iter()
                .find(|(f, _)| *f == field)
                .map(|(_, l)| *l)
                .unwrap_or(&field)
                .to_string();
            let confidence = dec_value(a.get("confidence").unwrap_or(&Value::Null));
            let conflict = a
                .get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| conflicts.iter().any(|c| c == id));
            if let Value::Object(map) = &mut a {
                map.insert(
                    "confidence".into(),
                    serde_json::from_str(&confidence.normalize().to_string())
                        .unwrap_or_else(|_| json!(0)),
                );
                map.insert("fieldLabel".into(), json!(label));
                map.insert("conflict".into(), json!(conflict));
            }
            a
        })
        .collect();
    Ok(json!({
        "total": data.len(),
        "data": data,
        "fields": MAPPABLE.iter().map(|(f, l)| json!({ "field": f, "label": l })).collect::<Vec<_>>(),
    }))
}

/// GET /api/courier-settlement/finance-rules (rules + versions).
pub async fn list_finance_rules(
    conn: &mut PgConnection,
    tenant_id: Uuid,
) -> Result<Value, ApiError> {
    let rules = rows_json(
        conn,
        format!(
            "SELECT jsonb_build_object('tenantId',f.tenant_id,'id',f.id,\
             'courier',f.courier,'format',f.format,'netRule',f.\"netRule\",\
             'chargeComponents',f.\"chargeComponents\",\
             'residualThreshold',f.\"residualThreshold\"::text,\
             'tolerance',f.tolerance::text,'identifierOrder',f.\"identifierOrder\",\
             'isPrecedence',f.\"isPrecedence\",'version',f.version,'note',f.note,\
             'approved',f.approved,'approvedById',f.\"approvedById\",\
             'approvedAt',to_char(f.\"approvedAt\",{TS}),\
             'createdAt',to_char(f.\"createdAt\",{TS}),\
             'updatedAt',to_char(f.\"updatedAt\",{TS})) AS j \
             FROM \"CourierSettlementFinanceRule\" f \
             WHERE f.tenant_id = $1::uuid \
             ORDER BY f.courier ASC, f.format ASC, f.id ASC"
        ),
        vec![Bind::Tenant(tenant_id)],
    )
    .await?;
    if rules.is_empty() {
        return Ok(json!([]));
    }
    let ids: Vec<String> = rules
        .iter()
        .filter_map(|r| r.get("id").and_then(Value::as_str).map(str::to_string))
        .collect();
    let versions = rows_json(
        conn,
        format!(
            "SELECT jsonb_build_object('ruleId',\"ruleId\",'version',version,\
             'snapshot',snapshot,'approvedById',\"approvedById\",\
             'approvedAt',to_char(\"approvedAt\",{TS}),\
             'createdAt',to_char(\"createdAt\",{TS})) AS j \
             FROM \"CourierSettlementFinanceRuleVersion\" \
             WHERE tenant_id = $1::uuid AND \"ruleId\" = ANY($2::text[]) \
             ORDER BY version ASC, id ASC"
        ),
        vec![Bind::Tenant(tenant_id), Bind::Texts(ids)],
    )
    .await?;
    let mut by_rule: HashMap<String, Vec<Value>> = HashMap::new();
    for mut v in versions {
        if let Value::Object(map) = &mut v
            && let Some(Value::String(rule_id)) = map.remove("ruleId")
        {
            by_rule.entry(rule_id).or_default().push(v);
        }
    }
    Ok(json!(
        rules
            .into_iter()
            .map(|mut r| {
                let id = r
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                if let Value::Object(map) = &mut r {
                    map.insert(
                        "versions".into(),
                        json!(by_rule.get(&id).cloned().unwrap_or_default()),
                    );
                }
                r
            })
            .collect::<Vec<_>>()
    ))
}

// ── Invoice detail / historical / effective ──

const INVOICE_JSON: &str = "jsonb_build_object('tenantId',i.tenant_id,'id',i.id,\
 'displayId',i.\"displayId\",'courier',i.courier,'provider',i.provider,\
 'credentialSetId',i.\"credentialSetId\",'invoiceNo',i.\"invoiceNo\",\
 'invoiceDate',to_char(i.\"invoiceDate\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),\
 'rowCount',i.\"rowCount\",'fileStorageId',i.\"fileStorageId\",\
 'fileOriginalName',i.\"fileOriginalName\",'fileSha256',i.\"fileSha256\",\
 'fileMime',i.\"fileMime\",'fileSize',i.\"fileSize\",'rawTotals',i.\"rawTotals\",\
 'sourceHeaders',i.\"sourceHeaders\",'effectiveTotals',i.\"effectiveTotals\",\
 'isRevision',i.\"isRevision\",'revisionOfId',i.\"revisionOfId\",\
 'supersedesInvoiceId',i.\"supersedesInvoiceId\",'state',i.state::text,\
 'importProgress',i.\"importProgress\",'importStage',i.\"importStage\",\
 'finalizingToken',i.\"finalizingToken\",\
 'finalizingStartedAt',to_char(i.\"finalizingStartedAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),\
 'finalizedAt',to_char(i.\"finalizedAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),\
 'finalizedBy',i.\"finalizedBy\",'journalEntryId',i.\"journalEntryId\",\
 'accountingStatus',i.\"accountingStatus\"::text,\
 'accountingError',i.\"accountingError\",\
 'accountingAttemptedAt',to_char(i.\"accountingAttemptedAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),\
 'accountingAttemptedBy',i.\"accountingAttemptedBy\",'version',i.version,\
 'createdAt',to_char(i.\"createdAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),\
 'updatedAt',to_char(i.\"updatedAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))";

const ROW_JSON: &str = "jsonb_build_object('tenantId',r.tenant_id,'id',r.id,\
 'invoiceId',r.\"invoiceId\",'rowNumber',r.\"rowNumber\",\
 'rowClass',r.\"rowClass\"::text,'rowKind',r.\"rowKind\"::text,\
 'consignmentId',r.\"consignmentId\",'orderId',r.\"orderId\",\
 'dispatchId',r.\"dispatchId\",'credentialSetId',r.\"credentialSetId\",\
 'identifier',r.identifier,'declaredCollected',r.\"declaredCollected\"::text,\
 'declaredCharges',r.\"declaredCharges\"::text,\
 'declaredNet',r.\"declaredNet\"::text,\
 'declaredResidual',r.\"declaredResidual\"::text,\
 'effectiveCollected',r.\"effectiveCollected\"::text,\
 'effectiveCharges',r.\"effectiveCharges\"::text,\
 'effectiveNet',r.\"effectiveNet\"::text,\
 'effectiveResidual',r.\"effectiveResidual\"::text,\
 'matchMethod',r.\"matchMethod\",\
 'matchedAt',to_char(r.\"matchedAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),\
 'matchContext',r.\"matchContext\",'rawJson',r.\"rawJson\",\
 'normalized',r.normalized,'hasAdjustment',r.\"hasAdjustment\",\
 'reviewState',r.\"reviewState\",'supersededByRowId',r.\"supersededByRowId\",\
 'supersededByInvoiceId',r.\"supersededByInvoiceId\",\
 'supersededAt',to_char(r.\"supersededAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),\
 'createdAt',to_char(r.\"createdAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),\
 'updatedAt',to_char(r.\"updatedAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))";

const EXCEPTION_JSON: &str = "jsonb_build_object('tenantId',e.tenant_id,'id',e.id,\
 'invoiceId',e.\"invoiceId\",'rowId',e.\"rowId\",'orderId',e.\"orderId\",\
 'dispatchId',e.\"dispatchId\",'ruleId',e.\"ruleId\",'severity',e.severity,\
 'status',e.status,'blocked',e.blocked,'message',e.message,'context',e.context,\
 'resolvedAt',to_char(e.\"resolvedAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),\
 'resolvedBy',e.\"resolvedBy\",\
 'createdAt',to_char(e.\"createdAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),\
 'updatedAt',to_char(e.\"updatedAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))";

/// snapshot.getHistorical; None when no snapshot (detail catches,
/// standalone endpoint 404s with Node message).
pub async fn historical(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: &str,
) -> Result<Option<Value>, ApiError> {
    let snapshots = rows_json(
        conn,
        format!(
            "SELECT jsonb_build_object('version',s.version,\
             'takenAt',to_char(s.\"takenAt\",{TS}),'takenById',s.\"takenById\",\
             'journalEntryId',s.\"journalEntryId\",'reason',s.reason,\
             'totals',s.totals,'rows',s.rows) AS j \
             FROM \"CourierSettlementFinalizationSnapshot\" s \
             WHERE s.tenant_id = $1::uuid AND s.\"invoiceId\" = $2 \
             ORDER BY s.version DESC, s.id ASC"
        ),
        vec![Bind::Tenant(tenant_id), text(Some(invoice_id))],
    )
    .await?;
    let Some(latest) = snapshots.first() else {
        return Ok(None);
    };
    Ok(Some(json!({
        "version": latest.get("version"),
        "takenAt": latest.get("takenAt"),
        "takenById": latest.get("takenById"),
        "journalEntryId": latest.get("journalEntryId"),
        "reason": latest.get("reason"),
        "totals": latest.get("totals"),
        "rows": latest.get("rows"),
        "snapshots": snapshots.iter().map(|s| json!({
            "version": s.get("version"),
            "takenAt": s.get("takenAt"),
            "reason": s.get("reason"),
        })).collect::<Vec<_>>(),
    })))
}

/// snapshot.getEffective; 404 'Invoice not found' when missing.
pub async fn effective(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: &str,
) -> Result<Value, ApiError> {
    let inv = rows_json(
        conn,
        "SELECT jsonb_build_object('state',state::text,\
         'accountingStatus',\"accountingStatus\"::text) AS j \
         FROM \"CourierSettlementInvoice\" \
         WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1"
            .to_string(),
        vec![Bind::Tenant(tenant_id), text(Some(invoice_id))],
    )
    .await?;
    let Some(inv) = inv.first() else {
        return Err(ApiError(HttpError::not_found("Invoice not found")));
    };
    let agg = rows_json(
        conn,
        "SELECT jsonb_build_object(\
         'collected',sum(\"effectiveCollected\") FILTER \
           (WHERE \"rowClass\"::text = 'DATA' AND \"supersededByRowId\" IS NULL)::text,\
         'charges',sum(\"effectiveCharges\") FILTER \
           (WHERE \"rowClass\"::text = 'DATA' AND \"supersededByRowId\" IS NULL)::text,\
         'net',sum(\"effectiveNet\") FILTER \
           (WHERE \"rowClass\"::text = 'DATA' AND \"supersededByRowId\" IS NULL)::text,\
         'positive',sum(\"effectiveNet\") FILTER \
           (WHERE \"rowClass\"::text = 'DATA' AND \"supersededByRowId\" IS NULL \
            AND \"effectiveNet\" > 0)::text,\
         'negative',sum(\"effectiveNet\") FILTER \
           (WHERE \"rowClass\"::text = 'DATA' AND \"supersededByRowId\" IS NULL \
            AND \"effectiveNet\" < 0)::text,\
         'currentRows',count(*) FILTER (WHERE \"supersededByRowId\" IS NULL),\
         'supersededRows',count(*) FILTER (WHERE \"supersededByRowId\" IS NOT NULL)) AS j \
         FROM \"CourierSettlementRow\" \
         WHERE tenant_id = $1::uuid AND \"invoiceId\" = $2"
            .to_string(),
        vec![Bind::Tenant(tenant_id), text(Some(invoice_id))],
    )
    .await?;
    let a = agg.first().cloned().unwrap_or_else(|| json!({}));
    let get = |k: &str| dec_text(a.get(k).and_then(Value::as_str).map(str::to_string));
    let (collected, charges, net) = (
        round2(get("collected")),
        round2(get("charges")),
        round2(get("net")),
    );
    Ok(json!({
        "state": inv.get("state"),
        "accountingStatus": inv.get("accountingStatus"),
        "effectiveTotals": {
            "collected": num(collected),
            "charges": num(charges),
            "net": num(net),
            "residual": num(collected - charges - net),
            "cashReceived": num(get("positive")),
            "cashDisbursed": num(-get("negative")),
        },
        "currentRows": a.get("currentRows").cloned().unwrap_or(json!(0)),
        "supersededRows": a.get("supersededRows").cloned().unwrap_or(json!(0)),
    }))
}

/// GET /api/courier-settlement/invoices/:id (controller getInvoice:
/// missing = 400 'Invoice not found'; historical null on absence;
/// divergence >0.005 per totals field).
pub async fn invoice_detail(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
    rows_page: i64,
    rows_limit: i64,
    exceptions_limit: i64,
) -> Result<Value, ApiError> {
    let invoices = rows_json(
        conn,
        format!(
            "SELECT {INVOICE_JSON} AS j FROM \"CourierSettlementInvoice\" i \
             WHERE i.tenant_id = $1::uuid AND i.id = $2 LIMIT 1"
        ),
        vec![Bind::Tenant(tenant_id), text(Some(id))],
    )
    .await?;
    let Some(mut invoice) = invoices.into_iter().next() else {
        return Err(ApiError::bad("Invoice not found"));
    };
    let rows = rows_json(
        conn,
        format!(
            "SELECT {ROW_JSON} AS j FROM \"CourierSettlementRow\" r \
             WHERE r.tenant_id = $1::uuid AND r.\"invoiceId\" = $2 \
             ORDER BY r.\"rowNumber\" ASC, r.id ASC LIMIT $3 OFFSET $4"
        ),
        vec![
            Bind::Tenant(tenant_id),
            text(Some(id)),
            Bind::Int(rows_limit),
            Bind::Int((rows_page - 1) * rows_limit),
        ],
    )
    .await?;
    let exceptions = rows_json(
        conn,
        format!(
            "SELECT {EXCEPTION_JSON} AS j FROM \"CourierSettlementException\" e \
             WHERE e.tenant_id = $1::uuid AND e.\"invoiceId\" = $2 \
             ORDER BY e.severity ASC, e.\"createdAt\" ASC, e.id ASC LIMIT $3"
        ),
        vec![
            Bind::Tenant(tenant_id),
            text(Some(id)),
            Bind::Int(exceptions_limit),
        ],
    )
    .await?;
    let counts = rows_json(
        conn,
        "SELECT jsonb_build_object(\
         'rows',(SELECT count(*) FROM \"CourierSettlementRow\" \
           WHERE tenant_id = $1::uuid AND \"invoiceId\" = $2),\
         'exceptions',(SELECT count(*) FROM \"CourierSettlementException\" \
           WHERE tenant_id = $1::uuid AND \"invoiceId\" = $2)) AS j"
            .to_string(),
        vec![Bind::Tenant(tenant_id), text(Some(id))],
    )
    .await?;
    let total_rows = counts
        .first()
        .and_then(|c| c.get("rows"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let total_exceptions = counts
        .first()
        .and_then(|c| c.get("exceptions"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    if let Value::Object(map) = &mut invoice {
        map.insert("rows".into(), json!(rows));
        map.insert("exceptions".into(), json!(exceptions));
    }
    let historical = historical(conn, tenant_id, id).await?;
    let effective = effective(conn, tenant_id, id).await?;
    let divergence = divergence(historical.as_ref(), &effective);
    Ok(json!({
        "invoice": invoice,
        "rowsMeta": {
            "page": rows_page,
            "limit": rows_limit,
            "total": total_rows,
            "pages": if total_rows == 0 { 0 } else { (total_rows + rows_limit - 1) / rows_limit },
        },
        "exceptionsMeta": { "limit": exceptions_limit, "total": total_exceptions },
        "historical": historical,
        "effective": effective,
        "divergence": divergence,
    }))
}

fn divergence(historical: Option<&Value>, effective: &Value) -> Value {
    let Some(h) = historical else {
        return Value::Null;
    };
    let Some(totals) = h.get("totals").filter(|t| t.is_object()) else {
        return Value::Null;
    };
    let current = effective
        .get("effectiveTotals")
        .cloned()
        .unwrap_or(json!({}));
    let mut fields = serde_json::Map::new();
    for key in [
        "collected",
        "charges",
        "net",
        "residual",
        "cashReceived",
        "cashDisbursed",
    ] {
        let from = dec_value(totals.get(key).unwrap_or(&Value::Null));
        let to = dec_value(current.get(key).unwrap_or(&Value::Null));
        if (from - to).abs() > Decimal::new(5, 3) {
            fields.insert(key.into(), json!({ "from": num(from), "to": num(to) }));
        }
    }
    if fields.is_empty() {
        Value::Null
    } else {
        json!({
            "version": h.get("version"),
            "takenAt": h.get("takenAt"),
            "fields": Value::Object(fields),
        })
    }
}

/// Adjustments for one row (controller getRow include).
pub async fn list_adjustments_for_row(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    row_id: &str,
) -> Result<Vec<Value>, ApiError> {
    rows_json(
        conn,
        format!(
            "SELECT {ADJUSTMENT_JSON} AS j \
             FROM \"CourierSettlementAdjustment\" a \
             WHERE a.tenant_id = $1::uuid AND a.\"rowId\" = $2 \
             ORDER BY a.id ASC"
        ),
        vec![Bind::Tenant(tenant_id), text(Some(row_id))],
    )
    .await
}
