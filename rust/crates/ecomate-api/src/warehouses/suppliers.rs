//! Suppliers (Node controller/service/drizzle repo). Shared helpers
//! for purchases.rs/purchases_grn.rs here; coordinator wires the
//! three mods + WarehousesState{db}. Money DECIMAL exact as Prisma
//! JSON string (normalised), TIMESTAMP(3) wall-UTC, tenant_id=$1::uuid.
//! Payment journal leg posts in-tx when an account resolves (wave 28).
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
/// totalPaid/balance + journal leg, one tx; row FOR UPDATE.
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
        let bal: Option<(String, String)> = sqlx::query_as(
            r#"SELECT balance::text,name FROM "Supplier" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1 FOR UPDATE"#)
            .bind(t).bind(&id).fetch_optional(&mut *conn).await.map_err(db_err)?;
        let Some((balance, supplier_name)) = bal else {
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
        let now = time::OffsetDateTime::now_utc() + time::Duration::hours(6); // Dhaka date
        let prefix = format!("PINV-{:02}{:02}{:02}-", now.year() % 100, now.month() as u8, now.day());
        let date_str = format!(
            "{:02}{:02}{:02}",
            now.year() % 100,
            now.month() as u8,
            now.day()
        );
        let seq = ecomate_db::mint::mint_order_counter(
            conn,
            t,
            &date_str,
            "PINV",
            &[ecomate_db::mint::MintTarget::new(
                "SupplierPaymentInvoice",
                "invoiceNo",
                prefix.clone(),
            )],
            None,
        )
        .await
        .map_err(db_err)?;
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
        if let Some(account_id) = &account_id {
            post_supplier_journal(
                conn, t, &payment_id, account_id, amount, &supplier_name,
                fstr(&d, "paymentMethod").flatten().as_deref(),
                fstr(&d, "paidAt").flatten().as_deref(),
            ).await?;
        }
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

// ---- Supplier payment journal (Node PaymentJournalService.
// tryPostSupplierPayment; accounting repo_wave24 pattern) ----

async fn journal_enabled(conn: &mut PgConnection, t: Uuid) -> Result<bool, ApiError> {
    let v: Option<String> = sqlx::query_scalar(
        r#"SELECT value FROM "SystemSetting"
           WHERE tenant_id=$1::uuid AND key='accounting_enabled' LIMIT 1"#,
    )
    .bind(t)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(v.as_deref() == Some("true"))
}

async fn ensure_payable_account(conn: &mut PgConnection, t: Uuid) -> Result<String, ApiError> {
    sqlx::query(
        r#"INSERT INTO "Account" (tenant_id,id,code,name,type,"isGroup","isSystem",
             "createdAt","updatedAt")
           VALUES ($1::uuid,gen_random_uuid(),'supplier-payable','Supplier Payable',
             'liability'::"AccountType",false,true,
             (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))
           ON CONFLICT (tenant_id,code) DO NOTHING"#,
    )
    .bind(t)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    sqlx::query_scalar(
        r#"SELECT id FROM "Account" WHERE tenant_id=$1::uuid AND code='supplier-payable' LIMIT 1"#,
    )
    .bind(t)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)
}

const MONTHS: [&str; 12] = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];

async fn find_period(
    conn: &mut PgConnection,
    t: Uuid,
    date: &str,
) -> Result<Option<(String, String, bool)>, ApiError> {
    sqlx::query_as::<_, (String, String, bool)>(
        r#"SELECT id,name,"isClosed" FROM "FinancialPeriod"
           WHERE tenant_id=$1::uuid AND "startDate"<=$2::timestamp
             AND "endDate">=$2::timestamp
           ORDER BY "startDate" DESC LIMIT 1"#,
    )
    .bind(t)
    .bind(date)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)
}

/// ensurePeriodTx: covering period, else lazy month create.
async fn ensure_period(
    conn: &mut PgConnection,
    t: Uuid,
    date: &str,
) -> Result<Option<(String, String, bool)>, ApiError> {
    if let Some(p) = find_period(conn, t, date).await? {
        return Ok(Some(p));
    }
    let (y, m) = (
        date.get(0..4)
            .and_then(|v| v.parse::<i32>().ok())
            .unwrap_or(1970),
        date.get(5..7)
            .and_then(|v| v.parse::<u32>().ok())
            .unwrap_or(1),
    );
    let start = format!("{y:04}-{m:02}-01");
    let (ny, nm) = if m == 12 { (y + 1, 1) } else { (y, m + 1) };
    // Last day of month m = day before next month's first.
    let end = {
        let first_next = time::Date::from_calendar_date(
            ny,
            time::Month::try_from(nm as u8).unwrap_or(time::Month::January),
            1,
        )
        .unwrap_or(time::Date::MIN);
        let last = first_next - time::Duration::days(1);
        format!(
            "{:04}-{:02}-{:02} 23:59:59.999",
            last.year(),
            last.month() as u8,
            last.day()
        )
    };
    let overlap: Option<String> = sqlx::query_scalar(
        r#"SELECT id FROM "FinancialPeriod" WHERE tenant_id=$1::uuid
             AND "startDate"<=$2::timestamp AND "endDate">=$3::timestamp LIMIT 1"#,
    )
    .bind(t)
    .bind(&end)
    .bind(&start)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if overlap.is_some() {
        return find_period(conn, t, date).await;
    }
    let inserted: Option<(String, String, bool)> = sqlx::query_as(
        r#"INSERT INTO "FinancialPeriod"
             (tenant_id,id,name,"startDate","endDate","isClosed","createdAt","updatedAt")
           VALUES ($1::uuid,gen_random_uuid(),$2,$3::timestamp,$4::timestamp,false,
             (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))
           ON CONFLICT (tenant_id,"startDate","endDate") DO NOTHING
           RETURNING id,name,"isClosed""#,
    )
    .bind(t)
    .bind(format!("{} {}", MONTHS[(m - 1) as usize], y))
    .bind(&start)
    .bind(&end)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    match inserted {
        Some(p) => Ok(Some(p)),
        None => find_period(conn, t, date).await,
    }
}

/// Dhaka calendar date (YYYY-MM-DD) for the journal entry.
fn entry_date(paid_at: Option<&str>) -> String {
    let parsed = paid_at.and_then(|s| {
        time::OffsetDateTime::parse(s, &time::format_description::well_known::Rfc3339).ok()
    });
    let dt = match parsed {
        Some(d) => d + time::Duration::hours(6),
        None => match paid_at.and_then(|s| s.get(0..10)).filter(|d| {
            d.len() == 10
                && d.as_bytes().get(4) == Some(&b'-')
                && d.as_bytes().get(7) == Some(&b'-')
        }) {
            Some(d) => return d.to_string(),
            None => time::OffsetDateTime::now_utc() + time::Duration::hours(6),
        },
    };
    format!("{:04}-{:02}-{:02}", dt.year(), dt.month() as u8, dt.day())
}

/// Dr supplier-payable / Cr asset, balanced, JE counter mint,
/// conditional journalEntryId stamp (exactly-once). Skips only
/// where Node tryPost skips: accounting disabled, |amount| <= 0.01.
#[allow(clippy::too_many_arguments)]
async fn post_supplier_journal(
    conn: &mut PgConnection,
    t: Uuid,
    payment_id: &str,
    asset_account_id: &str,
    amount: Decimal,
    supplier_name: &str,
    payment_method: Option<&str>,
    paid_at: Option<&str>,
) -> Result<(), ApiError> {
    if amount.abs() <= Decimal::new(1, 2) || !journal_enabled(conn, t).await? {
        return Ok(());
    }
    let date = entry_date(paid_at);
    let Some((period_id, period_name, is_closed)) = ensure_period(conn, t, &date).await? else {
        return Err(ApiError::bad(format!("no financial period covers {date}")));
    };
    if is_closed {
        return Err(ApiError::bad(format!(
            "financial period \"{period_name}\" is closed"
        )));
    }
    let payable_id = ensure_payable_account(conn, t).await?;
    let asset_id = asset_account_id.to_string();
    for account_id in [&payable_id, &asset_id] {
        let row: Option<(String, String, bool)> = sqlx::query_as(
            r#"SELECT name,code,"isGroup" FROM "Account"
               WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(account_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        let Some((name, code, is_group)) = row else {
            return Err(ApiError::not_found(format!(
                "Account with ID {account_id} not found"
            )));
        };
        if is_group {
            return Err(ApiError::bad(format!(
                "Account \"{name}\" ({code}) is a group account and cannot be posted to directly"
            )));
        }
    }
    let date_str = format!("{}{}{}", &date[2..4], &date[5..7], &date[8..10]);
    let counter_date = date_str.clone();
    let seq = ecomate_db::mint::mint_order_counter(
        conn,
        t,
        &date_str,
        "JE",
        &[ecomate_db::mint::MintTarget::new(
            "JournalEntry",
            "entryNo",
            format!("JE-{date_str}-"),
        )],
        None,
    )
    .await
    .map_err(db_err)?;
    let reference_no = format!("SUP-{payment_id}");
    let description = format!(
        "Supplier payment — {supplier_name}{}",
        payment_method
            .filter(|m| !m.is_empty())
            .map(|m| format!(" via {m}"))
            .unwrap_or_default()
    );
    let amount_text = amount.normalize().to_string();
    let entry_id: String = sqlx::query_scalar(
        r#"INSERT INTO "JournalEntry"
             (tenant_id,id,"entryNo","periodId","entryDate",description,
              "totalDebit","totalCredit","isOpening","referenceNo","createdBy",
              "createdAt","updatedAt")
           VALUES ($1::uuid,gen_random_uuid(),$2,$3,$4::timestamp,$5,
             $6::numeric,$6::numeric,false,$7,NULL,
             (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))
           RETURNING id"#,
    )
    .bind(t)
    .bind(format!("JE-{counter_date}-{seq:04}"))
    .bind(&period_id)
    .bind(&date)
    .bind(&description)
    .bind(&amount_text)
    .bind(&reference_no)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    for (account_id, debit, credit) in [
        (&payable_id, amount_text.as_str(), "0"),
        (&asset_id, "0", amount_text.as_str()),
    ] {
        sqlx::query(
            r#"INSERT INTO "JournalEntryLine"
                 (tenant_id,id,"entryId","accountId",debit,credit,description,
                  "createdAt","updatedAt")
               VALUES ($1::uuid,gen_random_uuid(),$2,$3,$4::numeric,$5::numeric,$6,
                 (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))"#,
        )
        .bind(t)
        .bind(&entry_id)
        .bind(account_id)
        .bind(debit)
        .bind(credit)
        .bind(format!("{reference_no} leg"))
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    let stamped: Option<String> = sqlx::query_scalar(
        r#"UPDATE "SupplierPayment" SET "journalEntryId"=$3
           WHERE tenant_id=$1::uuid AND id=$2 AND "journalEntryId" IS NULL
           RETURNING id"#,
    )
    .bind(t)
    .bind(payment_id)
    .bind(&entry_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if stamped.is_none() {
        return Err(ApiError::bad(format!(
            "journal anchor SupplierPayment {payment_id} was already stamped; rolling back duplicate entry"
        )));
    }
    Ok(())
}
