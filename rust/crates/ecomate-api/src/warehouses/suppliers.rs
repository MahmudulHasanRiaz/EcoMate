//! Suppliers (Node controller/service/drizzle repo). Shared helpers
//! for purchases.rs/purchases_grn.rs here; coordinator wires the
//! three mods + WarehousesState{db}. Money DECIMAL exact as Prisma
//! JSON string (normalised), TIMESTAMP(3) wall-UTC, tenant_id=$1::uuid.
//! Payment journal leg absent from evidence -> 501 when account resolves.
use super::WarehousesState;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbError, TxOptions, with_tenant};
use rust_decimal::Decimal;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sqlx::PgConnection;
use std::str::FromStr;
use uuid::Uuid;

#[derive(Debug)]
pub struct ApiError(pub HttpError);
impl From<DbError> for ApiError {
    fn from(_: DbError) -> Self {
        Self(HttpError::internal())
    }
}
impl ApiError {
    pub fn bad(m: impl Into<String>) -> Self {
        Self(HttpError::bad_request(m))
    }
    pub fn not_found(m: impl Into<String>) -> Self {
        Self(HttpError::not_found(m))
    }
    pub fn conflict(m: impl Into<String>) -> Self {
        Self(HttpError::conflict(m))
    }
    pub fn not_ported(what: &str) -> Self {
        Self(HttpError::new(
            501,
            format!("{what} not yet ported to Rust (wave21 warehouses)"),
        ))
    }
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status =
            StatusCode::from_u16(self.0.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let ts = time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_else(|_| "1970-01-01T00:00:00Z".into());
        (status, Json(self.0.body("/", &ts))).into_response()
    }
}
pub type HandlerResult = Result<Json<Value>, ApiError>;
/// 23505->P2002, 23503->P2003 (Node rethrowMapped); else 500.
pub fn db_err(e: sqlx::Error) -> ApiError {
    if let sqlx::Error::Database(db) = &e {
        match db.code().as_deref() {
            Some("23505") => return ApiError(HttpError::coded_db("P2002", "")),
            Some("23503") => return ApiError(HttpError::coded_db("P2003", "")),
            _ => {}
        }
    }
    tracing::error!(error = %e, "warehouses query failed");
    ApiError(HttpError::internal())
}
pub fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError::bad("Tenant context required"))
}
pub fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}
pub fn page_params(page: &Option<String>, per: &Option<String>, def: i64) -> (i64, i64) {
    let pg = page
        .as_deref()
        .and_then(|s| s.parse().ok())
        .filter(|v| *v != 0)
        .unwrap_or(1);
    let pp = per
        .as_deref()
        .and_then(|s| s.parse().ok())
        .filter(|v| *v != 0)
        .unwrap_or(def)
        .clamp(1, 100);
    (pg, pp)
}
pub fn meta(total: i64, page: i64, per: i64) -> Value {
    json!({"total":total,"page":page,"perPage":per,"totalPages":(total+per-1)/per})
}
const TS: &str = "'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'";
pub fn ts(col: &str) -> String {
    format!("to_char({col},{TS})")
}
pub fn ts_opt(col: &str) -> String {
    format!("CASE WHEN {col} IS NULL THEN NULL ELSE to_char({col},{TS}) END")
}
pub fn money(col: &str) -> String {
    format!("CASE WHEN {col} IS NULL THEN NULL ELSE rtrim(rtrim({col}::text,'0'),'.') END")
}
pub fn supplier_json() -> String {
    format!(
        r#"jsonb_build_object('tenantId',s.tenant_id,'id',s.id,'name',s.name,'slug',s.slug,
 'contactPerson',s."contactPerson",'email',s.email,'phone',s.phone,'address',s.address,
 'city',s.city,'country',s.country,'taxId',s."taxId",'paymentTerms',s."paymentTerms",
 'notes',s.notes,'isActive',s."isActive",'createdAt',{},'updatedAt',{},
 'totalPurchases',{},'totalPaid',{},'balance',{})"#,
        ts("s.\"createdAt\""),
        ts("s.\"updatedAt\""),
        money("s.\"totalPurchases\""),
        money("s.\"totalPaid\""),
        money("s.balance")
    )
}
pub fn invoice_json(a: &str) -> String {
    format!(
        r#"jsonb_build_object('tenantId',{a}.tenant_id,'id',{a}.id,'paymentId',{a}."paymentId",'invoiceNo',{a}."invoiceNo")"#
    )
}
pub fn payment_json(invoices: &str) -> String {
    format!(
        r#"jsonb_build_object('tenantId',p.tenant_id,'id',p.id,'supplierId',p."supplierId",
 'amount',{},'paidAt',{},'paymentMethod',p."paymentMethod",'accountId',p."accountId",
 'reference',p.reference,'notes',p.notes,'journalEntryId',p."journalEntryId",
 'reversalJournalEntryId',p."reversalJournalEntryId",'createdAt',{},'invoices',{invoices})"#,
        money("p.amount"),
        ts("p.\"paidAt\""),
        ts("p.\"createdAt\"")
    )
}
pub fn invoices_agg() -> String {
    format!(
        r#"COALESCE((SELECT jsonb_agg({} ORDER BY i.id ASC) FROM "SupplierPaymentInvoice" i
  WHERE i.tenant_id=$1::uuid AND i."paymentId"=p.id),'[]'::jsonb)"#,
        invoice_json("i")
    )
}
const PURCHASES_COUNT: &str =
    r#"(SELECT count(*) FROM "Purchase" pu WHERE pu.tenant_id=$1::uuid AND pu."supplierId"=s.id)"#;
pub fn field<'a>(d: &'a Map<String, Value>, k: &str) -> Option<Option<&'a Value>> {
    d.get(k).map(|v| if v.is_null() { None } else { Some(v) })
}
pub fn fstr(d: &Map<String, Value>, k: &str) -> Option<Option<String>> {
    field(d, k).map(|v| v.and_then(Value::as_str).map(str::to_string))
}
fn body(v: Value) -> Map<String, Value> {
    match v {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListQuery {
    pub active_only: Option<String>,
    pub page: Option<String>,
    pub per_page: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageQuery {
    pub page: Option<String>,
    pub per_page: Option<String>,
}

pub async fn list_suppliers(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (pg, per) = page_params(&q.page, &q.per_page, 20);
    let active = q.active_only.as_deref() == Some("true");
    let sql = format!(
        r#"SELECT {} || jsonb_build_object('_count',jsonb_build_object('purchases',{PURCHASES_COUNT})) AS j,
   count(*) OVER() AS total FROM "Supplier" s WHERE s.tenant_id=$1::uuid AND (NOT $2 OR s."isActive")
   ORDER BY s."createdAt" DESC, s.id DESC LIMIT $3 OFFSET $4"#,
        supplier_json()
    );
    let out = with_tenant(&s.db, t, ro(), |conn| Box::pin(async move {
        let rows: Vec<(Value, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(t).bind(active).bind(per).bind((pg - 1) * per)
            .fetch_all(&mut *conn).await.map_err(db_err)?;
        let total = rows.first().map(|r| r.1).unwrap_or(0);
        Ok::<_, ApiError>(json!({"data":rows.into_iter().map(|r| r.0).collect::<Vec<_>>(),"meta":meta(total, pg, per)}))
    })).await?;
    Ok(Json(out))
}

pub async fn create_supplier(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    Json(v): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let d = body(v);
    let req = |k: &str| {
        fstr(&d, k)
            .flatten()
            .filter(|x| !x.is_empty())
            .ok_or_else(|| ApiError::bad(format!("{k} must be a string")))
    };
    let (name, slug) = (req("name")?, req("slug")?);
    let sql = format!(
        r#"INSERT INTO "Supplier" AS s (tenant_id,id,name,slug,"contactPerson",email,phone,
   address,city,country,"taxId","paymentTerms",notes,"isActive","createdAt","updatedAt")
   VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,(now() AT TIME ZONE 'UTC'),
   (now() AT TIME ZONE 'UTC')) RETURNING {} AS j"#,
        supplier_json()
    );
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let ex: Option<(String,)> = sqlx::query_as(
                r#"SELECT id FROM "Supplier" WHERE tenant_id=$1::uuid AND slug=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&slug)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
            if ex.is_some() {
                return Err(ApiError::conflict("Supplier with this slug already exists"));
            }
            let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(name)
                .bind(slug)
                .bind(fstr(&d, "contactPerson").flatten())
                .bind(fstr(&d, "email").flatten())
                .bind(fstr(&d, "phone").flatten())
                .bind(fstr(&d, "address").flatten())
                .bind(fstr(&d, "city").flatten())
                .bind(
                    fstr(&d, "country")
                        .flatten()
                        .unwrap_or_else(|| "Bangladesh".into()),
                )
                .bind(fstr(&d, "taxId").flatten())
                .bind(fstr(&d, "paymentTerms").flatten())
                .bind(fstr(&d, "notes").flatten())
                .bind(
                    field(&d, "isActive")
                        .flatten()
                        .and_then(Value::as_bool)
                        .unwrap_or(true),
                )
                .fetch_one(&mut *conn)
                .await
                .map_err(db_err)?;
            Ok::<_, ApiError>(r.0)
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn get_supplier(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let sql = format!(
        r#"SELECT {} || jsonb_build_object('_count',jsonb_build_object('purchases',{PURCHASES_COUNT}),
     'payments',COALESCE((SELECT jsonb_agg(x.j ORDER BY x."createdAt" DESC, x.id DESC) FROM
       (SELECT {} AS j,p."createdAt",p.id FROM "SupplierPayment" p
        WHERE p.tenant_id=$1::uuid AND p."supplierId"=s.id
        ORDER BY p."createdAt" DESC, p.id DESC LIMIT 10) x),'[]'::jsonb)) AS j
   FROM "Supplier" s WHERE s.tenant_id=$1::uuid AND s.id=$2"#,
        supplier_json(),
        payment_json(&invoices_agg())
    );
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_err)?;
            r.map(|x| x.0)
                .ok_or_else(|| ApiError::not_found(format!("Supplier with ID {id} not found")))
        })
    })
    .await?;
    Ok(Json(out))
}

/// PUT supplier: undefined stripped, null binds NULL, updatedAt always bumped.
pub async fn update_supplier(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(v): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let d = body(v);
    let keys = [
        "name",
        "slug",
        "contactPerson",
        "email",
        "phone",
        "address",
        "city",
        "country",
        "taxId",
        "paymentTerms",
        "notes",
    ];
    let f: Vec<(bool, Option<String>)> = keys
        .iter()
        .map(|k| (d.contains_key(*k), fstr(&d, k).flatten()))
        .collect();
    let slug_check = f[1].1.clone().filter(|x| f[1].0 && !x.is_empty());
    let is_active = (
        d.contains_key("isActive"),
        field(&d, "isActive").flatten().and_then(Value::as_bool),
    );
    let sql = format!(
        r#"UPDATE "Supplier" AS s SET name=CASE WHEN $3 THEN $4 ELSE name END,
   slug=CASE WHEN $5 THEN $6 ELSE slug END,
   "contactPerson"=CASE WHEN $7 THEN $8 ELSE "contactPerson" END,
   email=CASE WHEN $9 THEN $10 ELSE email END, phone=CASE WHEN $11 THEN $12 ELSE phone END,
   address=CASE WHEN $13 THEN $14 ELSE address END, city=CASE WHEN $15 THEN $16 ELSE city END,
   country=CASE WHEN $17 THEN $18 ELSE country END, "taxId"=CASE WHEN $19 THEN $20 ELSE "taxId" END,
   "paymentTerms"=CASE WHEN $21 THEN $22 ELSE "paymentTerms" END,
   notes=CASE WHEN $23 THEN $24 ELSE notes END,
   "isActive"=CASE WHEN $25 THEN $26 ELSE "isActive" END, "updatedAt"=(now() AT TIME ZONE 'UTC')
   WHERE s.tenant_id=$1::uuid AND s.id=$2 RETURNING {} AS j"#,
        supplier_json()
    );
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let cur: Option<(String,)> = sqlx::query_as(
                r#"SELECT id FROM "Supplier" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
            if cur.is_none() {
                return Err(ApiError::not_found(format!(
                    "Supplier with ID {id} not found"
                )));
            }
            if let Some(slug) = slug_check {
                let ex: Option<(String,)> = sqlx::query_as(
                    r#"SELECT id FROM "Supplier" WHERE tenant_id=$1::uuid AND slug=$2 LIMIT 1"#,
                )
                .bind(t)
                .bind(slug)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_err)?;
                if ex.is_some_and(|r| r.0 != id) {
                    return Err(ApiError::conflict("Supplier with this slug already exists"));
                }
            }
            let mut q = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id);
            for (present, value) in f {
                q = q.bind(present).bind(value);
            }
            let r: Option<(Value,)> = q
                .bind(is_active.0)
                .bind(is_active.1)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_err)?;
            r.map(|x| x.0)
                .ok_or_else(|| ApiError::not_found(format!("Supplier with ID {id} not found")))
        })
    })
    .await?;
    Ok(Json(out))
}

/// DELETE supplier: purchase guard 409, payments FK -> P2003; returns row.
pub async fn delete_supplier(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let sql = format!(
        r#"DELETE FROM "Supplier" AS s WHERE s.tenant_id=$1::uuid AND s.id=$2
           RETURNING {} AS j"#,
        supplier_json()
    );
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| Box::pin(async move {
        let count_sql = format!(
            r#"SELECT {PURCHASES_COUNT} FROM "Supplier" s WHERE s.tenant_id=$1::uuid AND s.id=$2 LIMIT 1"#);
        let cur: Option<(i64,)> = sqlx::query_as(sqlx::AssertSqlSafe(count_sql.as_str()))
            .bind(t).bind(&id).fetch_optional(&mut *conn).await.map_err(db_err)?;
        let Some((count,)) = cur else {
            return Err(ApiError::not_found(format!("Supplier with ID {id} not found")));
        };
        if count > 0 {
            return Err(ApiError::conflict(format!(
                "Cannot delete supplier with {count} associated purchase(s). Remove purchase associations first.")));
        }
        let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(t).bind(&id).fetch_optional(&mut *conn).await.map_err(db_err)?;
        r.map(|x| x.0).ok_or_else(|| ApiError::not_found(format!("Supplier with ID {id} not found")))
    })).await?;
    Ok(Json(out))
}

pub fn exact_decimal(v: Option<&Value>) -> Option<Decimal> {
    match v {
        Some(Value::Number(n)) => Decimal::from_str(&n.to_string()).ok(),
        Some(Value::String(s)) => Decimal::from_str(s.trim()).ok(),
        _ => None,
    }
}

/// POST supplier payment: amount/balance, gateway/account, PINV seq,
/// totalPaid/balance, one tx; journal 501 if account resolves; row FOR UPDATE.
pub async fn create_supplier_payment(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(v): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let d = body(v);
    let amount =
        exact_decimal(d.get("amount")).filter(|a| *a > Decimal::ZERO && a.normalize().scale() <= 2);
    let sql = format!(
        r#"SELECT {} AS j FROM "SupplierPayment" p WHERE p.tenant_id=$1::uuid AND p.id=$2"#,
        payment_json(&invoices_agg())
    );
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| Box::pin(async move {
        let bal: Option<(String,)> = sqlx::query_as(
            r#"SELECT balance::text FROM "Supplier" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1 FOR UPDATE"#)
            .bind(t).bind(&id).fetch_optional(&mut *conn).await.map_err(db_err)?;
        let Some((balance,)) = bal else {
            return Err(ApiError::not_found(format!("Supplier with ID {id} not found")));
        };
        let Some(amount) = amount else {
            return Err(ApiError::bad(
                "Supplier payment amount must be a positive amount with at most 2 decimal places"));
        };
        let balance_dec = Decimal::from_str(&balance).unwrap_or_default();
        if amount > balance_dec {
            return Err(ApiError::conflict(format!(
                "Payment amount ({}) exceeds outstanding balance ({})",
                amount.normalize(), balance_dec.normalize())));
        }
        let account_id = resolve_account(conn, t, &d).await?;
        if account_id.is_some() {
            return Err(ApiError::not_ported(
                "supplier payment journal leg (PaymentJournalService.tryPostSupplierPayment)"));
        }
        let now = time::OffsetDateTime::now_utc() + time::Duration::hours(6); // Dhaka date
        let prefix = format!("PINV-{:02}{:02}{:02}-", now.year() % 100, now.month() as u8, now.day());
        let last: Option<(String,)> = sqlx::query_as(
            r#"SELECT "invoiceNo" FROM "SupplierPaymentInvoice" WHERE tenant_id=$1::uuid
               AND "invoiceNo" LIKE $2 ORDER BY "invoiceNo" DESC LIMIT 1"#)
            .bind(t).bind(format!("{prefix}%")).fetch_optional(&mut *conn).await.map_err(db_err)?;
        let seq = last.and_then(|r| r.0.rsplit('-').next()?.parse::<i64>().ok()).unwrap_or(0) + 1;
        let payment_id = Uuid::new_v4().to_string();
        sqlx::query(r#"INSERT INTO "SupplierPayment" (tenant_id,id,"supplierId",amount,"paidAt",
           "paymentMethod","accountId",reference,notes,"createdAt")
           VALUES ($1::uuid,$2,$3,$4::numeric,COALESCE(($5::timestamptz AT TIME ZONE 'UTC'),
           (now() AT TIME ZONE 'UTC')),$6,$7,$8,$9,(now() AT TIME ZONE 'UTC'))"#)
            .bind(t).bind(&payment_id).bind(&id).bind(amount.normalize().to_string())
            .bind(fstr(&d, "paidAt").flatten()).bind(fstr(&d, "paymentMethod").flatten())
            .bind(account_id.as_deref()).bind(fstr(&d, "reference").flatten())
            .bind(fstr(&d, "notes").flatten()).execute(&mut *conn).await.map_err(db_err)?;
        sqlx::query(r#"INSERT INTO "SupplierPaymentInvoice" (tenant_id,id,"paymentId","invoiceNo")
           VALUES ($1::uuid,$2,$3,$4)"#)
            .bind(t).bind(Uuid::new_v4().to_string()).bind(&payment_id)
            .bind(format!("{prefix}{seq:04}")).execute(&mut *conn).await.map_err(db_err)?;
        sqlx::query(r#"UPDATE "Supplier" SET "totalPaid"="totalPaid"+$3::numeric,
           balance=balance-$3::numeric WHERE tenant_id=$1::uuid AND id=$2"#)
            .bind(t).bind(&id).bind(amount.normalize().to_string())
            .execute(&mut *conn).await.map_err(db_err)?;
        let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(t).bind(&payment_id).fetch_one(&mut *conn).await.map_err(db_err)?;
        Ok::<_, ApiError>(r.0)
    })).await?;
    Ok(Json(out))
}

/// Node gateway/account resolution (payroll-money SQL/messages).
async fn resolve_account(
    conn: &mut PgConnection,
    t: Uuid,
    d: &Map<String, Value>,
) -> Result<Option<String>, ApiError> {
    let mut account_id: Option<String> = None;
    if let Some(method) = fstr(d, "paymentMethod").flatten().filter(|m| !m.is_empty()) {
        let gw: Option<Option<String>> = sqlx::query_scalar(
            r#"SELECT "accountId" FROM "PaymentGateway" WHERE tenant_id=$1::uuid AND code=$2 LIMIT 1"#)
            .bind(t).bind(&method).fetch_optional(&mut *conn).await.map_err(db_err)?;
        let Some(gw_account) = gw else {
            return Err(ApiError::bad(format!(
                "Unknown payment gateway \"{method}\". Configure it in Settings → Payment Gateways."
            )));
        };
        account_id = gw_account;
    }
    if let Some(explicit) = fstr(d, "accountId").flatten().filter(|a| !a.is_empty()) {
        let acct: Option<(String, String, bool, bool)> = sqlx::query_as(
            r#"SELECT name,type::text,"isGroup","isActive" FROM "Account"
               WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(&explicit)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        let Some((name, ty, is_group, is_active)) = acct else {
            return Err(ApiError::not_found(format!("Account {explicit} not found")));
        };
        if ty != "asset" || is_group || !is_active {
            return Err(ApiError::bad(format!(
                "Account \"{name}\" is not an active, non-group Asset account (Cash/Bank)"
            )));
        }
        account_id = Some(explicit);
    }
    Ok(account_id)
}

pub async fn list_supplier_payments(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (pg, per) = page_params(&q.page, &q.per_page, 20);
    let sql = format!(
        r#"SELECT {} AS j, count(*) OVER() AS total FROM "SupplierPayment" p
           WHERE p.tenant_id=$1::uuid AND p."supplierId"=$2
           ORDER BY p."createdAt" DESC, p.id DESC LIMIT $3 OFFSET $4"#,
        payment_json(&invoices_agg())
    );
    let out = with_tenant(&s.db, t, ro(), |conn| Box::pin(async move {
        let ex: Option<(String,)> = sqlx::query_as(
            r#"SELECT id FROM "Supplier" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#)
            .bind(t).bind(&id).fetch_optional(&mut *conn).await.map_err(db_err)?;
        if ex.is_none() {
            return Err(ApiError::not_found(format!("Supplier with ID {id} not found")));
        }
        let rows: Vec<(Value, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(t).bind(&id).bind(per).bind((pg - 1) * per)
            .fetch_all(&mut *conn).await.map_err(db_err)?;
        let total = rows.first().map(|r| r.1).unwrap_or(0);
        Ok::<_, ApiError>(json!({"data":rows.into_iter().map(|r| r.0).collect::<Vec<_>>(),"meta":meta(total, pg, per)}))
    })).await?;
    Ok(Json(out))
}

pub async fn get_supplier_payment(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(payment_id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let sql = format!(
        r#"SELECT {} || jsonb_build_object('supplier',
     jsonb_build_object('id',s.id,'name',s.name,'slug',s.slug)) AS j
   FROM "SupplierPayment" p JOIN "Supplier" s ON s.id=p."supplierId" AND s.tenant_id=$1::uuid
   WHERE p.tenant_id=$1::uuid AND p.id=$2"#,
        payment_json(&invoices_agg())
    );
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&payment_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_err)?;
            r.map(|x| x.0).ok_or_else(|| {
                ApiError::not_found(format!("Payment with ID {payment_id} not found"))
            })
        })
    })
    .await?;
    Ok(Json(out))
}
