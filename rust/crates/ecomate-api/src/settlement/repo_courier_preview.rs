//! Wave 18 preview builder (buildPreview + previous
//! settlements). Node evidence: courier-settlement-import
//! .service.ts.

use std::collections::{HashMap, HashSet};

use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::dto::ApiError;
use super::repo::db_err;
use super::repo_courier::{num, round2};
use super::repo_courier_import::{InvoiceHeader, Prepared, PreparedRow};

const PREVIEW_ROW_LIMIT: usize = 200;

/// buildPreview (previousSettlements included).
pub async fn build_preview(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    p: &Prepared,
    header: &InvoiceHeader,
    resumed: bool,
) -> Result<Value, ApiError> {
    let data: Vec<_> = p
        .rows
        .iter()
        .filter(|r| r.row.row_class == "DATA")
        .collect();
    let sum = |f: fn(&PreparedRow) -> Decimal| -> Decimal { data.iter().map(|r| f(r)).sum() };
    let matched_ids: Vec<String> = {
        let mut v: Vec<String> = data.iter().filter_map(|r| r.order_id.clone()).collect();
        v.sort();
        v.dedup();
        v
    };
    let previous = previous_settlements(conn, tenant_id, &matched_ids, &header.id).await?;
    let mut seen: HashSet<String> = HashSet::new();
    let mut dup_identifiers = 0usize;
    for r in &data {
        let key = r
            .row
            .consignment_id
            .clone()
            .or_else(|| r.row.display_id.clone())
            .or_else(|| r.row.tracking_code.clone())
            .unwrap_or_default()
            .trim()
            .to_string();
        if key.is_empty() {
            continue;
        }
        if !seen.insert(key) {
            dup_identifiers += 1;
        }
    }
    let class_count = |c: &str| p.rows.iter().filter(|r| r.row.row_class == c).count();
    let expected_sum: Decimal = data.iter().filter_map(|r| r.expected).sum();
    let expected_any = data.iter().any(|r| r.expected.is_some());
    let mut preview_rows = Vec::new();
    let (mut data_included, mut other_included) = (0usize, 0usize);
    for r in &p.rows {
        if r.row.row_class == "DATA" {
            if data_included >= PREVIEW_ROW_LIMIT {
                continue;
            }
            data_included += 1;
        } else {
            if other_included >= PREVIEW_ROW_LIMIT {
                continue;
            }
            other_included += 1;
        }
        let review = if r.findings.iter().any(|f| f.severity == "red") {
            "red"
        } else if r.findings.iter().any(|f| f.severity == "yellow") {
            "yellow"
        } else {
            "green"
        };
        preview_rows.push(json!({
            "rowNumber": r.row.row_number, "rowClass": r.row.row_class,
            "rowKind": r.row.row_kind,
            "identifier": r.row.consignment_id.clone()
                .or_else(|| r.row.display_id.clone())
                .or_else(|| r.row.tracking_code.clone()),
            "matchMethod": r.match_method, "reviewState": review,
            "declared": {"collected": num(r.row.collected),
                "charges": num(r.row.charges), "net": num(r.row.net),
                "residual": num(r.row.residual)},
            "findings": r.findings.iter().map(|f| json!({
                "ruleId": f.id, "severity": f.severity,
                "blocking": f.blocking || f.severity == "red",
                "message": f.message})).collect::<Vec<_>>(),
            "raw": Value::Object(r.row.raw.clone()),
        }));
    }
    // Group findings with sample row numbers.
    let mut groups: Vec<Value> = Vec::new();
    let mut group_rows: HashMap<String, Vec<i64>> = HashMap::new();
    for r in &p.rows {
        for f in &r.findings {
            group_rows
                .entry(format!("{}:{}:{}", f.severity, f.id, f.message))
                .or_default()
                .push(r.row.row_number);
        }
    }
    let mut seen_groups: HashSet<String> = HashSet::new();
    for f in p.all_findings() {
        let key = format!("{}:{}:{}", f.severity, f.id, f.message);
        if !seen_groups.insert(key.clone()) {
            if let Some(g) = groups.iter_mut().find(|g| {
                g.get("severity").and_then(Value::as_str) == Some(f.severity)
                    && g.get("ruleId").and_then(Value::as_str) == Some(f.id)
                    && g.get("message").and_then(Value::as_str) == Some(f.message.as_str())
            }) && let Some(c) = g.get_mut("count")
            {
                *c = json!(c.as_i64().unwrap_or(0) + 1);
            }
            continue;
        }
        groups.push(json!({"severity": f.severity, "ruleId": f.id,
            "message": f.message, "count": 1,
            "blocking": f.blocking || f.severity == "red",
            "sampleRowNumbers": group_rows.get(&key)
                .map(|v| v.iter().take(50).cloned().collect::<Vec<_>>())
                .unwrap_or_default()}));
    }
    groups.sort_by_key(|g| {
        if g.get("severity").and_then(Value::as_str) == Some("red") {
            0
        } else {
            1
        }
    });
    let invoice_date = p.parsed.invoice_date.clone().unwrap_or_else(|| {
        time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_default()
    });
    Ok(json!({
        "invoiceId": header.id, "displayId": header.display_id,
        "state": header.state, "resumed": resumed,
        "duplicateFile": p.duplicate_file,
        "identity": {"courier": p.courier, "provider": p.parsed.provider,
            "invoiceNo": p.parsed.invoice_no, "invoiceDate": invoice_date,
            "filename": header.file_name.clone().unwrap_or_else(|| "invoice".into()),
            "fileSize": header.file_size.unwrap_or(0),
            "fileMime": header.file_mime,
            "sha256": header.file_sha256.clone().unwrap_or_default(),
            "format": format!("{}:{}", p.parsed.provider,
                if p.parsed.structure_only { "structure-only" } else { "invoice" }),
            "detectReason": p.parsed.reason, "proven": p.parsed.proven,
            "structureOnly": p.parsed.structure_only},
        "classification": {"total": p.rows.len(),
            "data": class_count("DATA"), "summary": class_count("SUMMARY"),
            "footer": class_count("FOOTER"), "unknown": class_count("UNKNOWN"),
            "blankLines": p.parsed.blank_lines,
            "headers": p.parsed.headers},
        "matching": {"matched": p.matched_count,
            "unmatched": p.data_count - p.matched_count,
            "duplicateIdentifiersInFile": dup_identifiers,
            "previouslySettledOrders": previous.len()},
        "money": {"grossCollected": num(sum(|r| r.row.collected)),
            "charges": num(sum(|r| r.row.charges)),
            "net": num(sum(|r| r.row.net)),
            "cashReceived": num(data.iter()
                .map(|r| r.row.net.max(Decimal::ZERO)).sum()),
            "cashDisbursed": num(data.iter()
                .map(|r| (-r.row.net).max(Decimal::ZERO)).sum()),
            "residual": num(sum(|r| r.row.residual)),
            "expectedCod": if expected_any { num(expected_sum) } else { Value::Null }},
        "previousSettlements": previous,
        "findings": groups,
        "rows": preview_rows,
        "rowsTruncated": p.data_count > PREVIEW_ROW_LIMIT,
    }))
}

async fn previous_settlements(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    order_ids: &[String],
    self_id: &str,
) -> Result<Vec<Value>, ApiError> {
    if order_ids.is_empty() {
        return Ok(vec![]);
    }
    let rows = sqlx::query(
        "SELECT r.\"invoiceId\", r.\"orderId\", \
         r.\"effectiveCollected\"::text AS collected, \
         r.\"effectiveCharges\"::text AS charges, \
         r.\"effectiveNet\"::text AS net, i.\"displayId\", \
         to_char(i.\"finalizedAt\", 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS fin, \
         o.\"displayId\" AS \"orderDisplayId\" \
         FROM \"CourierSettlementRow\" r \
         JOIN \"CourierSettlementInvoice\" i ON i.id = r.\"invoiceId\" \
         AND i.tenant_id = $1::uuid \
         LEFT JOIN \"Order\" o ON o.id = r.\"orderId\" \
         AND o.tenant_id = $1::uuid \
         WHERE r.tenant_id = $1::uuid AND r.\"orderId\" = ANY($2::text[]) \
         AND r.\"invoiceId\" <> $3 \
         AND i.state::text = ANY($4::text[]) AND i.\"isRevision\" = false \
         AND r.\"supersededAt\" IS NULL LIMIT 2000",
    )
    .bind(tenant_id)
    .bind(order_ids)
    .bind(self_id)
    .bind(vec![
        "ACCOUNTING_POSTED",
        "FINALIZED_PENDING_ACCOUNTING",
        "ACCOUNTING_SKIPPED_ACCOUNTING_DISABLED",
        "ADJUSTED",
        "RECONCILED",
    ])
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let mut by_order: HashMap<String, Value> = HashMap::new();
    let mut order_seq: Vec<String> = Vec::new();
    for r in &rows {
        let order_id: String = r.get("orderId");
        if !by_order.contains_key(&order_id) {
            order_seq.push(order_id.clone());
            by_order.insert(
                order_id.clone(),
                json!({
                "orderId": order_id,
                "orderDisplayId": r.get::<Option<String>, _>("orderDisplayId"),
                "invoices": [], "net": 0, "charges": 0, "collected": 0,
                "rowCount": 0}),
            );
        }
        let Some(entry) = by_order.get_mut(&order_id) else {
            continue;
        };
        let add = |entry: &mut Value, key: &str, v: Decimal| {
            let cur = entry.get(key).cloned().unwrap_or(json!(0));
            let cur = match cur {
                Value::Number(n) => n.to_string().parse().unwrap_or(Decimal::ZERO),
                _ => Decimal::ZERO,
            };
            entry[key] = num(round2(cur + v));
        };
        add(entry, "net", super::repo_courier::dec_text(r.get("net")));
        add(
            entry,
            "charges",
            super::repo_courier::dec_text(r.get("charges")),
        );
        add(
            entry,
            "collected",
            super::repo_courier::dec_text(r.get("collected")),
        );
        entry["rowCount"] = json!(entry["rowCount"].as_i64().unwrap_or(0) + 1);
        let invoice_id: String = r.get("invoiceId");
        if let Some(invoices) = entry["invoices"].as_array_mut()
            && !invoices
                .iter()
                .any(|i| i.get("invoiceId").and_then(Value::as_str) == Some(invoice_id.as_str()))
        {
            invoices.push(json!({"invoiceId": invoice_id,
                "displayId": r.get::<String, _>("displayId"),
                "finalizedAt": r.get::<Option<String>, _>("fin")}));
        }
    }
    Ok(order_seq
        .into_iter()
        .filter_map(|id| by_order.remove(&id))
        .collect())
}
