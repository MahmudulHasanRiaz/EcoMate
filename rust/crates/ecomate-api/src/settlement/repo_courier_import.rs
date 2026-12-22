//! Wave 18 import pipeline: analyze (draft) / preview / commit.
//! Node evidence: courier-settlement-import.service.ts
//! (prepare/buildPreview/resolveState/recordImportActivity),
//! courier-settlement-import-drizzle.repository.ts commitImport
//! and bookSettlementPayments. Storage seam: original bytes
//! are not stored by Rust (no storage wiring in SettlementState);
//! fileStorageId stays NULL exactly like Node storeFile failure,
//! preview/import then need a fetchable stored URL (handler).
//! The async large-file queue leg is not ported; commit is
//! synchronous (documented divergence, same result shape).

use std::collections::HashMap;

use ecomate_domain::settlement::{
    DispatchRef, ExpectedCodOrder, IdentifierField, MatchIdentifier, MatchIndexes, PaymentFact,
    expected_cod, match_row, norm_identifier, to_poisha,
};
use rust_decimal::Decimal;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::courier_logic::{Finding, RowCtx, eval_invoice, eval_row};
use super::courier_parse::{Parsed, ParsedRow, parse_file};
use super::dto::ApiError;
use super::repo::db_err;

pub(super) const DRAFT_STATES: [&str; 3] = ["UPLOADED", "ANALYZED", "MAPPING_REQUIRED"];
const MAX_DATA_ROWS: usize = 100_000;
const MAX_COLUMNS: usize = 200;

pub struct PreparedRow {
    pub(super) row: ParsedRow,
    pub(super) order_id: Option<String>,
    pub(super) dispatch_id: Option<String>,
    pub(super) credential_set_id: Option<String>,
    pub(super) match_method: String,
    pub(super) match_context: Value,
    pub(super) findings: Vec<Finding>,
    pub(super) expected: Option<Decimal>,
}

pub struct Prepared {
    pub(super) parsed: Parsed,
    pub(super) courier: String,
    pub(super) sha256: String,
    pub(super) duplicate_file: bool,
    pub(super) rows: Vec<PreparedRow>,
    pub(super) invoice_findings: Vec<Finding>,
    pub(super) matched_count: usize,
    pub(super) data_count: usize,
    pub(super) state: String,
}

impl Prepared {
    pub(super) fn all_findings(&self) -> Vec<&Finding> {
        self.rows
            .iter()
            .flat_map(|r| r.findings.iter())
            .chain(self.invoice_findings.iter())
            .collect()
    }
    pub(super) fn severity(&self) -> &'static str {
        let all = self.all_findings();
        if all.iter().any(|f| f.severity == "red") {
            "red"
        } else if all.iter().any(|f| f.severity == "yellow") {
            "yellow"
        } else {
            "green"
        }
    }
    pub(super) fn blocking(&self) -> bool {
        self.all_findings()
            .iter()
            .any(|f| f.blocking || f.severity == "red")
    }
}

async fn load_aliases(
    conn: &mut PgConnection,
    tenant_id: Uuid,
) -> Result<Vec<(String, String, String)>, ApiError> {
    let rows = sqlx::query(
        "SELECT courier, \"sourceHeader\", field \
         FROM \"CourierSettlementColumnAlias\" \
         WHERE tenant_id = $1::uuid AND active = true LIMIT 500",
    )
    .bind(tenant_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(rows
        .iter()
        .map(|r| (r.get("courier"), r.get("sourceHeader"), r.get("field")))
        .collect())
}

/// prepare(): parse + match + rules, no writes.
#[allow(clippy::too_many_arguments)]
pub async fn prepare(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    bytes: &[u8],
    filename: &str,
    mime: Option<&str>,
    courier_in: Option<&str>,
    revision_of: Option<&str>,
    self_id: Option<&str>,
) -> Result<Prepared, ApiError> {
    if bytes.is_empty() {
        return Err(ApiError::bad("Uploaded file is empty"));
    }
    if bytes.len() > 25 * 1024 * 1024 {
        return Err(ApiError::bad("File exceeds the 25 MB limit"));
    }
    let sha256 = Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    let duplicate: Option<i64> = sqlx::query_scalar(
        "SELECT 1::bigint FROM \"CourierSettlementInvoice\" \
         WHERE tenant_id = $1::uuid AND \"fileSha256\" = $2 \
         AND \"isRevision\" = false AND state::text <> 'DISCARDED' \
         AND ($3::text IS NULL OR id <> $3) LIMIT 1",
    )
    .bind(tenant_id)
    .bind(&sha256)
    .bind(self_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let duplicate_file = duplicate.is_some() && revision_of.is_none();
    let aliases = load_aliases(conn, tenant_id).await?;
    let parsed = parse_file(bytes, filename, mime, &aliases)?;
    if parsed.rows.len() > MAX_DATA_ROWS {
        return Err(ApiError::bad(format!(
            "File has more than {MAX_DATA_ROWS} rows"
        )));
    }
    if parsed.headers.len() > MAX_COLUMNS {
        return Err(ApiError::bad(format!(
            "File has more than {MAX_COLUMNS} columns"
        )));
    }
    let provider = parsed.provider;
    let courier = courier_in.unwrap_or(provider).to_string();
    let mismatch = courier_in.is_some_and(|c| c != provider);
    let indexes = build_indexes(conn, tenant_id, &parsed).await?;
    let order_fields: Vec<IdentifierField> = parsed
        .identifier_order
        .iter()
        .map(|f| match *f {
            "displayId" => IdentifierField::DisplayId,
            "trackingCode" => IdentifierField::TrackingCode,
            "orderId" => IdentifierField::OrderId,
            _ => IdentifierField::ConsignmentId,
        })
        .collect();
    let mut matches = Vec::new();
    let mut matched_order_ids: Vec<String> = Vec::new();
    for row in parsed.rows.iter().filter(|r| r.row_class == "DATA") {
        let m = match_row(
            &MatchIdentifier {
                consignment_id: row.consignment_id.clone(),
                display_id: row.display_id.clone(),
                tracking_code: row.tracking_code.clone(),
            },
            &order_fields,
            &indexes,
        );
        if let Some(oid) = &m.order_id {
            matched_order_ids.push(oid.clone());
        }
        matches.push(m);
    }
    let expected = expected_for_orders(conn, tenant_id, &matched_order_ids).await?;
    let mut rows = Vec::new();
    let mut data_cursor = 0usize;
    let mut matched_count = 0usize;
    let mut data_count = 0usize;
    for row in &parsed.rows {
        let is_data = row.row_class == "DATA";
        let m = if is_data {
            data_count += 1;
            let m = matches.get(data_cursor);
            data_cursor += 1;
            m
        } else {
            None
        };
        let method = m.map(|m| m.method.as_str()).unwrap_or("NONE");
        if is_data && method != "NONE" {
            matched_count += 1;
        }
        let order_id = m.and_then(|m| m.order_id.clone());
        let exp = order_id.as_ref().and_then(|id| expected.get(id).copied());
        let findings = eval_row(&RowCtx {
            row_class: row.row_class.clone(),
            row_kind: row.row_kind.clone(),
            has_identifier: row.consignment_id.is_some()
                || row.display_id.is_some()
                || row.tracking_code.is_some(),
            matched: method != "NONE",
            residual: row.residual,
            arithmetic_delta: row.arithmetic_delta,
            declared_charges: row.charges,
            effective_collected: row.collected,
            effective_net: row.net,
            gross_collected: Some(row.collected),
            expected_cod: exp,
            expected_cod_divergence: false,
        });
        let context = match_context(row, m);
        rows.push(PreparedRow {
            row: row.clone(),
            order_id,
            dispatch_id: m.and_then(|m| m.dispatch_id.clone()),
            credential_set_id: m.and_then(|m| m.credential_set_id.clone()),
            match_method: method.to_string(),
            match_context: context,
            findings,
            expected: exp,
        });
    }
    let invoice_findings = eval_invoice(
        duplicate_file,
        parsed.proven,
        parsed.structure_only,
        mismatch,
    );
    let mut prepared = Prepared {
        parsed,
        courier,
        sha256,
        duplicate_file,
        rows,
        invoice_findings,
        matched_count,
        data_count,
        state: String::new(),
    };
    prepared.state = resolve_state(&prepared);
    Ok(prepared)
}

fn match_context(row: &ParsedRow, m: Option<&ecomate_domain::settlement::MatchResult>) -> Value {
    let Some(m) = m else { return json!({}) };
    match m.method.as_str() {
        "BY_CONSIGNMENT" => json!({"field": "consignmentId",
            "value": row.consignment_id, "via": m.via,
            "credentialSetId": m.credential_set_id}),
        "BY_ORDER_DISPLAYID" => json!({"field": "displayId",
            "value": row.display_id}),
        "BY_ORDER_EXTERNALID" => json!({"field": "displayId→externalOrderId",
            "value": row.display_id}),
        "BY_TRACKING" => json!({"field": "trackingCode",
            "value": row.tracking_code, "via": m.via,
            "credentialSetId": m.credential_set_id}),
        _ => json!({"attemptedOrder": ["consignmentId", "displayId",
            "trackingCode"]}),
    }
}

fn resolve_state(p: &Prepared) -> String {
    let all = p.all_findings();
    if all.iter().any(|f| f.severity == "red" && f.blocking) {
        let data: Vec<_> = p
            .rows
            .iter()
            .filter(|r| r.row.row_class == "DATA")
            .collect();
        if !data.is_empty()
            && p.parsed.proven
            && data.iter().all(|r| {
                r.row.consignment_id.is_none()
                    && r.row.display_id.is_none()
                    && r.row.tracking_code.is_none()
            })
        {
            return "MAPPING_REQUIRED".into();
        }
        return "ISSUE_FOUND".into();
    }
    if all.iter().any(|f| f.severity == "yellow") {
        return "REVIEW_REQUIRED".into();
    }
    "READY_FOR_REVIEW".into()
}

async fn build_indexes(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    parsed: &Parsed,
) -> Result<MatchIndexes, ApiError> {
    let uniq = |vals: Vec<Option<String>>| -> Vec<String> {
        let mut v: Vec<String> = vals.into_iter().flatten().collect();
        v.sort();
        v.dedup();
        v
    };
    let consignments = uniq(
        parsed
            .rows
            .iter()
            .map(|r| r.consignment_id.clone())
            .collect(),
    );
    let display_ids = uniq(parsed.rows.iter().map(|r| r.display_id.clone()).collect());
    let trackings = uniq(
        parsed
            .rows
            .iter()
            .map(|r| r.tracking_code.clone())
            .collect(),
    );
    let mut ix = MatchIndexes {
        dispatch_by_consignment: HashMap::new(),
        dispatch_by_tracking: HashMap::new(),
        order_by_display_id: HashMap::new(),
        order_by_external_id: HashMap::new(),
        order_by_consignment: HashMap::new(),
        order_by_tracking: HashMap::new(),
    };
    if !consignments.is_empty() || !trackings.is_empty() {
        let dispatches = sqlx::query(
            "SELECT id, \"orderId\", \"consignmentId\", \"trackingCode\", \
             \"credentialSetId\" FROM \"Dispatch\" \
             WHERE tenant_id = $1::uuid \
             AND (\"consignmentId\" = ANY($2::text[]) \
                  OR \"trackingCode\" = ANY($3::text[])) ORDER BY id ASC",
        )
        .bind(tenant_id)
        .bind(&consignments)
        .bind(&trackings)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        for d in &dispatches {
            let Some(order_id) = d.get::<Option<String>, _>("orderId") else {
                continue;
            };
            let reference = DispatchRef {
                id: d.get("id"),
                order_id: Some(order_id),
                credential_set_id: d.get("credentialSetId"),
            };
            if let Some(c) = d.get::<Option<String>, _>("consignmentId") {
                ix.dispatch_by_consignment
                    .insert(norm_identifier(&c), reference.clone());
            }
            if let Some(t) = d.get::<Option<String>, _>("trackingCode") {
                ix.dispatch_by_tracking
                    .insert(norm_identifier(&t), reference);
            }
        }
    }
    if !display_ids.is_empty() || !consignments.is_empty() || !trackings.is_empty() {
        let orders = sqlx::query(
            "SELECT id, \"displayId\", \"courierConsignmentId\", \
             \"courierTrackingCode\" FROM \"Order\" \
             WHERE tenant_id = $1::uuid \
             AND (\"displayId\" = ANY($2::text[]) \
                  OR \"courierConsignmentId\" = ANY($3::text[]) \
                  OR \"courierTrackingCode\" = ANY($4::text[])) \
             ORDER BY id ASC",
        )
        .bind(tenant_id)
        .bind(&display_ids)
        .bind(&consignments)
        .bind(&trackings)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        for o in &orders {
            let id: String = o.get("id");
            if let Some(v) = o.get::<Option<String>, _>("displayId") {
                ix.order_by_display_id
                    .insert(norm_identifier(&v), id.clone());
            }
            if let Some(v) = o.get::<Option<String>, _>("courierConsignmentId") {
                ix.order_by_consignment
                    .insert(norm_identifier(&v), id.clone());
            }
            if let Some(v) = o.get::<Option<String>, _>("courierTrackingCode") {
                ix.order_by_tracking.insert(norm_identifier(&v), id);
            }
        }
    }
    Ok(ix)
}

async fn expected_for_orders(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    order_ids: &[String],
) -> Result<HashMap<String, Decimal>, ApiError> {
    let mut map = HashMap::new();
    if order_ids.is_empty() {
        return Ok(map);
    }
    let mut ids: Vec<String> = order_ids.to_vec();
    ids.sort();
    ids.dedup();
    let orders = sqlx::query(
        "SELECT o.id, o.\"paymentOptionType\", \
         o.\"paymentStatus\"::text AS \"paymentStatus\", \
         (o.\"trashedAt\" IS NOT NULL) AS trashed, o.total::text AS total, \
         s.name AS \"statusName\", o.\"courierStatus\" \
         FROM \"Order\" o \
         LEFT JOIN \"OrderStatus\" s ON s.id = o.\"statusId\" \
         AND s.tenant_id = $1::uuid \
         WHERE o.tenant_id = $1::uuid AND o.id = ANY($2::text[])",
    )
    .bind(tenant_id)
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let payments = sqlx::query(
        "SELECT \"orderId\", amount::text AS amount, \"gatewayCode\", \
         status::text AS status, \
         \"appliedCreditAmount\"::text AS applied FROM \"Payment\" \
         WHERE tenant_id = $1::uuid AND \"orderId\" = ANY($2::text[])",
    )
    .bind(tenant_id)
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    for o in &orders {
        let id: String = o.get("id");
        let facts: Vec<PaymentFact> = payments
            .iter()
            .filter(|p| p.get::<String, _>("orderId") == id)
            .map(|p| PaymentFact {
                amount_poisha: to_poisha(super::repo_courier::dec_text(p.get("amount"))),
                gateway_code: p
                    .get::<Option<String>, _>("gatewayCode")
                    .unwrap_or_default(),
                status: p.get("status"),
                applied_credit_poisha: to_poisha(super::repo_courier::dec_text(p.get("applied"))),
            })
            .collect();
        let res = expected_cod(&ExpectedCodOrder {
            payment_option_type: o.get("paymentOptionType"),
            payment_status: o.get("paymentStatus"),
            trashed: o.get("trashed"),
            status_name: o.get("statusName"),
            courier_status: o.get("courierStatus"),
            total_poisha: to_poisha(super::repo_courier::dec_text(o.get("total"))),
            payments: facts,
        });
        map.insert(id, Decimal::from(res.value_poisha) / Decimal::from(100));
    }
    Ok(map)
}

/// Invoice header facts for preview identity.
pub struct InvoiceHeader {
    /// Invoice id.
    pub id: String,
    /// Display id.
    pub display_id: String,
    /// State.
    pub state: String,
    /// Original filename.
    pub file_name: Option<String>,
    /// Mime.
    pub file_mime: Option<String>,
    /// Size.
    pub file_size: Option<i64>,
    /// Sha256.
    pub file_sha256: Option<String>,
}

/// Load invoice header + storage fields for preview/source/import.
pub async fn load_invoice_file(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: &str,
) -> Result<Option<(InvoiceHeader, Option<String>, String)>, ApiError> {
    let row = sqlx::query(
        "SELECT id, \"displayId\", state::text AS state, courier, \
         \"fileStorageId\", \"fileOriginalName\", \"fileMime\", \"fileSize\", \
         \"fileSha256\" FROM \"CourierSettlementInvoice\" \
         WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.map(|r| {
        let header = InvoiceHeader {
            id: r.get("id"),
            display_id: r.get("displayId"),
            state: r.get("state"),
            file_name: r.get("fileOriginalName"),
            file_mime: r.get("fileMime"),
            file_size: r.get("fileSize"),
            file_sha256: r.get("fileSha256"),
        };
        let storage: Option<String> = r.get("fileStorageId");
        let courier: String = r.get("courier");
        (header, storage, courier)
    }))
}

/// Invoice account only when all tagged rows agree (Node
/// deriveInvoiceCredentialSetId).
pub(super) fn derive_credential(p: &Prepared) -> Option<String> {
    let mut ids: Vec<&str> = p
        .rows
        .iter()
        .filter_map(|r| r.credential_set_id.as_deref())
        .collect();
    ids.sort_unstable();
    ids.dedup();
    if ids.len() == 1 {
        Some(ids[0].to_string())
    } else {
        None
    }
}
