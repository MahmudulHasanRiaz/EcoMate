//! Full filtered CSV exports (residual sweep Lane C).
//!
//! The admin list Export buttons used to serialise only the loaded
//! page in the browser. These endpoints export ALL rows matching
//! the same filters the list page sent, streamed in batches from
//! one tenant-scoped read-only transaction (`with_tenant` sets the
//! `app.tenant_id` GUC, so RLS applies; every query also carries an
//! explicit `tenant_id` predicate). Auth/roles/features come from
//! the route-meta table entries for `/api/exports/*`, mirroring the
//! corresponding list routes (products export is staff-only even
//! though the product list itself is public).
//!
//! Selection export: `ids=id1,id2` restricts to the checked rows
//! (the previous browser behaviour when a selection existed).

use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};

use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::{Extension, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use ecomate_db::{AccessMode, DbError, DbPool, TxOptions, with_tenant};
use serde::Deserialize;
use sqlx::{PgConnection, Row};
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::tenant_middleware::TenantContext;

#[derive(Clone)]
pub struct ExportsState {
    pub db: Arc<DbPool>,
}

pub fn routes(state: ExportsState) -> Router {
    Router::new()
        .route("/api/exports/orders", get(export_orders))
        .route("/api/exports/products", get(export_products))
        .route("/api/exports/customers", get(export_customers))
        .route("/api/exports/payments", get(export_payments))
        .route("/api/exports/refunds", get(export_refunds))
        .with_state(state)
}

/// Union of the filter params the five list pages send. Unknown
/// keys are ignored (serde default), same as the list endpoints.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportQuery {
    pub search: Option<String>,
    pub ids: Option<String>,
    // orders
    pub status_id: Option<String>,
    pub payment_status: Option<String>,
    pub courier: Option<String>,
    pub assigned_to_id: Option<String>,
    pub kind: Option<String>,
    pub include_trashed: Option<String>,
    pub trashed_only: Option<String>,
    pub date_from: Option<String>,
    pub date_to: Option<String>,
    /// Phase 7 gap: source EcoMate Website (orders export only;
    /// flag-gated like the orders list filter).
    pub website_id: Option<String>,
    // products
    pub category_id: Option<String>,
    pub status: Option<String>,
    // payments / refunds
    pub gateway_code: Option<String>,
    pub order_number: Option<String>,
    pub order_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
enum Bind {
    Text(String),
    Ids(Vec<String>),
}

/// A validated export: CSV headers + one batched SELECT. `$1` is
/// always the tenant id; filter binds follow from `$2`; the final
/// two placeholders are LIMIT/OFFSET (appended by the streamer).
#[derive(Debug)]
struct Spec {
    filename: &'static str,
    headers: &'static [&'static str],
    sql: String,
    binds: Vec<Bind>,
}

fn nonempty(v: &Option<String>) -> Option<String> {
    v.as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn escape_like(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

/// Accumulates WHERE predicates + binds; placeholder numbering
/// starts at $2 ($1 = tenant).
struct Where {
    parts: Vec<String>,
    binds: Vec<Bind>,
}

impl Where {
    fn new() -> Self {
        Self {
            parts: Vec::new(),
            binds: Vec::new(),
        }
    }
    fn bind(&mut self, v: String) -> String {
        self.binds.push(Bind::Text(v));
        format!("${}", self.binds.len() + 1)
    }
    fn ids(&mut self, q: &ExportQuery, column: &str) {
        if let Some(raw) = nonempty(&q.ids) {
            let ids: Vec<String> = raw
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .take(1000)
                .map(str::to_string)
                .collect();
            if !ids.is_empty() {
                self.binds.push(Bind::Ids(ids));
                let p = format!("${}", self.binds.len() + 1);
                self.parts.push(format!("{column} = ANY({p}::text[])"));
            }
        }
    }
    fn sql(&self) -> String {
        if self.parts.is_empty() {
            String::new()
        } else {
            format!(" AND {}", self.parts.join(" AND "))
        }
    }
}

const DATE: &str = "'YYYY-MM-DD'";
const TS: &str = "'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'";

fn orders_spec(q: &ExportQuery, website: Option<Uuid>) -> Result<Spec, String> {
    let mut w = Where::new();
    match (
        q.trashed_only.as_deref() == Some("true"),
        q.include_trashed.as_deref() == Some("true"),
    ) {
        (true, _) => w.parts.push("o.\"trashedAt\" IS NOT NULL".into()),
        (_, true) => {}
        _ => w.parts.push("o.\"trashedAt\" IS NULL".into()),
    }
    // Same kind semantics as the orders list plan: explicit kind
    // filters, otherwise RETURN rows stay out of the sales list.
    match nonempty(&q.kind).filter(|k| matches!(k.as_str(), "SALE" | "RETURN" | "EXCHANGE")) {
        Some(k) => {
            let p = w.bind(k);
            w.parts.push(format!("o.kind::text = {p}"));
        }
        None => w.parts.push("o.kind::text <> 'RETURN'".into()),
    }
    if let Some(search) = nonempty(&q.search) {
        let p = w.bind(format!("%{}%", escape_like(&search)));
        let like = |col: &str| format!("{col} ILIKE {p} ESCAPE '\\'");
        let mut ors = vec![
            like("o.\"displayId\""),
            like("o.\"courierConsignmentId\""),
            like("o.\"courierTrackingCode\""),
            like("o.\"guestName\""),
            like("o.\"customerFirstName\""),
            like("o.\"customerLastName\""),
            format!(
                "EXISTS (SELECT 1 FROM \"CustomerProfile\" c \
                 WHERE c.tenant_id = $1::uuid AND c.id = o.\"customerId\" AND {})",
                like("c.name")
            ),
            format!(
                "EXISTS (SELECT 1 FROM \"OrderItem\" i \
                 LEFT JOIN \"ProductVariant\" v \
                   ON v.tenant_id = $1::uuid AND v.id = i.\"variantId\" \
                 LEFT JOIN \"Product\" pr \
                   ON pr.tenant_id = $1::uuid AND pr.id = i.\"productId\" \
                 WHERE i.tenant_id = $1::uuid AND i.\"orderId\" = o.id \
                 AND ({} OR {}))",
                like("v.sku"),
                like("pr.sku")
            ),
        ];
        let digits: String = ecomate_core::phone::fold_bangla_digits(&search)
            .chars()
            .filter(|c| c.is_ascii_digit())
            .collect();
        if digits.len() >= 3 {
            let core = digits.strip_prefix('0').unwrap_or(&digits);
            let dp = w.bind(format!("%{}%", escape_like(core)));
            ors.push(format!("o.\"guestPhone\" LIKE {dp} ESCAPE '\\'"));
            ors.push(format!("o.\"customerPhone\" LIKE {dp} ESCAPE '\\'"));
        }
        w.parts.push(format!("({})", ors.join(" OR ")));
    }
    if let Some(s) = nonempty(&q.status_id) {
        let p = w.bind(s);
        w.parts.push(format!("o.\"statusId\" = {p}"));
    }
    if let Some(s) = nonempty(&q.payment_status) {
        let p = w.bind(s);
        w.parts.push(format!("o.\"paymentStatus\"::text = {p}"));
    }
    if let Some(s) = nonempty(&q.courier) {
        let p = w.bind(s);
        w.parts.push(format!("o.\"courierService\"::text = {p}"));
    }
    match nonempty(&q.assigned_to_id).as_deref() {
        None => {}
        Some("unassigned") => w.parts.push("o.\"assignedToId\" IS NULL".into()),
        Some(v) => {
            let p = w.bind(v.to_string());
            w.parts.push(format!("o.\"assignedToId\" = {p}"));
        }
    }
    if let Some(s) = nonempty(&q.date_from) {
        let p = w.bind(s);
        w.parts.push(format!("o.\"createdAt\" >= {p}::timestamptz"));
    }
    if let Some(s) = nonempty(&q.date_to) {
        let p = w.bind(s);
        w.parts.push(format!("o.\"createdAt\" <= {p}::timestamptz"));
    }
    // Phase 7 gap: same source-website scope as the orders
    // list. Only present when the flag is on + a valid uuid was
    // sent, so dark export SQL never names website_id.
    if let Some(wid) = website {
        let p = w.bind(wid.to_string());
        w.parts.push(format!("o.website_id = {p}::uuid"));
    }
    w.ids(q, "o.id");
    Ok(Spec {
        filename: "orders.csv",
        headers: &[
            "Order",
            "Date",
            "Customer",
            "Phone",
            "Email",
            "Status",
            "Kind",
            "Payment Status",
            "Courier",
            "Items",
            "Subtotal",
            "Shipping",
            "Discount",
            "Total",
        ],
        sql: format!(
            "SELECT o.\"displayId\" AS c0, \
                    to_char(o.\"createdAt\" AT TIME ZONE 'UTC', {TS}) AS c1, \
                    COALESCE(NULLIF(trim(coalesce(o.\"customerFirstName\",'') || ' ' || \
                      coalesce(o.\"customerLastName\",'')), ''), o.\"guestName\") AS c2, \
                    COALESCE(o.\"customerPhone\", o.\"guestPhone\") AS c3, \
                    o.\"customerEmail\" AS c4, st.name AS c5, o.kind::text AS c6, \
                    o.\"paymentStatus\"::text AS c7, o.\"courierService\"::text AS c8, \
                    (SELECT count(*) FROM \"OrderItem\" i \
                     WHERE i.tenant_id = $1::uuid AND i.\"orderId\" = o.id)::text AS c9, \
                    o.subtotal::text AS c10, o.\"shippingCharge\"::text AS c11, \
                    o.discount::text AS c12, o.total::text AS c13 \
             FROM \"Order\" o \
             LEFT JOIN \"OrderStatus\" st \
               ON st.tenant_id = $1::uuid AND st.id = o.\"statusId\" \
             WHERE o.tenant_id = $1::uuid{} \
             ORDER BY o.\"createdAt\" DESC, o.id ASC",
            w.sql()
        ),
        binds: w.binds,
    })
}

fn products_spec(q: &ExportQuery) -> Result<Spec, String> {
    let mut w = Where::new();
    if let Some(search) = nonempty(&q.search) {
        let p = w.bind(format!("%{}%", escape_like(&search)));
        w.parts.push(format!(
            "(p.name ILIKE {p} ESCAPE '\\' OR p.slug ILIKE {p} ESCAPE '\\' \
              OR p.sku ILIKE {p} ESCAPE '\\')"
        ));
    }
    if let Some(s) = nonempty(&q.category_id) {
        let p = w.bind(s);
        w.parts.push(format!("p.\"categoryId\" = {p}"));
    }
    // Draft semantics mirror the product list: drafts only when
    // status=draft is explicit, active tab = status active.
    match nonempty(&q.status).as_deref() {
        Some(s @ ("draft" | "active")) => {
            let p = w.bind(s.to_string());
            w.parts.push(format!("p.status = {p}"));
        }
        _ => w.parts.push("p.status <> 'draft'".into()),
    }
    w.ids(q, "p.id");
    Ok(Spec {
        filename: "products.csv",
        headers: &[
            "Name",
            "SKU",
            "Slug",
            "Type",
            "Status",
            "Active",
            "Category",
            "Brand",
            "Base Price",
            "Sale Price",
            "Effective Price",
            "Stock",
            "Created",
        ],
        sql: format!(
            "SELECT p.name AS c0, p.sku AS c1, p.slug AS c2, p.type AS c3, \
                    p.status AS c4, p.\"isActive\"::text AS c5, \
                    (SELECT c.name FROM \"Category\" c \
                     WHERE c.tenant_id = $1::uuid AND c.id = p.\"categoryId\") AS c6, \
                    (SELECT b.name FROM \"Brand\" b \
                     WHERE b.tenant_id = $1::uuid AND b.id = p.\"brandId\") AS c7, \
                    p.\"basePrice\"::text AS c8, p.\"salePrice\"::text AS c9, \
                    p.\"effectivePrice\"::text AS c10, p.stock::text AS c11, \
                    to_char(p.\"createdAt\" AT TIME ZONE 'UTC', {DATE}) AS c12 \
             FROM \"Product\" p \
             WHERE p.tenant_id = $1::uuid{} \
             ORDER BY p.\"createdAt\" DESC, p.id ASC",
            w.sql()
        ),
        binds: w.binds,
    })
}

fn customers_spec(q: &ExportQuery) -> Result<Spec, String> {
    let mut w = Where::new();
    if let Some(search) = nonempty(&q.search) {
        let p = w.bind(format!("%{}%", escape_like(&search)));
        w.parts.push(format!(
            "(cp.name ILIKE {p} ESCAPE '\\' OR cp.email ILIKE {p} ESCAPE '\\' \
              OR cp.phone ILIKE {p} ESCAPE '\\' \
              OR EXISTS (SELECT 1 FROM \"CustomerPhone\" ph \
                         WHERE ph.tenant_id = $1::uuid \
                           AND ph.\"customerProfileId\" = cp.id \
                           AND ph.phone ILIKE {p} ESCAPE '\\'))"
        ));
    }
    w.ids(q, "cp.id");
    Ok(Spec {
        filename: "customers.csv",
        headers: &["Name", "Phone", "Email", "Registered", "Orders"],
        sql: format!(
            "SELECT cp.name AS c0, cp.phone AS c1, cp.email AS c2, \
                    to_char(cp.\"createdAt\" AT TIME ZONE 'UTC', {DATE}) AS c3, \
                    (SELECT count(*) FROM \"Order\" o \
                     WHERE o.tenant_id = $1::uuid AND o.\"customerId\" = cp.id)::text AS c4 \
             FROM \"CustomerProfile\" cp \
             WHERE cp.tenant_id = $1::uuid{} \
             ORDER BY cp.\"createdAt\" DESC, cp.id ASC",
            w.sql()
        ),
        binds: w.binds,
    })
}

fn payments_spec(q: &ExportQuery) -> Result<Spec, String> {
    let mut w = Where::new();
    if let Some(s) = nonempty(&q.gateway_code) {
        let p = w.bind(s);
        w.parts.push(format!("p.\"gatewayCode\" = {p}"));
    }
    // List semantics: explicit status filters, otherwise VOID rows
    // stay out of the ledger.
    match nonempty(&q.status) {
        Some(s) => {
            let p = w.bind(s);
            w.parts.push(format!("p.status::text = {p}"));
        }
        None => w.parts.push("p.status::text <> 'VOID'".into()),
    }
    if let Some(s) = nonempty(&q.order_id) {
        let p = w.bind(s);
        w.parts.push(format!("p.\"orderId\" = {p}"));
    }
    if let Some(s) = nonempty(&q.order_number) {
        let p = w.bind(s);
        w.parts.push(format!(
            "EXISTS (SELECT 1 FROM \"Order\" o \
                     WHERE o.tenant_id = $1::uuid AND o.id = p.\"orderId\" \
                       AND o.\"displayId\" = {p})"
        ));
    }
    w.ids(q, "p.id");
    Ok(Spec {
        filename: "payments.csv",
        headers: &[
            "Order",
            "Gateway",
            "Account",
            "Amount",
            "Transaction ID",
            "Status",
            "Date",
        ],
        sql: format!(
            "SELECT o.\"displayId\" AS c0, p.\"gatewayCode\" AS c1, p.account AS c2, \
                    p.amount::text AS c3, p.\"transactionId\" AS c4, p.status::text AS c5, \
                    to_char(COALESCE(p.\"recordedAt\", p.\"createdAt\") \
                      AT TIME ZONE 'UTC', {DATE}) AS c6 \
             FROM \"Payment\" p \
             LEFT JOIN \"Order\" o \
               ON o.tenant_id = $1::uuid AND o.id = p.\"orderId\" \
             WHERE p.tenant_id = $1::uuid{} \
             ORDER BY p.\"createdAt\" DESC, p.id ASC",
            w.sql()
        ),
        binds: w.binds,
    })
}

fn refunds_spec(q: &ExportQuery) -> Result<Spec, String> {
    let mut w = Where::new();
    if let Some(s) = nonempty(&q.status) {
        let p = w.bind(s);
        w.parts.push(format!("r.status = {p}"));
    }
    if let Some(s) = nonempty(&q.order_id) {
        let p = w.bind(s);
        w.parts.push(format!("r.\"orderId\" = {p}"));
    }
    w.ids(q, "r.id");
    Ok(Spec {
        filename: "refunds.csv",
        headers: &["Order", "Amount", "Method", "Reason", "Status", "Date"],
        sql: format!(
            "SELECT o.\"displayId\" AS c0, r.amount::text AS c1, r.method AS c2, \
                    r.reason AS c3, r.status AS c4, \
                    to_char(r.\"createdAt\" AT TIME ZONE 'UTC', {DATE}) AS c5 \
             FROM \"Refund\" r \
             LEFT JOIN \"Order\" o \
               ON o.tenant_id = $1::uuid AND o.id = r.\"orderId\" \
             WHERE r.tenant_id = $1::uuid{} \
             ORDER BY r.\"createdAt\" DESC, r.id ASC",
            w.sql()
        ),
        binds: w.binds,
    })
}

/// CSV cell escaping, identical contract to the admin `toCsv`
/// helper: quote when needed, neutralise spreadsheet formula
/// injection (`= + - @` / tab / CR prefixes) with a leading quote.
fn csv_cell(v: Option<&str>) -> String {
    let raw = v.unwrap_or("");
    let mut s = raw.to_string();
    if s.starts_with(['=', '+', '-', '@', '\t', '\r']) {
        s = format!("'{s}");
    }
    if s.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        s
    }
}

fn csv_row(cells: &[Option<String>]) -> String {
    let mut out = cells
        .iter()
        .map(|c| csv_cell(c.as_deref()))
        .collect::<Vec<_>>()
        .join(",");
    out.push('\n');
    out
}

const BATCH: i64 = 1000;

async fn stream_export(
    db: Arc<DbPool>,
    tenant: Uuid,
    spec: Spec,
    tx: mpsc::Sender<Result<Bytes, std::io::Error>>,
) {
    let header = format!(
        "\u{feff}{}\n",
        spec.headers
            .iter()
            .map(|h| csv_cell(Some(h)))
            .collect::<Vec<_>>()
            .join(",")
    );
    if tx.send(Ok(Bytes::from(header))).await.is_err() {
        return; // client went away before the first chunk
    }
    let columns = spec.headers.len();
    let opts = TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    };
    struct StreamFail(String);
    impl From<DbError> for StreamFail {
        fn from(e: DbError) -> Self {
            Self(e.to_string())
        }
    }
    let stream_tx = tx.clone();
    let result = with_tenant(&db, tenant, opts, move |conn: &mut PgConnection| {
        let tx = stream_tx;
        Box::pin(async move {
            let limit_ph = spec.binds.len() + 2;
            let offset_ph = spec.binds.len() + 3;
            let sql = format!("{} LIMIT ${limit_ph} OFFSET ${offset_ph}", spec.sql);
            let mut offset: i64 = 0;
            loop {
                let mut query = sqlx::query(sqlx::AssertSqlSafe(sql.as_str())).bind(tenant);
                for bind in &spec.binds {
                    query = match bind {
                        Bind::Text(v) => query.bind(v),
                        Bind::Ids(v) => query.bind(v),
                    };
                }
                let rows = query
                    .bind(BATCH)
                    .bind(offset)
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(|e| {
                        tracing::error!(error = %e, "export query failed");
                        StreamFail("export query failed".into())
                    })?;
                let count = rows.len() as i64;
                if count == 0 {
                    break;
                }
                let mut chunk = String::new();
                for row in &rows {
                    let cells: Vec<Option<String>> = (0..columns)
                        .map(|i| {
                            row.try_get::<Option<String>, _>(format!("c{i}").as_str())
                                .ok()
                                .flatten()
                        })
                        .collect();
                    chunk.push_str(&csv_row(&cells));
                }
                if tx.send(Ok(Bytes::from(chunk))).await.is_err() {
                    // Client disconnected: stop reading, roll back.
                    return Err(StreamFail("export query failed".into()));
                }
                offset += count;
                if count < BATCH {
                    break;
                }
            }
            Ok::<(), StreamFail>(())
        })
    })
    .await;
    if let Err(e) = result {
        // Headers are already sent; an error chunk truncates the
        // download visibly instead of silently passing a partial
        // file off as complete.
        tracing::error!(error = %e.0, "export stream failed");
        let _ = tx.send(Err(std::io::Error::other("export failed"))).await;
    }
}

/// mpsc receiver as a `Stream` for `Body::from_stream`.
struct ReceiverStream {
    rx: mpsc::Receiver<Result<Bytes, std::io::Error>>,
}

impl futures_core::Stream for ReceiverStream {
    type Item = Result<Bytes, std::io::Error>;
    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        self.rx.poll_recv(cx)
    }
}

fn tenant_uuid(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, Response> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse::<Uuid>().ok())
        .ok_or_else(|| {
            (
                StatusCode::FORBIDDEN,
                axum::Json(serde_json::json!({
                    "statusCode": 403,
                    "message": "Tenant context required",
                    "error": "Forbidden",
                })),
            )
                .into_response()
        })
}

fn respond(
    state: ExportsState,
    ctx: Option<Extension<TenantContext>>,
    spec: Result<Spec, String>,
) -> Response {
    let tenant = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(r) => return r,
    };
    let spec = match spec {
        Ok(s) => s,
        Err(message) => {
            return (
                StatusCode::BAD_REQUEST,
                axum::Json(serde_json::json!({
                    "statusCode": 400,
                    "message": message,
                    "error": "Bad Request",
                })),
            )
                .into_response();
        }
    };
    let filename = spec.filename;
    let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(8);
    tokio::spawn(stream_export(state.db.clone(), tenant, spec, tx));
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/csv; charset=utf-8")
        .header(
            header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"{filename}\""),
        )
        .body(Body::from_stream(ReceiverStream { rx }))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn export_orders(
    State(s): State<ExportsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ExportQuery>,
) -> Response {
    // Dark = param ignored; flag on + malformed = 400 (never
    // silently export every website), matching the list filter.
    let website = crate::website_commerce::parse_website_filter(
        q.website_id.as_deref(),
        crate::website_commerce::enabled(),
    );
    let spec = match website {
        Ok(w) => orders_spec(&q, w),
        Err(m) => Err(m),
    };
    respond(s, ctx, spec)
}

async fn export_products(
    State(s): State<ExportsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ExportQuery>,
) -> Response {
    respond(s, ctx, products_spec(&q))
}

async fn export_customers(
    State(s): State<ExportsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ExportQuery>,
) -> Response {
    respond(s, ctx, customers_spec(&q))
}

async fn export_payments(
    State(s): State<ExportsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ExportQuery>,
) -> Response {
    respond(s, ctx, payments_spec(&q))
}

async fn export_refunds(
    State(s): State<ExportsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ExportQuery>,
) -> Response {
    respond(s, ctx, refunds_spec(&q))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    fn q() -> ExportQuery {
        ExportQuery::default()
    }

    #[test]
    fn csv_cell_escapes_and_neutralises_formulas() {
        assert_eq!(csv_cell(Some("a,b")), "\"a,b\"");
        assert_eq!(csv_cell(Some("say \"hi\"")), "\"say \"\"hi\"\"\"");
        assert_eq!(
            csv_cell(Some("=HYPERLINK(\"x\")")),
            "\"'=HYPERLINK(\"\"x\"\")\""
        );
        assert_eq!(csv_cell(Some("+8801712345678")), "'+8801712345678");
        assert_eq!(csv_cell(None), "");
        assert_eq!(csv_cell(Some("plain")), "plain");
    }

    #[test]
    fn orders_spec_mirrors_list_filters() {
        let spec = orders_spec(
            &ExportQuery {
                search: Some("01712".into()),
                status_id: Some("st1".into()),
                courier: Some("STEADFAST".into()),
                assigned_to_id: Some("unassigned".into()),
                kind: Some("SALE".into()),
                ..q()
            },
            None,
        )
        .unwrap();
        assert!(spec.sql.contains("o.tenant_id = $1::uuid"));
        assert!(spec.sql.contains("o.\"trashedAt\" IS NULL"));
        assert!(spec.sql.contains("o.kind::text = $2"));
        assert!(spec.sql.contains("o.\"statusId\" ="));
        assert!(spec.sql.contains("o.\"courierService\"::text ="));
        assert!(spec.sql.contains("o.\"assignedToId\" IS NULL"));
        // search bind + phone-digits bind + status + courier + kind
        assert_eq!(spec.binds.len(), 5);
    }

    #[test]
    fn orders_spec_defaults_exclude_returns_and_trash() {
        let spec = orders_spec(&q(), None).unwrap();
        assert!(spec.sql.contains("o.kind::text <> 'RETURN'"));
        assert!(spec.sql.contains("o.\"trashedAt\" IS NULL"));
        let trashed = orders_spec(
            &ExportQuery {
                trashed_only: Some("true".into()),
                ..q()
            },
            None,
        )
        .unwrap();
        assert!(trashed.sql.contains("o.\"trashedAt\" IS NOT NULL"));
    }

    #[test]
    fn orders_spec_website_filter_dark_and_live() {
        let dark = orders_spec(&q(), None).unwrap();
        assert!(!dark.sql.contains("website_id"), "{}", dark.sql);
        let wid = Uuid::new_v4();
        let live = orders_spec(&q(), Some(wid)).unwrap();
        assert!(live.sql.contains("o.website_id = $2::uuid"), "{}", live.sql);
        assert_eq!(live.binds, vec![Bind::Text(wid.to_string())]);
    }

    #[test]
    fn products_spec_draft_semantics() {
        let active = products_spec(&ExportQuery {
            status: Some("active".into()),
            category_id: Some("cat1".into()),
            ..q()
        })
        .unwrap();
        assert!(active.sql.contains("p.\"categoryId\" = $2"));
        assert!(active.sql.contains("p.status = $3"));
        let plain = products_spec(&q()).unwrap();
        assert!(plain.sql.contains("p.status <> 'draft'"));
    }

    #[test]
    fn payments_spec_void_semantics_and_ids() {
        let spec = payments_spec(&ExportQuery {
            gateway_code: Some("bkash".into()),
            ids: Some("a,b, c".into()),
            ..q()
        })
        .unwrap();
        assert!(spec.sql.contains("p.status::text <> 'VOID'"));
        assert!(spec.sql.contains("p.id = ANY($3::text[])"));
        assert_eq!(
            spec.binds[1],
            Bind::Ids(vec!["a".into(), "b".into(), "c".into()])
        );
        let pending = payments_spec(&ExportQuery {
            status: Some("PENDING".into()),
            ..q()
        })
        .unwrap();
        assert!(pending.sql.contains("p.status::text = $2"));
    }

    #[test]
    fn customers_and_refunds_specs_are_tenant_scoped() {
        let c = customers_spec(&ExportQuery {
            search: Some("rahim".into()),
            ..q()
        })
        .unwrap();
        assert!(c.sql.contains("cp.tenant_id = $1::uuid"));
        assert!(c.sql.contains("\"CustomerPhone\""));
        let r = refunds_spec(&q()).unwrap();
        assert!(r.sql.contains("r.tenant_id = $1::uuid"));
        assert_eq!(r.headers.len(), 6);
    }
}
