//! Wave 14 courier-settlement read tranche. Node evidence fetched
//! via GitHub get_file_contents (MahmudulHasanRiaz/EcoMate main):
//! courier-settlement.controller.ts (local wave10 copy),
//! overview.service.ts, exceptions.service.ts,
//! column-mapping.service.ts, adjustments.service.ts (list),
//! reconciliation.service.ts (listFinanceRules), snapshot.service.ts,
//! dto/courier-settlement.dto.ts, overview-query.ts,
//! courier-settlement-drizzle.repository.ts (read SQL shapes),
//! courier-settlement-pinned-drizzle.repository.ts (scalar specs),
//! cost-projection.ts (FINALIZED_INVOICE_STATES), economics.ts.
//! tenant_id=$1::uuid on every table/join/subquery; Decimal sums
//! ::text parsed exact, round2 = HALF_UP 2dp (Node float round2
//! divergences not replicated); dates stored UTC wall, emitted
//! ISO-Z; Prisma Decimal fields emitted ::text strings.

use std::collections::HashMap;

use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::dto::ApiError;
use super::repo::db_err;

const FINALIZED: [&str; 5] = [
    "ACCOUNTING_POSTED",
    "FINALIZED_PENDING_ACCOUNTING",
    "ACCOUNTING_SKIPPED_ACCOUNTING_DISABLED",
    "ADJUSTED",
    "RECONCILED",
];
const DRAFT: [&str; 3] = ["UPLOADED", "ANALYZED", "MAPPING_REQUIRED"];
pub(super) const TS: &str = "'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'";

pub(super) fn round2(d: Decimal) -> Decimal {
    d.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
}

/// Exact Decimal -> JSON number (Node Number()/round2 outputs).
pub(super) fn num(d: Decimal) -> Value {
    serde_json::from_str(&round2(d).normalize().to_string()).unwrap_or_else(|_| json!(0))
}

pub(super) fn dec_text(v: Option<String>) -> Decimal {
    v.and_then(|s| s.parse().ok()).unwrap_or(Decimal::ZERO)
}

pub(super) fn dec_value(v: &Value) -> Decimal {
    match v {
        Value::Number(n) => n.to_string().parse().unwrap_or(Decimal::ZERO),
        Value::String(s) => s.parse().unwrap_or(Decimal::ZERO),
        _ => Decimal::ZERO,
    }
}

/// Account filter: 0=all, 1=legacy(NULL), 2=specific id.
pub struct AccountFilter {
    pub mode: i64,
    pub id: Option<String>,
}

impl AccountFilter {
    pub fn from_query(raw: Option<&str>) -> Self {
        match raw.filter(|s| !s.is_empty()) {
            None => Self { mode: 0, id: None },
            Some("legacy") => Self { mode: 1, id: None },
            Some(id) => Self {
                mode: 2,
                id: Some(id.to_string()),
            },
        }
    }
}

/// SQL fragment: column matches account params ($m mode, $i id).
fn acct(col: &str, mode: usize, id: usize) -> String {
    format!(
        "(${mode}::bigint = 0 OR (${mode}::bigint = 1 AND {col} IS NULL) \
         OR (${mode}::bigint = 2 AND {col} = ${id}))"
    )
}

pub(super) async fn rows_json(
    conn: &mut PgConnection,
    sql: String,
    binds: Vec<Bind>,
) -> Result<Vec<Value>, ApiError> {
    let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
    for b in &binds {
        q = match b {
            Bind::Tenant(t) => q.bind(*t),
            Bind::Text(s) => q.bind(s.as_deref()),
            Bind::Int(n) => q.bind(*n),
            Bind::Bool(v) => q.bind(*v),
            Bind::Texts(v) => q.bind(v),
        };
    }
    let rows = q.fetch_all(&mut *conn).await.map_err(db_err)?;
    Ok(rows.iter().map(|r| r.get::<Value, _>("j")).collect())
}

pub(super) enum Bind {
    Tenant(Uuid),
    Text(Option<String>),
    Int(i64),
    Bool(bool),
    Texts(Vec<String>),
}

pub(super) fn text(v: Option<&str>) -> Bind {
    Bind::Text(v.map(str::to_string))
}

// ── Invoices list ──

pub struct InvoiceListParams {
    pub page: i64,
    pub limit: i64,
    pub state: Option<String>,
    pub draft: bool,
    pub courier: Option<String>,
    pub account: AccountFilter,
    pub search: Option<String>,
    pub from_wall: Option<String>,
    pub to_wall: Option<String>,
}

/// GET /api/courier-settlement/invoices (overview.listInvoices;
/// openExceptions = ALL exception count, Node naming kept).
pub async fn list_invoices(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    p: &InvoiceListParams,
) -> Result<Value, ApiError> {
    let search = p.search.as_ref().map(|s| {
        let esc = s
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_");
        format!("%{esc}%")
    });
    // $1 tenant $2 draft $3 draftStates $4 state $5 courier
    // $6 acctMode $7 acctId $8 search $9 from $10 to
    let where_sql = format!(
        "i.tenant_id = $1::uuid \
         AND (NOT $2 OR i.state::text = ANY($3::text[])) \
         AND ($2 OR $4::text IS NULL OR i.state::text = $4) \
         AND ($5::text IS NULL OR i.courier = $5) \
         AND {} \
         AND ($8::text IS NULL OR i.\"displayId\" ILIKE $8 ESCAPE '\\' \
              OR i.\"invoiceNo\" ILIKE $8 ESCAPE '\\') \
         AND ($9::text IS NULL OR i.\"invoiceDate\" >= $9::timestamp) \
         AND ($10::text IS NULL OR i.\"invoiceDate\" <= $10::timestamp)",
        acct("i.\"credentialSetId\"", 6, 7)
    );
    let binds = || {
        vec![
            Bind::Tenant(tenant_id),
            Bind::Bool(p.draft),
            Bind::Texts(DRAFT.iter().map(|s| s.to_string()).collect()),
            text(p.state.as_deref()),
            text(p.courier.as_deref()),
            Bind::Int(p.account.mode),
            text(p.account.id.as_deref()),
            text(search.as_deref()),
            text(p.from_wall.as_deref()),
            text(p.to_wall.as_deref()),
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
    page_binds.push(Bind::Int(p.limit));
    page_binds.push(Bind::Int((p.page - 1) * p.limit));
    let items = rows_json(
        conn,
        format!(
            "SELECT jsonb_build_object('id',i.id,'displayId',i.\"displayId\",\
             'courier',i.courier,'provider',i.provider,\
             'credentialSetId',i.\"credentialSetId\",'invoiceNo',i.\"invoiceNo\",\
             'invoiceDate',to_char(i.\"invoiceDate\",{TS}),'rowCount',i.\"rowCount\",\
             'state',i.state::text,'accountingStatus',i.\"accountingStatus\"::text,\
             'effectiveTotals',i.\"effectiveTotals\",'isRevision',i.\"isRevision\",\
             'finalizedAt',to_char(i.\"finalizedAt\",{TS}),\
             'createdAt',to_char(i.\"createdAt\",{TS}),\
             'openExceptions',(SELECT count(*) FROM \"CourierSettlementException\" e \
               WHERE e.tenant_id = $1::uuid AND e.\"invoiceId\" = i.id)) AS j \
             FROM \"CourierSettlementInvoice\" i WHERE {where_sql} \
             ORDER BY i.\"createdAt\" DESC, i.id ASC LIMIT $11 OFFSET $12"
        ),
        page_binds,
    )
    .await?;
    // Never "page 1 of 0": an empty list is one empty page.
    let pages = ((total + p.limit - 1) / p.limit).max(1);
    Ok(json!({
        "data": items,
        "meta": { "page": p.page, "limit": p.limit, "total": total, "pages": pages },
    }))
}

// ── Balances ──

/// GET /api/courier-settlement/balances (overview.getBalances +
/// balancesOrders; from/to ignored by Node, LIMIT 5000 orders).
pub async fn balances(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    courier: Option<&str>,
    account: &AccountFilter,
) -> Result<Value, ApiError> {
    // $1 tenant $2 courier $3 acctMode $4 acctId; dispatch filter
    // applies only when courier/account given (Node), the mode/courier
    // predicates below are no-ops otherwise.
    let orders = rows_json(
        conn,
        format!(
            "SELECT jsonb_build_object('id',o.id,'displayId',o.\"displayId\",\
             'total',o.total::text,'courierStatus',o.\"courierStatus\") AS j \
             FROM \"Order\" o \
             WHERE o.tenant_id = $1::uuid \
             AND o.\"paymentOptionType\"::text = 'CASH_ON_DELIVERY' \
             AND o.\"trashedAt\" IS NULL \
             AND NOT EXISTS (SELECT 1 FROM \"OrderStatus\" cs \
               WHERE cs.tenant_id = $1::uuid AND cs.id = o.\"statusId\" \
               AND cs.name = 'Cancelled') \
             AND (($2::text IS NULL AND $3::bigint = 0) OR EXISTS \
               (SELECT 1 FROM \"Dispatch\" d WHERE d.tenant_id = $1::uuid \
                AND d.\"orderId\" = o.id \
                AND ($2::text IS NULL OR d.courier::text = $2) AND {})) \
             ORDER BY o.id ASC LIMIT 5000",
            acct("d.\"credentialSetId\"", 3, 4)
        ),
        vec![
            Bind::Tenant(tenant_id),
            text(courier),
            Bind::Int(account.mode),
            text(account.id.as_deref()),
        ],
    )
    .await?;
    if orders.is_empty() {
        return Ok(json!({
            "kpis": { "outstandingCod": 0, "payableToCourier": 0, "awaitingSettlement": 0 },
            "buckets": { "notYetCollected": 0, "collectedNotRemitted": 0 },
            "orders": [],
        }));
    }
    let ids: Vec<String> = orders
        .iter()
        .filter_map(|o| o.get("id").and_then(Value::as_str).map(str::to_string))
        .collect();
    let payments = rows_json(
        conn,
        "SELECT jsonb_build_object('orderId',\"orderId\",'amount',amount::text,\
         'status',status::text,'appliedCreditAmount',\"appliedCreditAmount\"::text,\
         'gatewayCode',\"gatewayCode\") AS j FROM \"Payment\" \
         WHERE tenant_id = $1::uuid AND \"orderId\" = ANY($2::text[]) ORDER BY id ASC"
            .to_string(),
        vec![Bind::Tenant(tenant_id), Bind::Texts(ids.clone())],
    )
    .await?;
    let settle = rows_json(
        conn,
        format!(
            "SELECT jsonb_build_object('orderId',r.\"orderId\",\
             'effectiveCollected',r.\"effectiveCollected\"::text,\
             'effectiveCharges',r.\"effectiveCharges\"::text,\
             'effectiveNet',r.\"effectiveNet\"::text) AS j \
             FROM \"CourierSettlementRow\" r \
             JOIN \"CourierSettlementInvoice\" i ON i.id = r.\"invoiceId\" \
               AND i.tenant_id = $1::uuid \
             WHERE r.tenant_id = $1::uuid AND r.\"orderId\" = ANY($2::text[]) \
             AND r.\"supersededByRowId\" IS NULL AND r.\"rowClass\"::text = 'DATA' \
             AND {} AND i.state::text = ANY($5::text[]) ORDER BY r.id ASC",
            acct("r.\"credentialSetId\"", 3, 4)
        ),
        vec![
            Bind::Tenant(tenant_id),
            Bind::Texts(ids),
            Bind::Int(account.mode),
            text(account.id.as_deref()),
            Bind::Texts(FINALIZED.iter().map(|s| s.to_string()).collect()),
        ],
    )
    .await?;
    let mut pay_by: HashMap<String, Vec<Value>> = HashMap::new();
    for p in payments {
        if let Some(k) = p.get("orderId").and_then(Value::as_str) {
            pay_by.entry(k.to_string()).or_default().push(p);
        }
    }
    let mut row_by: HashMap<String, Vec<Value>> = HashMap::new();
    for r in settle {
        if let Some(k) = r.get("orderId").and_then(Value::as_str) {
            row_by.entry(k.to_string()).or_default().push(r);
        }
    }
    let (mut out_total, mut pay_total, mut awaiting) =
        (Decimal::ZERO, Decimal::ZERO, Decimal::ZERO);
    let (mut not_yet, mut not_remitted) = (Decimal::ZERO, Decimal::ZERO);
    let mut out_orders = Vec::new();
    for o in &orders {
        let id = o.get("id").and_then(Value::as_str).unwrap_or_default();
        let pays = pay_by.get(id).map(Vec::as_slice).unwrap_or(&[]);
        let rows = row_by.get(id).map(Vec::as_slice).unwrap_or(&[]);
        // overview.expectedCodOf (not economics.expectedCod).
        let cs = o
            .get("courierStatus")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_lowercase();
        let expected =
            if cs == "exceptional" || (!cs.is_empty() && cs.ends_with("_approval_pending")) {
                Decimal::ZERO
            } else {
                let paid: Decimal = pays
                    .iter()
                    .filter(|p| {
                        p.get("status").and_then(Value::as_str) == Some("PAID")
                            && p.get("gatewayCode").and_then(Value::as_str)
                                != Some("courier_settlement")
                    })
                    .map(|p| dec_value(p.get("amount").unwrap_or(&Value::Null)))
                    .sum();
                let applied: Decimal = pays
                    .iter()
                    .map(|p| dec_value(p.get("appliedCreditAmount").unwrap_or(&Value::Null)))
                    .sum();
                let total = dec_value(o.get("total").unwrap_or(&Value::Null));
                round2(total - paid - applied).max(Decimal::ZERO)
            };
        let sum = |key: &str| {
            round2(
                rows.iter()
                    .map(|r| dec_value(r.get(key).unwrap_or(&Value::Null)))
                    .sum::<Decimal>(),
            )
        };
        let (collected, charges, net) = (
            sum("effectiveCollected"),
            sum("effectiveCharges"),
            sum("effectiveNet"),
        );
        let position = round2(expected - charges - net);
        let outstanding = round2(position.max(Decimal::ZERO));
        let payable = round2((-position).max(Decimal::ZERO));
        out_total = round2(out_total + outstanding);
        pay_total = round2(pay_total + payable);
        if rows.is_empty() {
            awaiting = round2(awaiting + expected);
        }
        not_yet = round2(not_yet + (expected - collected).max(Decimal::ZERO));
        not_remitted = round2(not_remitted + (collected - charges - net).max(Decimal::ZERO));
        if outstanding > Decimal::ZERO || position < Decimal::ZERO || !rows.is_empty() {
            out_orders.push(json!({
                "orderId": id,
                "displayId": o.get("displayId"),
                "expectedCod": num(expected),
                "collected": num(collected),
                "charges": num(charges),
                "net": num(net),
                "codPosition": num(position),
                "outstandingCod": num(outstanding),
                "payableToCourier": num(payable),
                "settlementRows": rows.len(),
            }));
        }
    }
    Ok(json!({
        "kpis": {
            "outstandingCod": num(out_total),
            "payableToCourier": num(pay_total),
            "awaitingSettlement": num(awaiting),
        },
        "buckets": {
            "notYetCollected": num(not_yet),
            "collectedNotRemitted": num(not_remitted),
        },
        "orders": out_orders,
    }))
}

// ── Overview ──

/// GET /api/courier-settlement/overview (overview.getOverview +
/// overviewRaw; byAccount deliberately ignores the account filter
/// and shipping sums are not date-bounded — Node verbatim).
pub async fn overview(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    from_wall: &str,
    to_wall: &str,
    range_json: Value,
    courier: Option<&str>,
    account: &AccountFilter,
) -> Result<Value, ApiError> {
    let finalized = || Bind::Texts(FINALIZED.iter().map(|s| s.to_string()).collect());
    let by_state = rows_json(
        conn,
        format!(
            "SELECT jsonb_build_object('state',i.state::text,'n',count(*)) AS j \
             FROM \"CourierSettlementInvoice\" i WHERE i.tenant_id = $1::uuid AND {} \
             GROUP BY i.state",
            acct("i.\"credentialSetId\"", 2, 3)
        ),
        vec![
            Bind::Tenant(tenant_id),
            Bind::Int(account.mode),
            text(account.id.as_deref()),
        ],
    )
    .await?;
    // Node: no invoice join at all when account absent; severity
    // counts include every status, open counts status='open'.
    let exc_counts = rows_json(
        conn,
        format!(
            "SELECT jsonb_build_object('severity',e.severity,'status',e.status,\
             'n',count(*)) AS j FROM \"CourierSettlementException\" e \
             LEFT JOIN \"CourierSettlementInvoice\" i ON i.id = e.\"invoiceId\" \
               AND i.tenant_id = $1::uuid \
             WHERE e.tenant_id = $1::uuid AND {} GROUP BY e.severity, e.status",
            acct("i.\"credentialSetId\"", 2, 3)
        ),
        vec![
            Bind::Tenant(tenant_id),
            Bind::Int(account.mode),
            text(account.id.as_deref()),
        ],
    )
    .await?;
    let flow = rows_json(
        conn,
        format!(
            "SELECT jsonb_build_object(\
             'collected',sum(r.\"effectiveCollected\")::text,\
             'charges',sum(r.\"effectiveCharges\")::text,\
             'net',sum(r.\"effectiveNet\")::text,\
             'positive',sum(r.\"effectiveNet\") FILTER (WHERE r.\"effectiveNet\" > 0)::text,\
             'negative',sum(r.\"effectiveNet\") FILTER (WHERE r.\"effectiveNet\" < 0)::text) AS j \
             FROM \"CourierSettlementRow\" r \
             JOIN \"CourierSettlementInvoice\" i ON i.id = r.\"invoiceId\" \
               AND i.tenant_id = $1::uuid \
             WHERE r.tenant_id = $1::uuid AND r.\"supersededByRowId\" IS NULL \
             AND r.\"rowClass\"::text = 'DATA' AND {} \
             AND i.state::text = ANY($4::text[]) \
             AND i.\"finalizedAt\" >= $5::timestamp AND i.\"finalizedAt\" <= $6::timestamp",
            acct("r.\"credentialSetId\"", 2, 3)
        ),
        vec![
            Bind::Tenant(tenant_id),
            Bind::Int(account.mode),
            text(account.id.as_deref()),
            finalized(),
            text(Some(from_wall)),
            text(Some(to_wall)),
        ],
    )
    .await?;
    let shipping = rows_json(
        conn,
        format!(
            "SELECT jsonb_build_object('total',sum(o.\"shippingCharge\")::text) AS j \
             FROM \"Order\" o WHERE o.tenant_id = $1::uuid AND EXISTS \
             (SELECT 1 FROM \"CourierSettlementRow\" r \
              JOIN \"CourierSettlementInvoice\" i ON i.id = r.\"invoiceId\" \
                AND i.tenant_id = $1::uuid \
              WHERE r.tenant_id = $1::uuid AND r.\"orderId\" = o.id \
              AND r.\"supersededByRowId\" IS NULL AND {} \
              AND i.state::text = ANY($4::text[]))",
            acct("r.\"credentialSetId\"", 2, 3)
        ),
        vec![
            Bind::Tenant(tenant_id),
            Bind::Int(account.mode),
            text(account.id.as_deref()),
            finalized(),
        ],
    )
    .await?;
    let groups = rows_json(
        conn,
        "SELECT jsonb_build_object('credentialSetId',r.\"credentialSetId\",\
         'n',count(*),'collected',sum(r.\"effectiveCollected\")::text,\
         'charges',sum(r.\"effectiveCharges\")::text,\
         'net',sum(r.\"effectiveNet\")::text) AS j \
         FROM \"CourierSettlementRow\" r \
         JOIN \"CourierSettlementInvoice\" i ON i.id = r.\"invoiceId\" \
           AND i.tenant_id = $1::uuid \
         WHERE r.tenant_id = $1::uuid AND r.\"supersededByRowId\" IS NULL \
         AND r.\"rowClass\"::text = 'DATA' AND i.state::text = ANY($2::text[]) \
         AND i.\"finalizedAt\" >= $3::timestamp AND i.\"finalizedAt\" <= $4::timestamp \
         GROUP BY r.\"credentialSetId\""
            .to_string(),
        vec![
            Bind::Tenant(tenant_id),
            finalized(),
            text(Some(from_wall)),
            text(Some(to_wall)),
        ],
    )
    .await?;
    let invariant = rows_json(
        conn,
        format!(
            "SELECT jsonb_build_object('charges',sum(r.\"effectiveCharges\")::text) AS j \
             FROM \"CourierSettlementRow\" r \
             JOIN \"CourierSettlementInvoice\" i ON i.id = r.\"invoiceId\" \
               AND i.tenant_id = $1::uuid \
             WHERE r.tenant_id = $1::uuid AND r.\"supersededByRowId\" IS NULL \
             AND r.\"rowClass\"::text = 'DATA' AND {} \
             AND i.state::text = ANY($4::text[])",
            acct("r.\"credentialSetId\"", 2, 3)
        ),
        vec![
            Bind::Tenant(tenant_id),
            Bind::Int(account.mode),
            text(account.id.as_deref()),
            finalized(),
        ],
    )
    .await?;
    let bal = balances(conn, tenant_id, courier, account).await?;
    let f = flow.first().cloned().unwrap_or_else(|| json!({}));
    let get = |v: &Value, k: &str| dec_text(v.get(k).and_then(Value::as_str).map(str::to_string));
    let (collected, charges, net) = (
        round2(get(&f, "collected")),
        round2(get(&f, "charges")),
        round2(get(&f, "net")),
    );
    let cash_received = round2(get(&f, "positive"));
    let cash_disbursed = round2(-get(&f, "negative"));
    let shipping_total = shipping
        .first()
        .map(|v| get(v, "total"))
        .unwrap_or(Decimal::ZERO);
    let exc_sum = |key: &str, want: &str| -> i64 {
        exc_counts
            .iter()
            .filter(|e| e.get(key).and_then(Value::as_str) == Some(want))
            .map(|e| e.get("n").and_then(Value::as_i64).unwrap_or(0))
            .sum()
    };
    let mut states = serde_json::Map::new();
    for s in &by_state {
        if let Some(name) = s.get("state").and_then(Value::as_str) {
            states.insert(name.to_string(), s.get("n").cloned().unwrap_or(json!(0)));
        }
    }
    let current_charges = round2(
        invariant
            .first()
            .map(|v| get(v, "charges"))
            .unwrap_or(Decimal::ZERO),
    );
    Ok(json!({
        "range": range_json,
        "kpis": {
            "settledThisPeriod": {
                "net": num(cash_received - cash_disbursed),
                "cashReceived": num(cash_received),
                "cashDisbursed": num(cash_disbursed),
            },
            "courierCost": num(charges),
            "shippingMargin": num(shipping_total - charges),
            "codOutstanding": bal["kpis"]["outstandingCod"],
            "awaitingSettlement": bal["kpis"]["awaitingSettlement"],
            "exceptions": {
                "red": exc_sum("severity", "red"),
                "yellow": exc_sum("severity", "yellow"),
                "open": exc_sum("status", "open"),
            },
        },
        "waterfall": {
            "expected": num(collected), "collected": num(collected),
            "charges": num(charges), "net": num(net),
            "cashReceived": num(cash_received), "cashDisbursed": num(cash_disbursed),
        },
        "invoicesByState": Value::Object(states),
        "byAccount": groups.iter().map(|g| json!({
            "credentialSetId": g.get("credentialSetId"),
            "rows": g.get("n"),
            "collected": num(get(g, "collected")),
            "charges": num(get(g, "charges")),
            "net": num(get(g, "net")),
        })).collect::<Vec<_>>(),
        "invariant": {
            "currentEffectiveCharges": num(current_charges),
            "periodCharges": num(charges),
            "equal": (current_charges - charges).abs() < Decimal::new(1, 6),
        },
    }))
}
