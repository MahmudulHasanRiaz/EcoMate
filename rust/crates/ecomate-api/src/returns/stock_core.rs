//! Shared money/stock core for the exchange/refunds/returns/rtn/pos
//! cascades. Ports Node `stock/stock.service.ts` operate/operatePhysical
//! (single-target forms), `stock/cancel-return-stock.service.ts`
//! restoreForReturnItems + damageWriteOff, `returns/return-guard.ts`
//! shape/restore core helpers, `orders/order-timeline.util.ts` +
//! `orders/recognition-dates.ts`, and the ReturnCounter mint.
//! Lives in `returns` (the stock-authority module) and is `pub(crate)`
//! so the sibling money modules share ONE implementation instead of
//! five drifting copies. Error type is the common `HttpError`; each
//! module wraps it in its own `ApiError`.
//!
//! Side legs with no DB state (product-cache invalidation, WS topic
//! publish) are not reproduced here — same named gap as the other
//! sweep modules; every DB leg below is real.

use std::collections::HashMap;

use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

pub(crate) type CoreResult<T> = Result<T, HttpError>;

pub(crate) fn bad(m: impl Into<String>) -> HttpError {
    HttpError::bad_request(m)
}
pub(crate) fn not_found(m: impl Into<String>) -> HttpError {
    HttpError::not_found(m)
}
pub(crate) fn conflict(m: impl Into<String>) -> HttpError {
    HttpError::conflict(m)
}
pub(crate) fn db_err(e: sqlx::Error) -> HttpError {
    if let sqlx::Error::Database(db) = &e {
        match db.code().as_deref() {
            Some("23505") => return bad("Unique constraint failed"),
            Some("23503") => return bad("Foreign key constraint failed"),
            _ => {}
        }
    }
    tracing::error!(error = %e, "money-core query failed");
    HttpError::internal()
}

pub(crate) fn now_iso() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".into())
}

/// JS `Number` formatting for messages (300 not 300.0).
pub(crate) fn js_num(n: f64) -> String {
    if n == n.trunc() && n.abs() < 1e15 {
        format!("{}", n as i64)
    } else {
        format!("{n}")
    }
}

// ---------------------------------------------------------------- items

#[derive(Debug, Clone)]
pub(crate) struct ReturnItem {
    pub product_id: String,
    pub variant_id: Option<String>,
    pub quantity: i64,
    pub damaged_quantity: i64,
    pub damage_log: Vec<Value>,
    pub warehouse_id: Option<String>,
}

impl ReturnItem {
    pub(crate) fn to_json(&self) -> Value {
        let mut o = json!({
            "productId": self.product_id,
            "variantId": self.variant_id,
            "quantity": self.quantity,
            "damagedQuantity": self.damaged_quantity,
        });
        if !self.damage_log.is_empty() {
            o["damageLog"] = json!(self.damage_log);
        }
        if let Some(w) = &self.warehouse_id {
            o["warehouseId"] = json!(w);
        }
        o
    }
    pub(crate) fn key(&self) -> (String, String) {
        (
            self.product_id.clone(),
            self.variant_id.clone().unwrap_or_default(),
        )
    }
}

/// Node validateReturnItemsShape (return-guard.ts) over raw JSON.
pub(crate) fn validate_items_shape(items: &Value) -> CoreResult<Vec<ReturnItem>> {
    let arr = items
        .as_array()
        .ok_or_else(|| bad("Return items must be an array"))?;
    let mut seen: Vec<(String, String)> = Vec::new();
    let mut out = Vec::new();
    for (i, it) in arr.iter().enumerate() {
        let product_id = it
            .get("productId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let variant_id = it
            .get("variantId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let quantity = it
            .get("quantity")
            .and_then(Value::as_f64)
            .unwrap_or(f64::NAN);
        if product_id.is_empty() {
            return Err(bad(format!("Return items[{i}].productId is required")));
        }
        if quantity.fract() != 0.0 || quantity <= 0.0 {
            return Err(bad(format!(
                "Return items[{i}].quantity must be a positive integer"
            )));
        }
        let quantity = quantity as i64;
        let raw_damaged = it
            .get("damagedQuantity")
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        if raw_damaged.fract() != 0.0 || raw_damaged < 0.0 || raw_damaged > quantity as f64 {
            return Err(bad(format!(
                "Return items[{i}].damagedQuantity must be an integer between 0 and quantity"
            )));
        }
        let damage_log: Vec<Value> = it
            .get("damageLog")
            .and_then(Value::as_array)
            .map(|log| {
                log.iter()
                    .filter(|e| e.is_object())
                    .filter_map(|e| {
                        let qty = e.get("qty").and_then(Value::as_f64).unwrap_or(0.0);
                        let qty = (qty.floor() as i64).max(0);
                        if qty <= 0 {
                            return None;
                        }
                        let mut entry = json!({
                            "qty": qty,
                            "at": e.get("at").cloned().unwrap_or(Value::Null),
                            "phase": if e.get("phase").and_then(Value::as_str) == Some("later") {
                                "later"
                            } else {
                                "receive"
                            },
                        });
                        if let Some(by) = e
                            .get("by")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                        {
                            entry["by"] = json!(by);
                        }
                        Some(entry)
                    })
                    .collect()
            })
            .unwrap_or_default();
        let key = (product_id.clone(), variant_id.clone().unwrap_or_default());
        if seen.contains(&key) {
            return Err(bad(format!("Duplicate return line: {product_id}")));
        }
        seen.push(key);
        let warehouse_id = it
            .get("warehouseId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        out.push(ReturnItem {
            product_id,
            variant_id,
            quantity,
            damaged_quantity: raw_damaged as i64,
            damage_log,
            warehouse_id,
        });
    }
    Ok(out)
}

/// Node hasCustomization (customization.types.ts).
pub(crate) fn has_customization(snapshot: &Value) -> bool {
    let Some(groups) = snapshot.get("groups").and_then(Value::as_array) else {
        return false;
    };
    groups.iter().any(|g| {
        g.get("options")
            .and_then(Value::as_array)
            .is_some_and(|o| !o.is_empty())
            || g.get("text")
                .and_then(Value::as_str)
                .is_some_and(|t| !t.trim().is_empty())
    })
}

// ------------------------------------------------------------- timeline

/// appendOrderTimeline: atomic jsonb append + recognition refresh when
/// an entry carries status='Delivered'.
pub(crate) async fn append_timeline(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
    entries: &[Value],
) -> CoreResult<()> {
    if entries.is_empty() {
        return Ok(());
    }
    let payload = Value::Array(entries.to_vec()).to_string();
    sqlx::query(
        r#"UPDATE "Order" AS o
           SET timeline = COALESCE(o.timeline, '[]'::jsonb) || $3::jsonb,
               "updatedAt" = (now() AT TIME ZONE 'UTC')
           WHERE o.tenant_id=$1::uuid AND o.id=$2"#,
    )
    .bind(t)
    .bind(order_id)
    .bind(&payload)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    let touches = entries
        .iter()
        .any(|e| e.get("status").and_then(Value::as_str) == Some("Delivered"));
    if touches {
        refresh_recognition(conn, t, order_id).await?;
    }
    Ok(())
}

fn entry_time_ms(e: &Value) -> Option<i128> {
    let ts = e.get("timestamp")?.as_str()?;
    let parsed =
        time::OffsetDateTime::parse(ts, &time::format_description::well_known::Rfc3339).ok()?;
    Some(parsed.unix_timestamp_nanos() / 1_000_000)
}

/// Pure deriveRecognition: (firstDeliveredAt ms, revenueDate ms, source).
/// `dispatch_max_ms` is MAX(Dispatch.deliveredAt) as epoch ms.
pub(crate) fn derive_recognition(
    timeline: &Value,
    dispatch_max_ms: Option<i128>,
) -> (Option<i128>, Option<i128>, Option<&'static str>) {
    let entries: &[Value] = timeline.as_array().map(Vec::as_slice).unwrap_or(&[]);
    let mut first: Option<i128> = None;
    let mut latest: Option<i128> = None;
    for e in entries {
        if e.get("status").and_then(Value::as_str) != Some("Delivered") {
            continue;
        }
        let Some(ms) = entry_time_ms(e) else { continue };
        if first.is_none_or(|f| ms < f) {
            first = Some(ms);
        }
        // latestTransition: ties break toward the later array entry.
        if latest.is_none_or(|l| ms >= l) {
            latest = Some(ms);
        }
    }
    match latest {
        Some(ms) => (first, Some(ms), Some("timeline")),
        None => match dispatch_max_ms {
            Some(ms) => (first, Some(ms), Some("dispatch")),
            None => (first, None, None),
        },
    }
}

pub(crate) async fn refresh_recognition(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
) -> CoreResult<()> {
    #[allow(clippy::type_complexity)]
    let row: Option<(Value, Option<String>, Option<String>, Option<String>)> = sqlx::query_as(
        r#"SELECT COALESCE(o.timeline,'[]'::jsonb),
                  to_char(o."firstDeliveredAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                  to_char(o."revenueDate",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                  o."revenueDateSource"
           FROM "Order" o WHERE o.tenant_id=$1::uuid AND o.id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(order_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some((timeline, stored_first, stored_revenue, stored_source)) = row else {
        return Ok(());
    };
    let agg: (Option<String>,) = sqlx::query_as(
        r#"SELECT to_char(MAX(d."deliveredAt"),'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
           FROM "Dispatch" d WHERE d.tenant_id=$1::uuid AND d."orderId"=$2"#,
    )
    .bind(t)
    .bind(order_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let parse_ms = |s: &Option<String>| -> Option<i128> {
        s.as_deref().and_then(|v| {
            time::OffsetDateTime::parse(v, &time::format_description::well_known::Rfc3339)
                .ok()
                .map(|p| p.unix_timestamp_nanos() / 1_000_000)
        })
    };
    let (first, revenue, source) = derive_recognition(&timeline, parse_ms(&agg.0));
    if first == parse_ms(&stored_first)
        && revenue == parse_ms(&stored_revenue)
        && source == stored_source.as_deref()
    {
        return Ok(());
    }
    let fmt = |ms: Option<i128>| -> Option<String> {
        ms.and_then(|v| {
            time::OffsetDateTime::from_unix_timestamp_nanos(v * 1_000_000)
                .ok()
                .and_then(|p| {
                    p.format(&time::format_description::well_known::Rfc3339)
                        .ok()
                })
        })
    };
    sqlx::query(
        r#"UPDATE "Order" AS o SET "firstDeliveredAt"=$3::timestamp,
             "revenueDate"=$4::timestamp, "revenueDateSource"=$5
           WHERE o.tenant_id=$1::uuid AND o.id=$2"#,
    )
    .bind(t)
    .bind(order_id)
    .bind(fmt(first).map(|s| s.replace('T', " ").replace('Z', "")))
    .bind(fmt(revenue).map(|s| s.replace('T', " ").replace('Z', "")))
    .bind(source)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

// -------------------------------------------------------- display mint

/// mintReturnDisplayIdInTx: RTN-YYMMDD-NNNN (Asia/Dhaka date).
pub(crate) async fn mint_return_display_id(conn: &mut PgConnection, t: Uuid) -> CoreResult<String> {
    let ds: String = sqlx::query_scalar("SELECT to_char(now() AT TIME ZONE 'Asia/Dhaka','YYMMDD')")
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
    let seq = ecomate_db::mint::mint_named_counter(
        conn,
        t,
        "ReturnCounter",
        &ds,
        &[ecomate_db::mint::MintTarget::new(
            "Return",
            "displayId",
            format!("RTN-{ds}-"),
        )],
    )
    .await
    .map_err(db_err)?;
    Ok(format!("RTN-{ds}-{seq:04}"))
}

// ------------------------------------------------------- managed stock

pub(crate) struct ManagedOp<'a> {
    pub product_id: &'a str,
    pub variant_id: Option<&'a str>,
    pub qty: i64,
    pub reference: &'a str,
    pub performed_by: Option<&'a str>,
    pub ledger_type: Option<&'a str>,
    pub reference_type: Option<&'a str>,
    pub reference_id: Option<&'a str>,
}

/// StockService.operate single-target: reserve/release/deduct/add/scrap.
/// Returns whether the managed leg actually moved (ledger rows are only
/// written for moved legs — Node movedOnly contract).
pub(crate) async fn operate_managed(
    conn: &mut PgConnection,
    t: Uuid,
    op: &str,
    p: &ManagedOp<'_>,
) -> CoreResult<bool> {
    // resolveTargets: variant resolves its product; missing variant 404.
    let product_id: String = match p.variant_id {
        Some(vid) => {
            let row: Option<(String,)> = sqlx::query_as(
                r#"SELECT "productId" FROM "ProductVariant"
                   WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(vid)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
            row.map(|r| r.0)
                .ok_or_else(|| not_found(format!("Variant {vid} not found")))?
        }
        None => p.product_id.to_string(),
    };
    let qty = p.qty.abs();
    let effective = if p.qty < 0 && op == "add" {
        "deduct"
    } else {
        op
    };
    // lockRows: product then variant, id order.
    sqlx::query(r#"SELECT id FROM "Product" WHERE tenant_id=$1::uuid AND id=$2 FOR UPDATE"#)
        .bind(t)
        .bind(&product_id)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    if let Some(vid) = p.variant_id {
        sqlx::query(
            r#"SELECT id FROM "ProductVariant" WHERE tenant_id=$1::uuid AND id=$2 FOR UPDATE"#,
        )
        .bind(t)
        .bind(vid)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    let product: Option<(String, bool, Option<String>, i64, i64)> = sqlx::query_as(
        r#"SELECT type,"manageStock","availabilityMode"::text,stock,"reservedStock"
           FROM "Product" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(&product_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let variant: Option<(i64, i64)> = match p.variant_id {
        Some(vid) => sqlx::query_as(
            r#"SELECT stock,"reservedStock" FROM "ProductVariant"
               WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(vid)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?,
        None => None,
    };

    // applyStockChange(field, dir, guardAgainstReserved)
    let apply = |field: &'static str, increment: bool, guard_reserved: bool| -> ApplyPlan {
        ApplyPlan {
            field,
            increment,
            guard_reserved,
        }
    };
    struct ApplyPlan {
        field: &'static str,
        increment: bool,
        guard_reserved: bool,
    }
    #[allow(clippy::too_many_arguments)]
    async fn apply_change(
        conn: &mut PgConnection,
        t: Uuid,
        product_id: &str,
        variant_id: Option<&str>,
        qty: i64,
        plan: &ApplyPlan,
        product: &Option<(String, bool, Option<String>, i64, i64)>,
        variant: &Option<(i64, i64)>,
    ) -> CoreResult<bool> {
        let avail = |on: i64, res: i64| -> i64 {
            if plan.field == "reservedStock" {
                if plan.increment { on - res } else { res }
            } else if !plan.increment && plan.guard_reserved {
                on - res
            } else {
                on
            }
        };
        // Atomic conditional guard mirroring the availability
        // checks below exactly: the UPDATE itself only applies
        // when the row still satisfies the check, so the DB is
        // the final decision even if a caller ever reaches here
        // without the row lock operate() takes. `reserve_guarded`
        // is false only where the existing check is skipped
        // (reserve increment with manageStock off on the variant /
        // product row itself); semantics are otherwise unchanged.
        let guard = |reserve_guarded: bool| -> Option<&'static str> {
            if plan.increment {
                if plan.field == "reservedStock" && reserve_guarded {
                    Some(r#"r.stock - r."reservedStock" >= $3"#)
                } else {
                    None
                }
            } else if plan.field == "reservedStock" {
                Some(r#"r."reservedStock" >= $3"#)
            } else if plan.guard_reserved {
                Some(r#"r.stock - r."reservedStock" >= $3"#)
            } else {
                Some("r.stock >= $3")
            }
        };
        let adjust = |table: &'static str, id: String, cond: Option<&'static str>| {
            let sign = if plan.increment { "+" } else { "-" };
            let cond_sql = cond.map(|c| format!(" AND {c}")).unwrap_or_default();
            let sql = format!(
                r#"UPDATE "{table}" AS r SET "{}"=r."{}" {sign} $3,
                   "updatedAt"=(now() AT TIME ZONE 'UTC')
                   WHERE r.tenant_id=$1::uuid AND r.id=$2{cond_sql}"#,
                plan.field, plan.field
            );
            (sql, id, cond.is_some())
        };
        if let Some(vid) = variant_id {
            let (von, vres) = variant.ok_or_else(|| bad(format!("Variant {vid} not found")))?;
            let Some((ptype, manage, mode, pon, pres)) = product else {
                return Ok(false);
            };
            if !matches!(mode.as_deref(), Some("MANAGED_STOCK") | None) {
                return Ok(false);
            }
            let a = avail(von, vres);
            if !plan.increment && a < qty {
                return Err(bad(format!(
                    "Insufficient stock variant {vid}. Available: {a}, needed: {qty}."
                )));
            }
            if plan.increment && plan.field == "reservedStock" && *manage && a < qty {
                return Err(bad(format!(
                    "Insufficient stock variant {vid}. Available: {a}, needed: {qty}."
                )));
            }
            let (sql, id, guarded) = adjust("ProductVariant", vid.to_string(), guard(*manage));
            let done = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(id)
                .bind(qty)
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
            if guarded && done.rows_affected() == 0 {
                return Err(bad(format!(
                    "Insufficient stock variant {vid}. Available: {a}, needed: {qty}."
                )));
            }
            if *manage && ptype == "simple" {
                let pa = avail(*pon, *pres);
                if !plan.increment && pa < qty {
                    return Err(bad(format!(
                        "Insufficient stock product {product_id}. Available: {pa}, needed: {qty}."
                    )));
                }
                if plan.increment && plan.field == "reservedStock" && pa < qty {
                    return Err(bad(format!(
                        "Insufficient stock product {product_id}. Available: {pa}, needed: {qty}."
                    )));
                }
                let (sql, id, guarded) = adjust("Product", product_id.to_string(), guard(true));
                let done = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(t)
                    .bind(id)
                    .bind(qty)
                    .execute(&mut *conn)
                    .await
                    .map_err(db_err)?;
                if guarded && done.rows_affected() == 0 {
                    return Err(bad(format!(
                        "Insufficient stock product {product_id}. Available: {pa}, needed: {qty}."
                    )));
                }
            }
            Ok(true)
        } else {
            let Some((_, manage, mode, pon, pres)) = product else {
                return Err(bad(format!("Product {product_id} not found")));
            };
            if !matches!(mode.as_deref(), Some("MANAGED_STOCK") | None) {
                return Ok(false);
            }
            if !plan.increment && !manage {
                return Ok(false);
            }
            let a = avail(*pon, *pres);
            if !plan.increment && a < qty {
                return Err(bad(format!(
                    "Insufficient stock product {product_id}. Available: {a}, needed: {qty}."
                )));
            }
            if plan.increment && plan.field == "reservedStock" && *manage && a < qty {
                return Err(bad(format!(
                    "Insufficient stock product {product_id}. Available: {a}, needed: {qty}."
                )));
            }
            let (sql, id, guarded) = adjust("Product", product_id.to_string(), guard(*manage));
            let done = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(id)
                .bind(qty)
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
            if guarded && done.rows_affected() == 0 {
                return Err(bad(format!(
                    "Insufficient stock product {product_id}. Available: {a}, needed: {qty}."
                )));
            }
            Ok(true)
        }
    }

    // Fresh counters after a move (variant row when present).
    async fn counters(
        conn: &mut PgConnection,
        t: Uuid,
        product_id: &str,
        variant_id: Option<&str>,
    ) -> CoreResult<(i64, i64)> {
        let row: Option<(i64, i64)> = match variant_id {
            Some(vid) => sqlx::query_as(
                r#"SELECT stock,"reservedStock" FROM "ProductVariant"
                   WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(vid)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?,
            None => sqlx::query_as(
                r#"SELECT stock,"reservedStock" FROM "Product"
                   WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(product_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?,
        };
        Ok(row.unwrap_or((0, 0)))
    }

    #[allow(clippy::too_many_arguments)]
    async fn log_inventory(
        conn: &mut PgConnection,
        t: Uuid,
        product_id: &str,
        variant_id: Option<&str>,
        qty: i64,
        typ: &str,
        reason: &str,
        performed_by: Option<&str>,
    ) -> CoreResult<()> {
        let signed = if typ == "scrap" || typ == "order_fulfilled" {
            -qty
        } else {
            qty
        };
        sqlx::query(
            r#"INSERT INTO "InventoryLog"
               (tenant_id,id,"productId","variantId",quantity,type,reason,"performedBy","createdAt")
               VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,(now() AT TIME ZONE 'UTC'))"#,
        )
        .bind(t)
        .bind(Uuid::new_v4().to_string())
        .bind(product_id)
        .bind(variant_id)
        .bind(signed)
        .bind(typ)
        .bind(reason)
        .bind(performed_by)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        Ok(())
    }

    // logManagedStockLedger (add/deduct/scrap legs).
    #[allow(clippy::too_many_arguments)]
    async fn log_ledger(
        conn: &mut PgConnection,
        t: Uuid,
        product_id: &str,
        variant_id: Option<&str>,
        qty: i64,
        direction: &str,
        typ: &str,
        reference_type: &str,
        reference_id: Option<&str>,
        performed_by: Option<&str>,
        note: &str,
    ) -> CoreResult<()> {
        let (cur_stock, cur_res) = counters(conn, t, product_id, variant_id).await?;
        let stock_before = if direction == "IN" {
            cur_stock - qty
        } else {
            cur_stock + qty
        };
        let (reserved_before, reserved_after) = if typ == "ORDER_DEDUCTION" {
            (cur_res + qty, cur_res)
        } else {
            (cur_res, cur_res)
        };
        sqlx::query(
            r#"INSERT INTO "ManagedStockLedger"
               (tenant_id,id,"productId","variantId","comboId",quantity,direction,type,
                "stockBefore","stockAfter","reservedBefore","reservedAfter",
                "referenceType","referenceId",reason,"performedById")
               VALUES ($1::uuid,$2,$3,$4,NULL,$5,$6::"MovementDirection",
                       $7::"ManagedStockMovementType",$8,$9,$10,$11,
                       $12::"ReferenceEntity",$13,$14,$15)"#,
        )
        .bind(t)
        .bind(Uuid::new_v4().to_string())
        .bind(product_id)
        .bind(variant_id)
        .bind(qty)
        .bind(direction)
        .bind(typ)
        .bind(stock_before)
        .bind(cur_stock)
        .bind(reserved_before)
        .bind(reserved_after)
        .bind(reference_type)
        .bind(reference_id)
        .bind(note)
        .bind(performed_by)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        Ok(())
    }

    let performed = p.performed_by;
    match effective {
        "reserve" | "release" => {
            let increment = effective == "reserve";
            let moved = apply_change(
                conn,
                t,
                &product_id,
                p.variant_id,
                qty,
                &apply("reservedStock", increment, false),
                &product,
                &variant,
            )
            .await?;
            if !moved {
                return Ok(false);
            }
            let (log_type, reason) = if increment {
                ("reserve", format!("Reserved for {}", p.reference))
            } else {
                ("release", format!("Released for {}", p.reference))
            };
            log_inventory(
                conn,
                t,
                &product_id,
                p.variant_id,
                qty,
                log_type,
                &reason,
                performed,
            )
            .await?;
            // Ledger only when the product row exists (Node `if (p)`).
            if product.is_some() {
                let (cur_stock, cur_res) = counters(conn, t, &product_id, p.variant_id).await?;
                let order_id = order_id_from_reference(conn, t, p.reference).await?;
                // Node: reserve direction OUT, release direction IN.
                let (typ, res_before) = if increment {
                    (p.ledger_type.unwrap_or("RESERVE"), cur_res - qty)
                } else {
                    (p.ledger_type.unwrap_or("RELEASE"), cur_res + qty)
                };
                sqlx::query(
                    r#"INSERT INTO "ManagedStockLedger"
                       (tenant_id,id,"productId","variantId","comboId",quantity,direction,type,
                        "stockBefore","stockAfter","reservedBefore","reservedAfter",
                        "referenceType","referenceId","performedById",note)
                       VALUES ($1::uuid,$2,$3,$4,NULL,$5,$6::"MovementDirection",
                               $7::"ManagedStockMovementType",$8,$8,$9,$10,
                               'ORDER'::"ReferenceEntity",$11,$12,$13)"#,
                )
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(&product_id)
                .bind(p.variant_id)
                .bind(qty)
                .bind(if increment { "OUT" } else { "IN" })
                .bind(typ)
                .bind(cur_stock)
                .bind(res_before)
                .bind(cur_res)
                .bind(order_id)
                .bind(performed.unwrap_or("system"))
                .bind(&reason)
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
            }
            Ok(true)
        }
        "deduct" => {
            let qty_moved = apply_change(
                conn,
                t,
                &product_id,
                p.variant_id,
                qty,
                &apply("stock", false, false),
                &product,
                &variant,
            )
            .await?;
            // Reserved counter snapshot is stale after the first move in
            // Node too (productMap read once) — the decrement guard reads
            // the same pre-move reserved value. Re-read for correctness
            // of the guard only when the first leg moved a variant whose
            // parent also moved; Node would double-count there. Keep the
            // Node snapshot semantics: pass original rows.
            let res_moved = apply_change(
                conn,
                t,
                &product_id,
                p.variant_id,
                qty,
                &apply("reservedStock", false, false),
                &product,
                &variant,
            )
            .await?;
            let moved = qty_moved || res_moved;
            if !moved {
                return Ok(false);
            }
            // Costing-lot FIFO deduct (allowShortfall): warehouse =
            // product home, else first physical row; skip when none.
            deduct_costing_lots(conn, t, &product_id, p.variant_id, qty, p.reference).await?;
            log_inventory(
                conn,
                t,
                &product_id,
                p.variant_id,
                qty,
                "order_fulfilled",
                &format!("Deducted for {}", p.reference),
                performed,
            )
            .await?;
            log_ledger(
                conn,
                t,
                &product_id,
                p.variant_id,
                qty,
                "OUT",
                "ORDER_DEDUCTION",
                "ORDER",
                Some(p.reference),
                performed,
                &format!("Deducted for {}", p.reference),
            )
            .await?;
            Ok(true)
        }
        "add" => {
            let moved = apply_change(
                conn,
                t,
                &product_id,
                p.variant_id,
                qty,
                &apply("stock", true, false),
                &product,
                &variant,
            )
            .await?;
            if !moved {
                return Ok(false);
            }
            let log_type = if p.reference.starts_with("GRN-") || p.reference.starts_with("PO-") {
                "purchase_receive"
            } else {
                "manual_adjustment"
            };
            log_inventory(
                conn,
                t,
                &product_id,
                p.variant_id,
                qty,
                log_type,
                &format!("Added via {}", p.reference),
                performed,
            )
            .await?;
            log_ledger(
                conn,
                t,
                &product_id,
                p.variant_id,
                qty,
                "IN",
                p.ledger_type.unwrap_or("MANUAL_ADD"),
                p.reference_type.unwrap_or("MANUAL"),
                p.reference_id.or(Some(p.reference)),
                performed,
                &format!("Added via {}", p.reference),
            )
            .await?;
            Ok(true)
        }
        "scrap" => {
            let moved = apply_change(
                conn,
                t,
                &product_id,
                p.variant_id,
                qty,
                &apply("stock", false, true),
                &product,
                &variant,
            )
            .await?;
            if !moved {
                return Ok(false);
            }
            log_inventory(
                conn,
                t,
                &product_id,
                p.variant_id,
                qty,
                "scrap",
                &format!("Scrapped: {}", p.reference),
                performed,
            )
            .await?;
            // Node scrap ledger hardcodes referenceType MANUAL.
            log_ledger(
                conn,
                t,
                &product_id,
                p.variant_id,
                qty,
                "OUT",
                p.ledger_type.unwrap_or("MANUAL_REMOVE"),
                "MANUAL",
                Some(p.reference),
                performed,
                &format!("Scrapped: {}", p.reference),
            )
            .await?;
            Ok(true)
        }
        _ => Err(bad(format!("Unknown stock operation {op}"))),
    }
}

async fn order_id_from_reference(
    conn: &mut PgConnection,
    t: Uuid,
    reference: &str,
) -> CoreResult<Option<String>> {
    let bytes = reference.as_bytes();
    let mut display: Option<String> = None;
    if bytes.len() >= 15 {
        for i in 0..=bytes.len() - 15 {
            let s = &reference[i..i + 15];
            if s.starts_with("ORD-")
                && s[4..10].chars().all(|c| c.is_ascii_digit())
                && &s[10..11] == "-"
                && s[11..15].chars().all(|c| c.is_ascii_digit())
            {
                display = Some(s.to_string());
                break;
            }
        }
    }
    let Some(display) = display else {
        return Ok(None);
    };
    let row: Option<(String,)> = sqlx::query_as(
        r#"SELECT id FROM "Order" WHERE tenant_id=$1::uuid AND "displayId"=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(display)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}

/// CostingLotService.consumeFIFO allowShortfall, single target.
/// Reference id carries a unique suffix per operate call (Node).
async fn deduct_costing_lots(
    conn: &mut PgConnection,
    t: Uuid,
    product_id: &str,
    variant_id: Option<&str>,
    qty: i64,
    reference: &str,
) -> CoreResult<()> {
    let warehouse: Option<(Option<String>,)> = sqlx::query_as(
        r#"SELECT "warehouseId" FROM "Product" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(product_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let mut warehouse_id = warehouse.and_then(|r| r.0);
    if warehouse_id.is_none() {
        let row: Option<(String,)> = sqlx::query_as(
            r#"SELECT "warehouseId" FROM "PhysicalInventory"
               WHERE tenant_id=$1::uuid AND "productId"=$2
                 AND "variantId" IS NOT DISTINCT FROM $3
               ORDER BY id ASC LIMIT 1"#,
        )
        .bind(t)
        .bind(product_id)
        .bind(variant_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        warehouse_id = row.map(|r| r.0);
    }
    let Some(warehouse_id) = warehouse_id else {
        tracing::error!(
            product_id,
            reference,
            "Cannot cost deduction: no warehouse resolvable; skipping costing"
        );
        return Ok(());
    };
    let suffix = Uuid::new_v4().simple().to_string();
    let reference_id = format!("{reference}#{}", &suffix[..12]);
    consume_fifo(
        conn,
        t,
        product_id,
        variant_id,
        &warehouse_id,
        qty,
        "FULFILLMENT",
        "STOCK_DEDUCT",
        &reference_id,
    )
    .await?;
    Ok(())
}

/// FIFO claim: oldest lots first, guarded decrement, consumption rows.
/// Shortfall is tolerated (allowShortfall) — returns units consumed.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn consume_fifo(
    conn: &mut PgConnection,
    t: Uuid,
    product_id: &str,
    variant_id: Option<&str>,
    warehouse_id: &str,
    quantity: i64,
    typ: &str,
    reference_type: &str,
    reference_id: &str,
) -> CoreResult<i64> {
    if quantity <= 0 {
        return Ok(0);
    }
    let lots: Vec<(String, i64, String)> = sqlx::query_as(
        r#"SELECT id,"remainingQty","unitCost"::text FROM "CostingLot"
           WHERE tenant_id=$1::uuid AND "productId"=$2
             AND "variantId" IS NOT DISTINCT FROM $3
             AND "warehouseId"=$4 AND "remainingQty">0
           ORDER BY "receivedAt","createdAt",id LIMIT 128 FOR UPDATE"#,
    )
    .bind(t)
    .bind(product_id)
    .bind(variant_id)
    .bind(warehouse_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let mut remaining = quantity;
    let mut consumed = 0i64;
    for (lot_id, remaining_qty, unit_cost) in lots {
        if remaining <= 0 {
            break;
        }
        let take = remaining.min(remaining_qty);
        if take <= 0 {
            continue;
        }
        let updated = sqlx::query(
            r#"UPDATE "CostingLot" AS l SET "remainingQty"=l."remainingQty"-$3
               WHERE l.tenant_id=$1::uuid AND l.id=$2 AND l."remainingQty">=$3"#,
        )
        .bind(t)
        .bind(&lot_id)
        .bind(take)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        if updated.rows_affected() == 0 {
            continue;
        }
        sqlx::query(
            r#"INSERT INTO "CostingLotConsumption"
               (tenant_id,id,"costingLotId",type,quantity,"unitCost",
                "referenceType","referenceId","createdAt")
               VALUES ($1::uuid,$2,$3,$4::"CostingLotConsumptionType",$5,
                       $6::numeric,$7,$8,(now() AT TIME ZONE 'UTC'))"#,
        )
        .bind(t)
        .bind(Uuid::new_v4().to_string())
        .bind(&lot_id)
        .bind(typ)
        .bind(take)
        .bind(&unit_cost)
        .bind(reference_type)
        .bind(reference_id)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        remaining -= take;
        consumed += take;
    }
    if remaining > 0 {
        tracing::error!(
            product_id,
            reference_id,
            shortfall = remaining,
            "costing FIFO shortfall (allowShortfall)"
        );
    }
    Ok(consumed)
}

// ------------------------------------------------------ physical stock

pub(crate) struct PhysicalOp<'a> {
    pub product_id: &'a str,
    pub variant_id: Option<&'a str>,
    pub warehouse_id: &'a str,
    /// Signed: negative add = deduct (Node contract).
    pub qty: i64,
    pub reference: &'a str,
    pub performed_by: Option<&'a str>,
    pub ledger_type: Option<&'a str>,
    pub consumes_reservation: Option<bool>,
}

/// StockService.operatePhysical single-target: reserve/release/deduct/add.
pub(crate) async fn operate_physical(
    conn: &mut PgConnection,
    t: Uuid,
    op: &str,
    p: &PhysicalOp<'_>,
) -> CoreResult<()> {
    // resolveTargets variant -> product.
    let product_id: String = match p.variant_id {
        Some(vid) => {
            let row: Option<(String,)> = sqlx::query_as(
                r#"SELECT "productId" FROM "ProductVariant"
                   WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(vid)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
            row.map(|r| r.0)
                .ok_or_else(|| not_found(format!("Variant {vid} not found")))?
        }
        None => p.product_id.to_string(),
    };
    let is_negative = p.qty < 0;
    let qty = p.qty.abs();
    let effective = if is_negative && op == "add" {
        "deduct"
    } else {
        op
    };
    let mode: Option<(Option<String>,)> = sqlx::query_as(
        r#"SELECT "availabilityMode"::text FROM "Product"
           WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(&product_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if let Some((Some(mode),)) = &mode {
        if mode == "ALWAYS_IN_STOCK" {
            return Err(bad(
                "Product is always in stock — no physical adjustments allowed",
            ));
        }
        if mode == "ALWAYS_OUT_OF_STOCK" {
            return Err(bad(
                "Product is always out of stock — no physical adjustments allowed",
            ));
        }
    }

    struct Snap {
        before_qty: i64,
        before_res: i64,
        after_qty: i64,
        after_res: i64,
    }
    // applyPhysicalChange(field, increment)
    #[allow(clippy::too_many_arguments)]
    async fn apply_physical(
        conn: &mut PgConnection,
        t: Uuid,
        product_id: &str,
        variant_id: Option<&str>,
        warehouse_id: &str,
        qty: i64,
        field: &'static str,
        increment: bool,
    ) -> CoreResult<Snap> {
        let no_record = || {
            bad(format!(
                "No physical inventory record for product {product_id}{} in warehouse {warehouse_id}",
                variant_id
                    .map(|v| format!(" variant {v}"))
                    .unwrap_or_default()
            ))
        };
        // Node row pick: decrement w/o bin prefers quantity>0 row, else
        // bin-null row; other ops bin-null row. (binLocationId unused by
        // the money cascades.)
        let base = r#"SELECT id,quantity::bigint,"reservedQuantity"::bigint FROM "PhysicalInventory"
                      WHERE tenant_id=$1::uuid AND "productId"=$2
                        AND "variantId" IS NOT DISTINCT FROM $3
                        AND "warehouseId"=$4"#;
        let existing: Option<(String, i64, i64)> = if !increment {
            let first: Option<(String, i64, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(
                format!(r#"{base} AND quantity>0 ORDER BY id ASC LIMIT 1"#).as_str(),
            ))
            .bind(t)
            .bind(product_id)
            .bind(variant_id)
            .bind(warehouse_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
            match first {
                Some(r) => Some(r),
                None => sqlx::query_as(sqlx::AssertSqlSafe(
                    format!(r#"{base} AND "binLocationId" IS NULL ORDER BY id ASC LIMIT 1"#)
                        .as_str(),
                ))
                .bind(t)
                .bind(product_id)
                .bind(variant_id)
                .bind(warehouse_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_err)?,
            }
        } else {
            sqlx::query_as(sqlx::AssertSqlSafe(
                format!(r#"{base} AND "binLocationId" IS NULL ORDER BY id ASC LIMIT 1"#).as_str(),
            ))
            .bind(t)
            .bind(product_id)
            .bind(variant_id)
            .bind(warehouse_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?
        };
        match existing {
            None => {
                if !increment || field == "reservedQuantity" {
                    return Err(no_record());
                }
                sqlx::query(
                    r#"INSERT INTO "PhysicalInventory"
                       (tenant_id,id,"productId","variantId","warehouseId",
                        "binLocationId",quantity,"reservedQuantity",
                        "createdAt","updatedAt")
                       VALUES ($1::uuid,$2,$3,$4,$5,NULL,$6,0,
                               (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))"#,
                )
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(product_id)
                .bind(variant_id)
                .bind(warehouse_id)
                .bind(qty)
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
                Ok(Snap {
                    before_qty: 0,
                    before_res: 0,
                    after_qty: qty,
                    after_res: 0,
                })
            }
            Some((id, before_qty, before_res)) => {
                if increment && field == "reservedQuantity" {
                    let available = before_qty - before_res;
                    if available < qty {
                        return Err(bad(format!(
                            "Insufficient available physical stock to reserve for product {product_id}{} in warehouse {warehouse_id}. Available: {available}, needed: {qty}.",
                            variant_id
                                .map(|v| format!(" variant {v}"))
                                .unwrap_or_default()
                        )));
                    }
                    let claimed = sqlx::query(
                        r#"UPDATE "PhysicalInventory" AS pi
                           SET "reservedQuantity"=pi."reservedQuantity"+$3,
                               "updatedAt"=(now() AT TIME ZONE 'UTC')
                           WHERE pi.tenant_id=$1::uuid AND pi.id=$2
                             AND pi."reservedQuantity"=$4"#,
                    )
                    .bind(t)
                    .bind(&id)
                    .bind(qty)
                    .bind(before_res)
                    .execute(&mut *conn)
                    .await
                    .map_err(db_err)?;
                    if claimed.rows_affected() == 0 {
                        return Err(conflict(format!(
                            "Physical reservation for product {product_id}{} in warehouse {warehouse_id} raced another stock movement — retry.",
                            variant_id
                                .map(|v| format!(" variant {v}"))
                                .unwrap_or_default()
                        )));
                    }
                } else if !increment {
                    let sql = format!(
                        r#"UPDATE "PhysicalInventory" AS pi
                           SET "{field}"=pi."{field}"-$3,
                               "updatedAt"=(now() AT TIME ZONE 'UTC')
                           WHERE pi.tenant_id=$1::uuid AND pi.id=$2
                             AND pi."{field}">=$3"#
                    );
                    let claimed = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                        .bind(t)
                        .bind(&id)
                        .bind(qty)
                        .execute(&mut *conn)
                        .await
                        .map_err(db_err)?;
                    if claimed.rows_affected() == 0 {
                        let before_field = if field == "quantity" {
                            before_qty
                        } else {
                            before_res
                        };
                        return Err(conflict(format!(
                            "Insufficient physical stock for product {product_id}{} in warehouse {warehouse_id}. Tried to remove {qty}, only {before_field} available. Another stock movement consumed it first — retry.",
                            variant_id
                                .map(|v| format!(" variant {v}"))
                                .unwrap_or_default()
                        )));
                    }
                } else {
                    let sql = format!(
                        r#"UPDATE "PhysicalInventory" AS pi
                           SET "{field}"=pi."{field}"+$3,
                               "updatedAt"=(now() AT TIME ZONE 'UTC')
                           WHERE pi.tenant_id=$1::uuid AND pi.id=$2"#
                    );
                    sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                        .bind(t)
                        .bind(&id)
                        .bind(qty)
                        .execute(&mut *conn)
                        .await
                        .map_err(db_err)?;
                }
                Ok(Snap {
                    before_qty,
                    before_res,
                    after_qty: if field == "quantity" {
                        before_qty + if increment { qty } else { -qty }
                    } else {
                        before_qty
                    },
                    after_res: if field == "reservedQuantity" {
                        before_res + if increment { qty } else { -qty }
                    } else {
                        before_res
                    },
                })
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn log_physical(
        conn: &mut PgConnection,
        t: Uuid,
        product_id: &str,
        variant_id: Option<&str>,
        warehouse_id: &str,
        qty: i64,
        direction: &str,
        typ: &str,
        reference: &str,
        performed_by: Option<&str>,
        snap: &Snap,
    ) -> CoreResult<()> {
        sqlx::query(
            r#"INSERT INTO "PhysicalInventoryLedger"
               (tenant_id,id,"productId","variantId","warehouseId",quantity,
                direction,"stockBefore","stockAfter","reservedBefore",
                "reservedAfter",type,reason,"performedBy","createdAt")
               VALUES ($1::uuid,$2,$3,$4,$5,$6,$7::"MovementDirection",$8,$9,
                       $10,$11,$12,$13,$14,
                       (now() AT TIME ZONE 'UTC'))"#,
        )
        .bind(t)
        .bind(Uuid::new_v4().to_string())
        .bind(product_id)
        .bind(variant_id)
        .bind(warehouse_id)
        .bind(qty)
        .bind(direction)
        .bind(snap.before_qty)
        .bind(snap.after_qty)
        .bind(snap.before_res)
        .bind(snap.after_res)
        .bind(typ)
        .bind(reference)
        .bind(performed_by)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        Ok(())
    }

    match effective {
        "reserve" => {
            let snap = apply_physical(
                conn,
                t,
                &product_id,
                p.variant_id,
                p.warehouse_id,
                qty,
                "reservedQuantity",
                true,
            )
            .await?;
            log_physical(
                conn,
                t,
                &product_id,
                p.variant_id,
                p.warehouse_id,
                qty,
                "OUT",
                p.ledger_type.unwrap_or("RESERVE"),
                p.reference,
                p.performed_by,
                &snap,
            )
            .await
        }
        "release" => {
            let snap = apply_physical(
                conn,
                t,
                &product_id,
                p.variant_id,
                p.warehouse_id,
                qty,
                "reservedQuantity",
                false,
            )
            .await?;
            log_physical(
                conn,
                t,
                &product_id,
                p.variant_id,
                p.warehouse_id,
                qty,
                "IN",
                p.ledger_type.unwrap_or("RELEASE"),
                p.reference,
                p.performed_by,
                &snap,
            )
            .await
        }
        "deduct" => {
            let consumes = p
                .consumes_reservation
                .unwrap_or(!is_negative && op == "deduct");
            let mut snap = apply_physical(
                conn,
                t,
                &product_id,
                p.variant_id,
                p.warehouse_id,
                qty,
                "quantity",
                false,
            )
            .await?;
            if consumes {
                let res_snap = apply_physical(
                    conn,
                    t,
                    &product_id,
                    p.variant_id,
                    p.warehouse_id,
                    qty,
                    "reservedQuantity",
                    false,
                )
                .await?;
                // Fold: before from first write, after from last.
                snap.after_qty = res_snap.after_qty;
                snap.after_res = res_snap.after_res;
            }
            log_physical(
                conn,
                t,
                &product_id,
                p.variant_id,
                p.warehouse_id,
                qty,
                "OUT",
                p.ledger_type.unwrap_or(if is_negative {
                    "PHYSICAL_ADJUSTMENT"
                } else {
                    "DEDUCTION"
                }),
                p.reference,
                p.performed_by,
                &snap,
            )
            .await
        }
        "add" => {
            let snap = apply_physical(
                conn,
                t,
                &product_id,
                p.variant_id,
                p.warehouse_id,
                qty,
                "quantity",
                true,
            )
            .await?;
            log_physical(
                conn,
                t,
                &product_id,
                p.variant_id,
                p.warehouse_id,
                qty,
                "IN",
                p.ledger_type.unwrap_or("ADD"),
                p.reference,
                p.performed_by,
                &snap,
            )
            .await
        }
        _ => Err(bad(format!("Unknown physical operation {op}"))),
    }
}

// --------------------------------------------------------- stock router

/// StockRouterService.resolve physical leg for op 'add':
/// pi != skip only when IM on and mode MANAGED_STOCK / INVENTORY_CONTROLLED.
pub(crate) fn router_pi_add(mode: Option<&str>, im_enabled: bool) -> bool {
    match mode {
        None | Some("ALWAYS_IN_STOCK") | Some("ALWAYS_OUT_OF_STOCK") => false,
        Some(_) if !im_enabled => false,
        Some("INVENTORY_CONTROLLED") | Some("MANAGED_STOCK") => true,
        Some(_) => false,
    }
}

pub(crate) async fn inventory_management_enabled(
    conn: &mut PgConnection,
    t: Uuid,
) -> CoreResult<bool> {
    let row: Option<(String,)> = sqlx::query_as(
        r#"SELECT value FROM "SystemSetting"
           WHERE tenant_id=$1::uuid AND key='inventory_enabled' LIMIT 1"#,
    )
    .bind(t)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.is_some_and(|r| r.0 == "true"))
}

// ------------------------------------------- cancel/return stock restore

struct Claim {
    kind_snap: bool,
    line_id: String,
    snap_id: Option<String>,
    order_id: String,
    product_id: String,
    variant_id: Option<String>,
    mode: Option<String>,
    manage_stock: bool,
    managed_deducted: bool,
    managed_reserved: bool,
    total_quantity: i64,
    remaining: i64,
    settled_good: i64,
    settled_total: i64,
    applied_managed: i64,
    applied_physical: i64,
}

pub(crate) async fn release_held_reservation(
    conn: &mut PgConnection,
    t: Uuid,
    product_id: &str,
    variant_id: Option<&str>,
    qty: i64,
    reference: &str,
    performed_by: Option<&str>,
) {
    // Node swallows failure (counter may already be 0). NOTE: a failed
    // statement inside a PG transaction poisons it; operate_managed
    // only errors on insufficient reserved / missing rows, which Node
    // catches per-call inside its tx — Prisma savepoints make that
    // safe there. Here we pre-check the reserved counter instead of
    // erroring, preserving the swallow without poisoning the tx.
    let counters: Option<(i64,)> = match variant_id {
        Some(vid) => sqlx::query_as(
            r#"SELECT "reservedStock" FROM "ProductVariant"
               WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(vid)
        .fetch_optional(&mut *conn)
        .await
        .ok()
        .flatten(),
        None => sqlx::query_as(
            r#"SELECT "reservedStock" FROM "Product"
               WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(product_id)
        .fetch_optional(&mut *conn)
        .await
        .ok()
        .flatten(),
    };
    if counters.is_none_or(|c| c.0 < qty) {
        return;
    }
    let _ = operate_managed(
        conn,
        t,
        "release",
        &ManagedOp {
            product_id,
            variant_id,
            qty,
            reference,
            performed_by: Some(performed_by.unwrap_or("system")),
            ledger_type: Some("RELEASE"),
            reference_type: Some("ORDER"),
            reference_id: None,
        },
    )
    .await;
}

async fn clear_claim_flags(conn: &mut PgConnection, t: Uuid, claim: &Claim) -> CoreResult<()> {
    if claim.kind_snap {
        sqlx::query(
            r#"UPDATE "OrderItemComboComponent" AS c
               SET "managedStockDeducted"=false,"managedStockReserved"=false
               WHERE c.tenant_id=$1::uuid AND c.id=$2"#,
        )
        .bind(t)
        .bind(claim.snap_id.as_deref().unwrap_or_default())
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    } else {
        sqlx::query(
            r#"UPDATE "OrderItem" AS i
               SET "managedStockDeducted"=false,"managedStockReserved"=false
               WHERE i.tenant_id=$1::uuid AND i.id=$2"#,
        )
        .bind(t)
        .bind(&claim.line_id)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    Ok(())
}

/// Reservation + allocations for a claim in a cycle.
/// Returns (reservation_id, status, product_id, variant_id, warehouse_id,
/// allocations[(physical_inventory_id, quantity)]).
#[allow(clippy::type_complexity)]
async fn claim_reservation(
    conn: &mut PgConnection,
    t: Uuid,
    claim: &Claim,
    cycle_id: &str,
) -> CoreResult<
    Option<(
        String,
        String,
        String,
        Option<String>,
        String,
        Vec<(String, i64)>,
    )>,
> {
    let (table, alloc_table, key_col, key_val) = if claim.kind_snap {
        (
            "ComboComponentPhysicalReservation",
            "ComboComponentPhysicalReservationAllocation",
            "componentId",
            claim.snap_id.clone().unwrap_or_default(),
        )
    } else {
        (
            "PhysicalReservation",
            "PhysicalReservationAllocation",
            "orderItemId",
            claim.line_id.clone(),
        )
    };
    let sql = format!(
        r#"SELECT id,status,"productId","variantId","warehouseId"
           FROM "{table}" WHERE tenant_id=$1::uuid AND "{key_col}"=$2
             AND "cycleId"=$3 LIMIT 1"#
    );
    let row: Option<(String, String, String, Option<String>, String)> =
        sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(t)
            .bind(&key_val)
            .bind(cycle_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    let Some((id, status, product_id, variant_id, warehouse_id)) = row else {
        return Ok(None);
    };
    let alloc_sql = format!(
        r#"SELECT "physicalInventoryId",quantity::bigint FROM "{alloc_table}"
           WHERE tenant_id=$1::uuid AND "reservationId"=$2 ORDER BY id ASC"#
    );
    let allocs: Vec<(String, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(alloc_sql.as_str()))
        .bind(t)
        .bind(&id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(Some((
        id,
        status,
        product_id,
        variant_id,
        warehouse_id,
        allocs,
    )))
}

async fn active_cycle_id(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
) -> CoreResult<Option<String>> {
    let row: Option<(String,)> = sqlx::query_as(
        r#"SELECT id FROM "OrderStockCycle"
           WHERE tenant_id=$1::uuid AND "orderId"=$2 AND status='ACTIVE'
           LIMIT 1"#,
    )
    .bind(t)
    .bind(order_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}

/// settleDamagedShareOfClaim: free the damaged share's hold counters.
async fn settle_damaged_share(
    conn: &mut PgConnection,
    t: Uuid,
    claim: &Claim,
    damaged_qty: i64,
    reference: &str,
    performed_by: Option<&str>,
) -> CoreResult<()> {
    if claim.mode.as_deref() == Some("MANAGED_STOCK") && claim.manage_stock {
        if claim.managed_deducted {
            release_held_reservation(
                conn,
                t,
                &claim.product_id,
                claim.variant_id.as_deref(),
                damaged_qty,
                reference,
                performed_by,
            )
            .await;
        } else if claim.managed_reserved {
            operate_managed(
                conn,
                t,
                "release",
                &ManagedOp {
                    product_id: &claim.product_id,
                    variant_id: claim.variant_id.as_deref(),
                    qty: damaged_qty,
                    reference,
                    performed_by: Some(performed_by.unwrap_or("system")),
                    ledger_type: Some("CANCEL_RELEASE"),
                    reference_type: None,
                    reference_id: None,
                },
            )
            .await?;
        }
    } else if claim.managed_deducted || claim.managed_reserved {
        settle_managed_without_restore(conn, t, claim, damaged_qty, reference, performed_by, false)
            .await?;
    }
    let Some(cycle_id) = active_cycle_id(conn, t, &claim.order_id).await? else {
        return Ok(());
    };
    let Some((_, status, _, _, _, allocs)) = claim_reservation(conn, t, claim, &cycle_id).await?
    else {
        return Ok(());
    };
    if status != "ACTIVE" && status != "CONSUMED" {
        return Ok(());
    }
    let mut budget = damaged_qty;
    for (pi_id, alloc_qty) in allocs {
        if budget <= 0 {
            break;
        }
        let take = alloc_qty.min(budget);
        if take <= 0 {
            continue;
        }
        let res = sqlx::query(
            r#"UPDATE "PhysicalInventory" AS pi
               SET "reservedQuantity"=pi."reservedQuantity"-$3,
                   "updatedAt"=(now() AT TIME ZONE 'UTC')
               WHERE pi.tenant_id=$1::uuid AND pi.id=$2
                 AND pi."reservedQuantity">=$3"#,
        )
        .bind(t)
        .bind(&pi_id)
        .bind(take)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        if res.rows_affected() > 0 {
            budget -= take;
        }
    }
    Ok(())
}

/// settleManagedClaimWithoutRestore (Q6).
async fn settle_managed_without_restore(
    conn: &mut PgConnection,
    t: Uuid,
    claim: &Claim,
    qty: i64,
    reference: &str,
    performed_by: Option<&str>,
    disarm: bool,
) -> CoreResult<()> {
    if qty > 0 {
        if claim.managed_deducted {
            release_held_reservation(
                conn,
                t,
                &claim.product_id,
                claim.variant_id.as_deref(),
                qty,
                reference,
                performed_by,
            )
            .await;
        } else if claim.managed_reserved {
            // Node swallows release failure here (already-free hold).
            let counters: Option<(i64,)> = match claim.variant_id.as_deref() {
                Some(vid) => sqlx::query_as(
                    r#"SELECT "reservedStock" FROM "ProductVariant"
                       WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
                )
                .bind(t)
                .bind(vid)
                .fetch_optional(&mut *conn)
                .await
                .ok()
                .flatten(),
                None => sqlx::query_as(
                    r#"SELECT "reservedStock" FROM "Product"
                       WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
                )
                .bind(t)
                .bind(&claim.product_id)
                .fetch_optional(&mut *conn)
                .await
                .ok()
                .flatten(),
            };
            if counters.is_some_and(|c| c.0 >= qty) {
                let _ = operate_managed(
                    conn,
                    t,
                    "release",
                    &ManagedOp {
                        product_id: &claim.product_id,
                        variant_id: claim.variant_id.as_deref(),
                        qty,
                        reference,
                        performed_by: Some(performed_by.unwrap_or("system")),
                        ledger_type: Some("CANCEL_RELEASE"),
                        reference_type: None,
                        reference_id: None,
                    },
                )
                .await;
            }
        }
    }
    if disarm {
        clear_claim_flags(conn, t, claim).await?;
    }
    Ok(())
}

/// disarmClaim (damaged-only allocation).
async fn disarm_claim(
    conn: &mut PgConnection,
    t: Uuid,
    claim: &Claim,
    damaged_qty: i64,
    reference: &str,
    performed_by: Option<&str>,
) -> CoreResult<()> {
    if damaged_qty > 0 {
        settle_damaged_share(conn, t, claim, damaged_qty, reference, performed_by).await?;
    }
    if claim.remaining > 0 {
        return Ok(());
    }
    clear_claim_flags(conn, t, claim).await?;
    let Some(cycle_id) = active_cycle_id(conn, t, &claim.order_id).await? else {
        return Ok(());
    };
    let Some((res_id, status, _, _, _, _)) = claim_reservation(conn, t, claim, &cycle_id).await?
    else {
        return Ok(());
    };
    if status == "ACTIVE" || status == "CONSUMED" {
        let table = if claim.kind_snap {
            "ComboComponentPhysicalReservation"
        } else {
            "PhysicalReservation"
        };
        let sql = format!(
            r#"UPDATE "{table}" AS r SET status='RESTORED',
                 "updatedAt"=(now() AT TIME ZONE 'UTC')
               WHERE r.tenant_id=$1::uuid AND r.id=$2"#
        );
        sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(t)
            .bind(&res_id)
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
    }
    Ok(())
}

/// restoreCostingConsumption: capped restoration of the FULFILLMENT
/// consumption for (cycle, referenceType, referenceId).
pub(crate) async fn restore_costing_consumption(
    conn: &mut PgConnection,
    t: Uuid,
    cycle_id: &str,
    reference_type: &str,
    reference_id: &str,
    wanted: i64,
    return_reference_id: &str,
) -> CoreResult<()> {
    if wanted <= 0 {
        return Ok(());
    }
    let consumption: Option<(String, String, i64, String, i64)> = sqlx::query_as(
        r#"SELECT c.id,c."costingLotId",c.quantity::bigint,c."unitCost"::text,
                  COALESCE((SELECT SUM(r.quantity) FROM "CostingLotRestoration" r
                            WHERE r.tenant_id=$1::uuid AND r."consumptionId"=c.id),0)::bigint
           FROM "CostingLotConsumption" c
           WHERE c.tenant_id=$1::uuid AND c."cycleId"=$2
             AND c."referenceType"=$3 AND c."referenceId"=$4
             AND c.type::text='FULFILLMENT'
           ORDER BY c.id ASC LIMIT 1"#,
    )
    .bind(t)
    .bind(cycle_id)
    .bind(reference_type)
    .bind(reference_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some((consumption_id, lot_id, qty, unit_cost, restored)) = consumption else {
        return Ok(());
    };
    let remaining = qty - restored;
    if remaining <= 0 {
        return Ok(());
    }
    let quantity = remaining.min(wanted);
    sqlx::query(
        r#"INSERT INTO "CostingLotRestoration"
           (tenant_id,id,"consumptionId","cycleId","returnReferenceId",
            quantity,"unitCost","createdAt")
           VALUES ($1::uuid,$2,$3,$4,$5,$6,$7::numeric,(now() AT TIME ZONE 'UTC'))"#,
    )
    .bind(t)
    .bind(Uuid::new_v4().to_string())
    .bind(&consumption_id)
    .bind(cycle_id)
    .bind(return_reference_id)
    .bind(quantity)
    .bind(&unit_cost)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    sqlx::query(
        r#"UPDATE "CostingLot" AS l SET "remainingQty"=l."remainingQty"+$3
           WHERE l.tenant_id=$1::uuid AND l.id=$2"#,
    )
    .bind(t)
    .bind(&lot_id)
    .bind(quantity)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

/// restorePhysicalForReturnLine. Returns (found, consumed, restored_qty).
#[allow(clippy::too_many_arguments)]
async fn restore_physical_for_claim(
    conn: &mut PgConnection,
    t: Uuid,
    claim: &Claim,
    cycle_id: &str,
    qty: i64,
    reference: &str,
    performed_by: Option<&str>,
    skip_qty: i64,
    skip_release_qty: i64,
    final_settle: bool,
) -> CoreResult<(bool, bool, i64)> {
    let Some((res_id, status, res_product, res_variant, res_warehouse, allocs)) =
        claim_reservation(conn, t, claim, cycle_id).await?
    else {
        return Ok((false, false, 0));
    };
    if status == "RELEASED" || status == "RESTORED" {
        return Ok((true, false, qty));
    }
    let mark_handled = |status: &'static str| {
        let table = if claim.kind_snap {
            "ComboComponentPhysicalReservation"
        } else {
            "PhysicalReservation"
        };
        format!(
            r#"UPDATE "{table}" AS r SET status='{status}',
                 "updatedAt"=(now() AT TIME ZONE 'UTC')
               WHERE r.tenant_id=$1::uuid AND r.id=$2"#
        )
    };
    if status == "ACTIVE" {
        let mut skip = skip_release_qty.max(0);
        let mut remaining = qty;
        for (pi_id, alloc_qty) in &allocs {
            if remaining <= 0 {
                break;
            }
            let skip_here = (*alloc_qty).min(skip);
            skip -= skip_here;
            let capacity = alloc_qty - skip_here;
            let take = capacity.min(remaining);
            if take <= 0 {
                continue;
            }
            remaining -= take;
            sqlx::query(
                r#"UPDATE "PhysicalInventory" AS pi
                   SET "reservedQuantity"=pi."reservedQuantity"-$3,
                       "updatedAt"=(now() AT TIME ZONE 'UTC')
                   WHERE pi.tenant_id=$1::uuid AND pi.id=$2
                     AND pi."reservedQuantity">=$3"#,
            )
            .bind(t)
            .bind(pi_id)
            .bind(take)
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        }
        if final_settle {
            let sql = mark_handled("RELEASED");
            sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&res_id)
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
        }
        return Ok((true, false, qty - remaining));
    }
    if status == "CONSUMED" {
        let mut skip = skip_qty.max(0);
        let mut remaining = qty;
        let mut restored_qty = 0i64;
        for (pi_id, alloc_qty) in &allocs {
            if remaining <= 0 {
                break;
            }
            let skip_here = (*alloc_qty).min(skip);
            skip -= skip_here;
            let capacity = alloc_qty - skip_here;
            let take = capacity.min(remaining);
            if take <= 0 {
                continue;
            }
            remaining -= take;
            restored_qty += take;
            sqlx::query(
                r#"UPDATE "PhysicalInventory" AS pi
                   SET quantity=pi.quantity+$3,
                       "updatedAt"=(now() AT TIME ZONE 'UTC')
                   WHERE pi.tenant_id=$1::uuid AND pi.id=$2"#,
            )
            .bind(t)
            .bind(pi_id)
            .bind(take)
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
            let release = sqlx::query(
                r#"UPDATE "PhysicalInventory" AS pi
                   SET "reservedQuantity"=pi."reservedQuantity"-$3,
                       "updatedAt"=(now() AT TIME ZONE 'UTC')
                   WHERE pi.tenant_id=$1::uuid AND pi.id=$2
                     AND pi."reservedQuantity">=$3"#,
            )
            .bind(t)
            .bind(pi_id)
            .bind(take)
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
            let pi: Option<(i64, i64)> = sqlx::query_as(
                r#"SELECT quantity::bigint,"reservedQuantity"::bigint FROM "PhysicalInventory"
                   WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(pi_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
            let (stock_after, reserved_after) = pi.unwrap_or((take, 0));
            let reserved_before =
                reserved_after + if release.rows_affected() > 0 { take } else { 0 };
            // RELEASE ledger then RESTORATION ledger (Node order/snapshots).
            for (typ, stock_before) in [
                ("RELEASE", stock_after),
                ("RESTORATION", stock_after - take),
            ] {
                sqlx::query(
                    r#"INSERT INTO "PhysicalInventoryLedger"
                       (tenant_id,id,"productId","variantId","warehouseId",quantity,
                        direction,"stockBefore","stockAfter","reservedBefore",
                        "reservedAfter",type,reason,"performedBy","createdAt")
                       VALUES ($1::uuid,$2,$3,$4,$5,$6,'IN'::"MovementDirection",
                               $7,$8,$9,$10,$11,
                               $12,$13,(now() AT TIME ZONE 'UTC'))"#,
                )
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(&res_product)
                .bind(&res_variant)
                .bind(&res_warehouse)
                .bind(take)
                .bind(stock_before)
                .bind(stock_after)
                .bind(reserved_before)
                .bind(reserved_after)
                .bind(typ)
                .bind(reference)
                .bind(performed_by)
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
            }
        }
        let (reference_type, lookup_id) = if claim.kind_snap {
            ("COMBO_COMPONENT", claim.snap_id.clone().unwrap_or_default())
        } else {
            ("ORDER_ITEM", claim.line_id.clone())
        };
        restore_costing_consumption(
            conn,
            t,
            cycle_id,
            reference_type,
            &lookup_id,
            qty,
            reference,
        )
        .await?;
        if final_settle {
            let sql = mark_handled("RESTORED");
            sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&res_id)
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
        }
        return Ok((true, true, restored_qty));
    }
    Ok((true, false, 0))
}

/// restoreReturnClaim: returns physical shortfall.
#[allow(clippy::too_many_arguments)]
async fn restore_claim(
    conn: &mut PgConnection,
    t: Uuid,
    claim: &mut Claim,
    qty: i64,
    damaged_take: i64,
    cycle_id: Option<&str>,
    im_enabled: bool,
    reference: &str,
    performed_by: Option<&str>,
) -> CoreResult<i64> {
    if qty <= 0 {
        return Ok(0);
    }
    let final_settle = claim.remaining <= 0;
    if damaged_take > 0 {
        settle_damaged_share(conn, t, claim, damaged_take, reference, performed_by).await?;
    }
    let managed_qty = (qty - claim.applied_managed).max(0);
    claim.applied_managed = (claim.applied_managed - qty).max(0);
    if claim.mode.as_deref() == Some("MANAGED_STOCK") && claim.manage_stock {
        if claim.managed_deducted {
            if managed_qty > 0 {
                operate_managed(
                    conn,
                    t,
                    "add",
                    &ManagedOp {
                        product_id: &claim.product_id,
                        variant_id: claim.variant_id.as_deref(),
                        qty: managed_qty,
                        reference,
                        performed_by: Some(performed_by.unwrap_or("system")),
                        ledger_type: Some("RETURN"),
                        reference_type: Some("RETURN"),
                        reference_id: None,
                    },
                )
                .await?;
                release_held_reservation(
                    conn,
                    t,
                    &claim.product_id,
                    claim.variant_id.as_deref(),
                    managed_qty,
                    reference,
                    performed_by,
                )
                .await;
            }
        } else if claim.managed_reserved && managed_qty > 0 {
            operate_managed(
                conn,
                t,
                "release",
                &ManagedOp {
                    product_id: &claim.product_id,
                    variant_id: claim.variant_id.as_deref(),
                    qty: managed_qty,
                    reference,
                    performed_by: Some(performed_by.unwrap_or("system")),
                    ledger_type: Some("CANCEL_RELEASE"),
                    reference_type: None,
                    reference_id: None,
                },
            )
            .await?;
        }
        if final_settle {
            clear_claim_flags(conn, t, claim).await?;
        }
    } else if claim.managed_deducted || claim.managed_reserved {
        settle_managed_without_restore(conn, t, claim, qty, reference, performed_by, final_settle)
            .await?;
    }
    let mut physical_shortfall = 0i64;
    if let Some(cycle_id) = cycle_id
        && router_pi_add(claim.mode.as_deref(), im_enabled)
    {
        let (found, consumed, restored_qty) = restore_physical_for_claim(
            conn,
            t,
            claim,
            cycle_id,
            qty,
            reference,
            performed_by,
            claim.settled_good + claim.applied_physical,
            claim.settled_total + claim.applied_physical,
            final_settle,
        )
        .await?;
        if !found {
            physical_shortfall = qty;
            tracing::warn!(
                product_id = %claim.product_id,
                qty,
                "restoreReturnClaim: no physical reservation — units could not be restored"
            );
        } else if consumed {
            physical_shortfall = (qty - restored_qty).max(0);
        }
    }
    Ok(physical_shortfall)
}

pub(crate) struct RestoreOutcome {
    #[allow(dead_code)]
    pub restored: Vec<(String, Option<String>, i64)>,
    pub unrestored: Vec<(String, Option<String>, i64)>,
}

/// CancelReturnStockService.restoreForReturnItems (item-level restore).
pub(crate) async fn restore_for_return_items(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
    items: &[ReturnItem],
    return_id: &str,
    performed_by: Option<&str>,
) -> CoreResult<RestoreOutcome> {
    let reference = format!("return-{return_id}");
    let cycle: Option<(String, String)> = sqlx::query_as(
        r#"SELECT id,status FROM "OrderStockCycle"
           WHERE tenant_id=$1::uuid AND "orderId"=$2
           ORDER BY CASE WHEN status='ACTIVE' THEN 0 ELSE 1 END,
                    "createdAt" ASC, id ASC LIMIT 1"#,
    )
    .bind(t)
    .bind(order_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let cycle_id = cycle.as_ref().map(|c| c.0.clone());
    let active_cycle_id = cycle
        .as_ref()
        .filter(|c| c.1 == "ACTIVE")
        .map(|c| c.0.clone());
    let im_enabled = inventory_management_enabled(conn, t).await?;

    let order_exists: Option<(String,)> =
        sqlx::query_as(r#"SELECT id FROM "Order" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#)
            .bind(t)
            .bind(order_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    if order_exists.is_none() {
        return Ok(RestoreOutcome {
            restored: vec![],
            unrestored: vec![],
        });
    }

    // Claims: standalone lines + combo snapshots, order-item order.
    #[allow(clippy::type_complexity)]
    let lines: Vec<(
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        i64,
        bool,
        bool,
        bool,
        Option<String>,
        Option<bool>,
    )> = sqlx::query_as(
        r#"SELECT i.id,i."productId",i."variantId",i."comboId",i.quantity::bigint,
                  i."isManual",i."managedStockDeducted",i."managedStockReserved",
                  p."availabilityMode"::text,p."manageStock"
           FROM "OrderItem" i
           LEFT JOIN "Product" p ON p.id=i."productId" AND p.tenant_id=$1::uuid
           WHERE i.tenant_id=$1::uuid AND i."orderId"=$2
           ORDER BY i."createdAt" ASC, i.id ASC"#,
    )
    .bind(t)
    .bind(order_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let mut claims: Vec<Claim> = Vec::new();
    for (
        line_id,
        product_id,
        variant_id,
        combo_id,
        quantity,
        is_manual,
        deducted,
        reserved,
        mode,
        manage,
    ) in lines
    {
        if is_manual || (product_id.is_none() && combo_id.is_none()) {
            continue;
        }
        if combo_id.is_some() {
            #[allow(clippy::type_complexity)]
            let snaps: Vec<(
                String,
                String,
                Option<String>,
                i64,
                bool,
                bool,
                Option<String>,
                Option<bool>,
            )> = sqlx::query_as(
                r#"SELECT c.id,c."productId",c."variantId",c."totalQuantity",
                          c."managedStockDeducted",c."managedStockReserved",
                          p."availabilityMode"::text,p."manageStock"
                   FROM "OrderItemComboComponent" c
                   LEFT JOIN "Product" p ON p.id=c."productId"
                     AND p.tenant_id=$1::uuid
                   WHERE c.tenant_id=$1::uuid AND c."orderItemId"=$2
                   ORDER BY c.id ASC"#,
            )
            .bind(t)
            .bind(&line_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(db_err)?;
            for (snap_id, pid, vid, total, s_deducted, s_reserved, s_mode, s_manage) in snaps {
                claims.push(Claim {
                    kind_snap: true,
                    line_id: line_id.clone(),
                    snap_id: Some(snap_id),
                    order_id: order_id.to_string(),
                    product_id: pid,
                    variant_id: vid,
                    mode: s_mode,
                    manage_stock: s_manage.unwrap_or(false),
                    managed_deducted: s_deducted,
                    managed_reserved: s_reserved,
                    total_quantity: total,
                    remaining: total,
                    settled_good: 0,
                    settled_total: 0,
                    applied_managed: 0,
                    applied_physical: 0,
                });
            }
            continue;
        }
        claims.push(Claim {
            kind_snap: false,
            line_id,
            snap_id: None,
            order_id: order_id.to_string(),
            product_id: product_id.unwrap_or_default(),
            variant_id,
            mode,
            manage_stock: manage.unwrap_or(false),
            managed_deducted: deducted,
            managed_reserved: reserved,
            total_quantity: quantity,
            remaining: quantity,
            settled_good: 0,
            settled_total: 0,
            applied_managed: 0,
            applied_physical: 0,
        });
    }
    let key_of =
        |pid: &str, vid: Option<&str>| (pid.to_string(), vid.unwrap_or_default().to_string());

    // Cumulative settlement from earlier settled returns (FIFO replay).
    let prior: Vec<(Value,)> = sqlx::query_as(
        r#"SELECT items FROM "Return"
           WHERE tenant_id=$1::uuid AND "orderId"=$2
             AND "stockReconciled"=true AND id<>$3
           ORDER BY "createdAt" ASC, id ASC"#,
    )
    .bind(t)
    .bind(order_id)
    .bind(return_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    for (prior_items,) in &prior {
        let Some(arr) = prior_items.as_array() else {
            continue;
        };
        for p_item in arr {
            let p_qty = p_item
                .get("quantity")
                .and_then(Value::as_f64)
                .unwrap_or(0.0)
                .floor() as i64;
            let Some(pid) = p_item.get("productId").and_then(Value::as_str) else {
                continue;
            };
            if p_qty <= 0 {
                continue;
            }
            let p_damaged = (p_item
                .get("damagedQuantity")
                .and_then(Value::as_f64)
                .unwrap_or(0.0)
                .floor() as i64)
                .clamp(0, p_qty);
            let mut p_good_left = p_qty - p_damaged;
            let mut p_wanted = p_qty;
            let key = key_of(pid, p_item.get("variantId").and_then(Value::as_str));
            for claim in claims.iter_mut() {
                if p_wanted <= 0 {
                    break;
                }
                if key_of(&claim.product_id, claim.variant_id.as_deref()) != key {
                    continue;
                }
                let capacity = claim.total_quantity - claim.settled_total;
                if capacity <= 0 {
                    continue;
                }
                let take = capacity.min(p_wanted);
                let good_take = p_good_left.min(take);
                claim.settled_good += good_take;
                claim.settled_total += take;
                p_good_left -= good_take;
                p_wanted -= take;
            }
        }
    }
    for claim in claims.iter_mut() {
        claim.remaining = claim.total_quantity - claim.settled_total;
    }

    // Own already-applied movements (retry resume evidence).
    let mut own: HashMap<(String, String), (i64, i64)> = HashMap::new();
    let managed_rows: Vec<(String, Option<String>, i64)> = sqlx::query_as(
        r#"SELECT "productId","variantId",COALESCE(SUM(quantity),0)::bigint
           FROM "ManagedStockLedger"
           WHERE tenant_id=$1::uuid AND "referenceType"::text='RETURN'
             AND "referenceId"=$2 AND type::text='RETURN'
             AND direction::text='IN'
           GROUP BY "productId","variantId""#,
    )
    .bind(t)
    .bind(&reference)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    for (pid, vid, qty) in managed_rows {
        own.entry(key_of(&pid, vid.as_deref())).or_default().0 += qty;
    }
    let physical_rows: Vec<(String, Option<String>, i64)> = sqlx::query_as(
        r#"SELECT "productId","variantId",COALESCE(SUM(quantity),0)::bigint
           FROM "PhysicalInventoryLedger"
           WHERE tenant_id=$1::uuid AND reason=$2 AND type::text='RESTORATION'
           GROUP BY "productId","variantId""#,
    )
    .bind(t)
    .bind(&reference)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    for (pid, vid, qty) in physical_rows {
        own.entry(key_of(&pid, vid.as_deref())).or_default().1 += qty;
    }
    for (key, (managed, physical)) in &own {
        let mut managed_left = *managed;
        let mut physical_left = *physical;
        for claim in claims.iter_mut() {
            if managed_left <= 0 && physical_left <= 0 {
                break;
            }
            if key_of(&claim.product_id, claim.variant_id.as_deref()) != *key {
                continue;
            }
            let capacity = (claim.total_quantity - claim.settled_total).max(0);
            let m = capacity.min(managed_left);
            claim.applied_managed += m;
            managed_left -= m;
            let p = capacity.min(physical_left);
            claim.applied_physical += p;
            physical_left -= p;
        }
    }

    // Allocate this return's quantities FIFO across claims.
    let mut restored_by_key: HashMap<(String, String), i64> = HashMap::new();
    let mut unrestored_by_key: HashMap<(String, String), i64> = HashMap::new();
    for item in items {
        if item.quantity <= 0 {
            continue;
        }
        let damaged = item.damaged_quantity.clamp(0, item.quantity);
        let mut good_left = item.quantity - damaged;
        let mut wanted = item.quantity;
        let key = item.key();
        for claim in &mut claims {
            if wanted <= 0 {
                break;
            }
            if key_of(&claim.product_id, claim.variant_id.as_deref()) != key {
                continue;
            }
            if claim.remaining <= 0 {
                continue;
            }
            let take = claim.remaining.min(wanted);
            claim.remaining -= take;
            wanted -= take;
            let good_take = good_left.min(take);
            good_left -= good_take;
            let damaged_take = take - good_take;
            if good_take > 0 {
                let shortfall = restore_claim(
                    conn,
                    t,
                    claim,
                    good_take,
                    damaged_take,
                    cycle_id.as_deref(),
                    im_enabled,
                    &reference,
                    performed_by,
                )
                .await?;
                let really = good_take - shortfall;
                if really > 0 {
                    *restored_by_key.entry(key.clone()).or_default() += really;
                }
                if shortfall > 0 {
                    *unrestored_by_key.entry(key.clone()).or_default() += shortfall;
                }
            } else {
                disarm_claim(conn, t, claim, damaged_take, &reference, performed_by).await?;
            }
        }
        if wanted > 0 {
            tracing::warn!(
                return_id,
                product_id = %item.product_id,
                wanted,
                "return units exceed order quantity — skipped (never over-restore)"
            );
        }
    }

    if let Some(active) = &active_cycle_id
        && !claims.is_empty()
        && claims.iter().all(|c| c.remaining <= 0)
    {
        sqlx::query(
            r#"UPDATE "OrderStockCycle" AS c SET status='TERMINATED',
                 "updatedAt"=(now() AT TIME ZONE 'UTC')
               WHERE c.tenant_id=$1::uuid AND c.id=$2"#,
        )
        .bind(t)
        .bind(active)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    let expand = |m: HashMap<(String, String), i64>| {
        m.into_iter()
            .map(|((pid, vid), qty)| (pid, if vid.is_empty() { None } else { Some(vid) }, qty))
            .collect::<Vec<_>>()
    };
    Ok(RestoreOutcome {
        restored: expand(restored_by_key),
        unrestored: expand(unrestored_by_key),
    })
}

/// CancelReturnStockService.damageWriteOff.
/// Returns (managed, warehouse_id).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn damage_write_off(
    conn: &mut PgConnection,
    t: Uuid,
    product_id: &str,
    variant_id: Option<&str>,
    quantity: i64,
    warehouse_id: Option<&str>,
    reference: &str,
    performed_by: Option<&str>,
) -> CoreResult<(bool, Option<String>)> {
    if quantity <= 0 {
        return Err(bad("Damage quantity must be positive"));
    }
    #[allow(clippy::type_complexity)]
    let product: Option<(Option<String>, bool, Option<String>, i64, i64)> = sqlx::query_as(
        r#"SELECT "availabilityMode"::text,"manageStock","warehouseId",stock,"reservedStock"
           FROM "Product" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(product_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let (mode, manage, product_warehouse, p_stock, p_reserved) =
        product.ok_or_else(|| bad("Product not found"))?;
    if mode.as_deref() == Some("MANAGED_STOCK") && manage {
        let (on, res) = match variant_id {
            Some(vid) => sqlx::query_as::<_, (i64, i64)>(
                r#"SELECT stock,"reservedStock" FROM "ProductVariant"
                   WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(vid)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?
            .unwrap_or((0, 0)),
            None => (p_stock, p_reserved),
        };
        let available = on - res;
        if available < quantity {
            return Err(bad(format!(
                "Only {} unit(s) available — cannot mark {quantity} damaged.",
                available.max(0)
            )));
        }
        operate_managed(
            conn,
            t,
            "scrap",
            &ManagedOp {
                product_id,
                variant_id,
                qty: quantity,
                reference,
                performed_by: Some(performed_by.unwrap_or("system")),
                ledger_type: Some("ADJUSTMENT"),
                reference_type: Some("ADJUSTMENT"),
                reference_id: None,
            },
        )
        .await?;
        return Ok((true, None));
    }
    let warehouse = warehouse_id
        .map(str::to_string)
        .or(product_warehouse)
        .ok_or_else(|| {
            bad("No warehouse is set for this product — cannot write off damaged stock.")
        })?;
    let rows: Vec<(i64, i64)> = sqlx::query_as(
        r#"SELECT quantity::bigint,"reservedQuantity"::bigint FROM "PhysicalInventory"
           WHERE tenant_id=$1::uuid AND "productId"=$2
             AND "variantId" IS NOT DISTINCT FROM $3 AND "warehouseId"=$4"#,
    )
    .bind(t)
    .bind(product_id)
    .bind(variant_id)
    .bind(&warehouse)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let available: i64 = rows.iter().map(|r| r.0 - r.1).sum();
    if available < quantity {
        return Err(bad(format!(
            "Only {} unit(s) available at this warehouse — cannot mark {quantity} damaged.",
            available.max(0)
        )));
    }
    operate_physical(
        conn,
        t,
        "add",
        &PhysicalOp {
            product_id,
            variant_id,
            warehouse_id: &warehouse,
            qty: -quantity,
            reference,
            performed_by: Some(performed_by.unwrap_or("system")),
            ledger_type: Some("ADJUSTMENT"),
            consumes_reservation: None,
        },
    )
    .await?;
    Ok((false, Some(warehouse)))
}

// ------------------------------------------------- return restore core

/// resolveReceivedById: email -> User id; automated actors -> None;
/// non-email actor passes through as the id.
pub(crate) async fn resolve_received_by_id(
    conn: &mut PgConnection,
    t: Uuid,
    actor: Option<&str>,
) -> CoreResult<Option<String>> {
    let Some(actor) = actor.filter(|a| !a.is_empty()) else {
        return Ok(None);
    };
    if matches!(actor, "system" | "reconcile" | "webhook") {
        return Ok(None);
    }
    if actor.contains('@') {
        let row: Option<(String,)> = sqlx::query_as(
            r#"SELECT id FROM "User" WHERE tenant_id=$1::uuid AND email=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(actor)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        return Ok(row.map(|r| r.0));
    }
    Ok(Some(actor.to_string()))
}

// ------------------------------------------- restoreForOrder (cancel leaf)

/// Node `physicalRestoreApplies` == router_pi_add matrix.
fn physical_restore_applies(mode: Option<&str>, im_enabled: bool) -> bool {
    router_pi_add(mode, im_enabled)
}

struct OrderProduct {
    mode: Option<String>,
    manage_stock: bool,
}

/// Conditional flag claim (packet28-A exactly-once): true iff this
/// tx spent the claim. kind: "deducted" | "reserved" | "both".
async fn claim_flags(
    conn: &mut PgConnection,
    t: Uuid,
    snap: bool,
    id: &str,
    kind: &str,
) -> CoreResult<bool> {
    let table = if snap {
        "OrderItemComboComponent"
    } else {
        "OrderItem"
    };
    let guard = match kind {
        "deducted" => r#"r."managedStockDeducted"=true"#,
        "reserved" => r#"r."managedStockReserved"=true AND r."managedStockDeducted"=false"#,
        _ => r#"(r."managedStockDeducted"=true OR r."managedStockReserved"=true)"#,
    };
    let set = if kind == "reserved" {
        r#""managedStockReserved"=false"#
    } else {
        r#""managedStockDeducted"=false,"managedStockReserved"=false"#
    };
    let bump = if snap {
        r#","updatedAt"=(now() AT TIME ZONE 'UTC')"#
    } else {
        ""
    };
    let sql = format!(
        r#"UPDATE "{table}" AS r SET {set}{bump}
           WHERE r.tenant_id=$1::uuid AND r.id=$2 AND {guard}
           RETURNING r.id"#
    );
    let rows: Vec<(String,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(!rows.is_empty())
}

/// Q6 settleManagedCountersInTx (flags already claimed): free hold
/// counters, never add on-hand back. Release failures swallowed
/// (pre-checked, tx-safe — see release_held_reservation note).
#[allow(clippy::too_many_arguments)]
async fn settle_managed_counters(
    conn: &mut PgConnection,
    t: Uuid,
    product_id: &str,
    variant_id: Option<&str>,
    deducted: bool,
    reserved: bool,
    qty: i64,
    reference: &str,
    performed_by: Option<&str>,
) {
    if qty <= 0 {
        return;
    }
    if deducted {
        release_held_reservation(
            conn,
            t,
            product_id,
            variant_id,
            qty,
            reference,
            performed_by,
        )
        .await;
    } else if reserved {
        // operate release with CANCEL_RELEASE ledger; swallow failure.
        let counters: Option<(i64,)> = match variant_id {
            Some(vid) => sqlx::query_as(
                r#"SELECT "reservedStock" FROM "ProductVariant"
                   WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(vid)
            .fetch_optional(&mut *conn)
            .await
            .ok()
            .flatten(),
            None => sqlx::query_as(
                r#"SELECT "reservedStock" FROM "Product"
                   WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(product_id)
            .fetch_optional(&mut *conn)
            .await
            .ok()
            .flatten(),
        };
        if counters.is_some_and(|c| c.0 >= qty) {
            let _ = operate_managed(
                conn,
                t,
                "release",
                &ManagedOp {
                    product_id,
                    variant_id,
                    qty,
                    reference,
                    performed_by: Some(performed_by.unwrap_or("system")),
                    ledger_type: Some("CANCEL_RELEASE"),
                    reference_type: None,
                    reference_id: None,
                },
            )
            .await;
        }
    }
}

/// restoreCostingLotsInTx: restore ALL remaining consumption qty for
/// (cycle, referenceType, referenceId) FULFILLMENT rows; exactly-once
/// via CostingLotRestoration unique (consumptionId, returnReferenceId).
async fn restore_costing_lots(
    conn: &mut PgConnection,
    t: Uuid,
    cycle_id: &str,
    reference_type: &str,
    reference_id: &str,
) -> CoreResult<()> {
    let rows: Vec<(String, String, i64, String, i64)> = sqlx::query_as(
        r#"SELECT c.id,c."costingLotId",c.quantity::bigint,c."unitCost"::text,
             COALESCE((SELECT SUM(x.quantity) FROM "CostingLotRestoration" x
                       WHERE x.tenant_id=$1::uuid AND x."consumptionId"=c.id),0)::bigint
           FROM "CostingLotConsumption" c
           WHERE c.tenant_id=$1::uuid AND c."cycleId"=$2
             AND c."referenceType"=$3 AND c."referenceId"=$4
             AND c.type='FULFILLMENT'
           ORDER BY c.id ASC"#,
    )
    .bind(t)
    .bind(cycle_id)
    .bind(reference_type)
    .bind(reference_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    for (id, lot_id, quantity, unit_cost, restored_qty) in rows {
        let remaining = quantity - restored_qty;
        if remaining <= 0 {
            continue;
        }
        let inserted: Vec<(String,)> = sqlx::query_as(
            r#"INSERT INTO "CostingLotRestoration"
                 (tenant_id,id,"consumptionId","cycleId","returnReferenceId",
                  quantity,"unitCost","createdAt")
               VALUES ($1::uuid,$2,$3,$4,$5,$6,$7::numeric,(now() AT TIME ZONE 'UTC'))
               ON CONFLICT ("consumptionId","returnReferenceId") DO NOTHING
               RETURNING id"#,
        )
        .bind(t)
        .bind(Uuid::new_v4().to_string())
        .bind(&id)
        .bind(cycle_id)
        .bind(format!("reversal-{cycle_id}"))
        .bind(remaining)
        .bind(&unit_cost)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        if inserted.is_empty() {
            continue;
        }
        sqlx::query(
            r#"UPDATE "CostingLot" l SET "remainingQty"=l."remainingQty"+$3
               WHERE l.tenant_id=$1::uuid AND l.id=$2"#,
        )
        .bind(t)
        .bind(&lot_id)
        .bind(remaining)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    Ok(())
}

/// restorePhysicalInTx (claim-first). opts: skip_qty (settled good),
/// skip_release_qty (settled total), max_qty (unsettled remainder).
#[allow(clippy::too_many_arguments)]
async fn restore_physical_for_order(
    conn: &mut PgConnection,
    t: Uuid,
    snap: bool,
    lookup_id: &str,
    cycle_id: &str,
    reference_type: &str,
    reference: &str,
    performed_by: Option<&str>,
    skip_qty: i64,
    skip_release_qty: i64,
    max_qty: i64,
) -> CoreResult<()> {
    let (parent, alloc, key_col) = if snap {
        (
            "ComboComponentPhysicalReservation",
            "ComboComponentPhysicalReservationAllocation",
            "componentId",
        )
    } else {
        (
            "PhysicalReservation",
            "PhysicalReservationAllocation",
            "orderItemId",
        )
    };
    let sql = format!(
        r#"SELECT id,status,"productId","variantId","warehouseId"
           FROM "{parent}" WHERE tenant_id=$1::uuid AND "{key_col}"=$2
             AND "cycleId"=$3 LIMIT 1"#
    );
    let row: Option<(String, String, String, Option<String>, String)> =
        sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(t)
            .bind(lookup_id)
            .bind(cycle_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    let Some((res_id, status, product_id, variant_id, warehouse_id)) = row else {
        return Ok(());
    };
    if status != "ACTIVE" && status != "CONSUMED" {
        return Ok(());
    }
    let claim_sql = format!(
        r#"UPDATE "{parent}" AS r
           SET status=$4,"updatedAt"=(now() AT TIME ZONE 'UTC')
           WHERE r.tenant_id=$1::uuid AND r.id=$2 AND r.status=$3
           RETURNING r.id"#
    );
    let claimed: Vec<(String,)> = sqlx::query_as(sqlx::AssertSqlSafe(claim_sql.as_str()))
        .bind(t)
        .bind(&res_id)
        .bind(&status)
        .bind(if status == "ACTIVE" {
            "RELEASED"
        } else {
            "RESTORED"
        })
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    if claimed.is_empty() {
        return Ok(());
    }
    let alloc_sql = format!(
        r#"SELECT "physicalInventoryId",quantity::bigint FROM "{alloc}"
           WHERE tenant_id=$1::uuid AND "reservationId"=$2 ORDER BY id ASC"#
    );
    let allocs: Vec<(String, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(alloc_sql.as_str()))
        .bind(t)
        .bind(&res_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;

    if status == "ACTIVE" {
        let mut skip = skip_release_qty.max(0);
        let mut budget = max_qty.max(0);
        for (pi_id, quantity) in &allocs {
            if budget <= 0 {
                break;
            }
            let skip_here = (*quantity).min(skip);
            skip -= skip_here;
            let take = (quantity - skip_here).min(budget);
            if take <= 0 {
                continue;
            }
            budget -= take;
            sqlx::query(
                r#"UPDATE "PhysicalInventory" pi
                   SET "reservedQuantity"=pi."reservedQuantity"-$3,
                       "updatedAt"=(now() AT TIME ZONE 'UTC')
                   WHERE pi.tenant_id=$1::uuid AND pi.id=$2"#,
            )
            .bind(t)
            .bind(pi_id)
            .bind(take)
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        }
        return Ok(());
    }

    // CONSUMED
    let mut skip = skip_qty.max(0);
    let mut budget = max_qty.max(0);
    for (pi_id, quantity) in &allocs {
        if budget <= 0 {
            break;
        }
        let skip_here = (*quantity).min(skip);
        skip -= skip_here;
        let take = (quantity - skip_here).min(budget);
        if take <= 0 {
            continue;
        }
        budget -= take;
        sqlx::query(
            r#"UPDATE "PhysicalInventory" pi
               SET quantity=pi.quantity+$3,"updatedAt"=(now() AT TIME ZONE 'UTC')
               WHERE pi.tenant_id=$1::uuid AND pi.id=$2"#,
        )
        .bind(t)
        .bind(pi_id)
        .bind(take)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        let mut release_applied = false;
        if !snap {
            let rel: Vec<(String,)> = sqlx::query_as(
                r#"UPDATE "PhysicalInventory" pi
                   SET "reservedQuantity"=pi."reservedQuantity"-$3,
                       "updatedAt"=(now() AT TIME ZONE 'UTC')
                   WHERE pi.tenant_id=$1::uuid AND pi.id=$2
                     AND pi."reservedQuantity">=$3
                   RETURNING pi.id"#,
            )
            .bind(t)
            .bind(pi_id)
            .bind(take)
            .fetch_all(&mut *conn)
            .await
            .map_err(db_err)?;
            release_applied = !rel.is_empty();
        }
        let pi: Option<(i64, i64)> = sqlx::query_as(
            r#"SELECT quantity::bigint,"reservedQuantity"::bigint FROM "PhysicalInventory"
               WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(pi_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        let (stock_after, reserved_after) = pi.unwrap_or((take, 0));
        // (type, stockBefore, reservedBefore, reservedAfter)
        let ledgers: Vec<(&str, i64, i64, i64)> = if !snap {
            let reserved_before = reserved_after + if release_applied { take } else { 0 };
            vec![
                ("RELEASE", stock_after, reserved_before, reserved_after),
                (
                    "RESTORATION",
                    stock_after - take,
                    reserved_before,
                    reserved_after,
                ),
            ]
        } else {
            // Preserved quirk: combo walk never decrements held counter.
            vec![(
                "RESTORATION",
                stock_after - take,
                reserved_after,
                reserved_after,
            )]
        };
        for (typ, stock_before, reserved_before, reserved_after_v) in ledgers {
            sqlx::query(
                r#"INSERT INTO "PhysicalInventoryLedger"
                     (tenant_id,id,"productId","variantId","warehouseId",
                      quantity,direction,"stockBefore","stockAfter",
                      "reservedBefore","reservedAfter",type,reason,
                      "performedBy","createdAt")
                   VALUES ($1::uuid,$2,$3,$4,$5,$6,'IN'::"MovementDirection",
                           $7,$8,$9,$10,$11,$12,$13,(now() AT TIME ZONE 'UTC'))"#,
            )
            .bind(t)
            .bind(Uuid::new_v4().to_string())
            .bind(&product_id)
            .bind(&variant_id)
            .bind(&warehouse_id)
            .bind(take)
            .bind(stock_before)
            .bind(stock_after)
            .bind(reserved_before)
            .bind(reserved_after_v)
            .bind(typ)
            .bind(reference)
            .bind(performed_by)
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        }
    }
    restore_costing_lots(conn, t, cycle_id, reference_type, lookup_id).await
}

/// restoreManagedClaimInTx.
#[allow(clippy::too_many_arguments)]
async fn restore_managed_claim(
    conn: &mut PgConnection,
    t: Uuid,
    snap: bool,
    holder_id: &str,
    product_id: &str,
    variant_id: Option<&str>,
    deducted: bool,
    reserved: bool,
    product: &OrderProduct,
    effective_qty: i64,
    reference: &str,
    reference_prefix: &str,
    performed_by: Option<&str>,
) -> CoreResult<()> {
    if product.mode.as_deref() == Some("MANAGED_STOCK") && product.manage_stock {
        if effective_qty <= 0 {
            claim_flags(conn, t, snap, holder_id, "both").await?;
        } else if deducted {
            if !claim_flags(conn, t, snap, holder_id, "deducted").await? {
                return Ok(());
            }
            operate_managed(
                conn,
                t,
                "add",
                &ManagedOp {
                    product_id,
                    variant_id,
                    qty: effective_qty,
                    reference,
                    performed_by: Some(performed_by.unwrap_or("system")),
                    ledger_type: Some(if reference_prefix == "cancel" {
                        "CANCEL_RELEASE"
                    } else {
                        "RETURN"
                    }),
                    reference_type: None,
                    reference_id: None,
                },
            )
            .await?;
            release_held_reservation(
                conn,
                t,
                product_id,
                variant_id,
                effective_qty,
                reference,
                performed_by,
            )
            .await;
        } else if reserved {
            if !claim_flags(conn, t, snap, holder_id, "reserved").await? {
                return Ok(());
            }
            operate_managed(
                conn,
                t,
                "release",
                &ManagedOp {
                    product_id,
                    variant_id,
                    qty: effective_qty,
                    reference,
                    performed_by: Some(performed_by.unwrap_or("system")),
                    ledger_type: Some("CANCEL_RELEASE"),
                    reference_type: None,
                    reference_id: None,
                },
            )
            .await?;
        }
    } else if deducted || reserved {
        if !claim_flags(conn, t, snap, holder_id, "both").await? {
            return Ok(());
        }
        settle_managed_counters(
            conn,
            t,
            product_id,
            variant_id,
            deducted,
            reserved,
            effective_qty,
            reference,
            performed_by,
        )
        .await;
    }
    Ok(())
}

/// Node restoreForOrderInTx (cancel-return-stock-drizzle.repository):
/// whole-order stock release for cancel/return, exactly-once claims,
/// settled-returns cumulative replay, cycle termination. Joins the
/// caller's tx. Returns (found, cycle_terminated).
pub(crate) async fn restore_for_order(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
    reference_prefix: &str,
    performed_by: Option<&str>,
) -> CoreResult<(bool, bool)> {
    let reference = format!("{reference_prefix}-{order_id}");
    let order: Option<(String,)> =
        sqlx::query_as(r#"SELECT id FROM "Order" WHERE tenant_id=$1::uuid AND id=$2 FOR UPDATE"#)
            .bind(t)
            .bind(order_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    if order.is_none() {
        return Ok((false, false));
    }
    let cycle: Option<(String,)> = sqlx::query_as(
        r#"SELECT id FROM "OrderStockCycle"
           WHERE tenant_id=$1::uuid AND "orderId"=$2 AND status='ACTIVE'
           ORDER BY "createdAt" ASC, id ASC LIMIT 1"#,
    )
    .bind(t)
    .bind(order_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let cycle_id = cycle.map(|r| r.0);
    let im_enabled = inventory_management_enabled(conn, t).await?;

    #[allow(clippy::type_complexity)]
    let items: Vec<(
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        i64,
        bool,
        bool,
        bool,
        Option<String>,
        Option<String>,
        Option<bool>,
    )> = sqlx::query_as(
        r#"SELECT i.id,i."productId",i."variantId",i."comboId",i.quantity::bigint,
             i."isManual",i."managedStockReserved",i."managedStockDeducted",
             p.id,p."availabilityMode"::text,p."manageStock"
           FROM "OrderItem" i
           LEFT JOIN "Product" p ON p.tenant_id=$1::uuid AND p.id=i."productId"
           WHERE i.tenant_id=$1::uuid AND i."orderId"=$2
           ORDER BY i."createdAt" ASC, i.id ASC"#,
    )
    .bind(t)
    .bind(order_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;

    // Cumulative settlement replay from stockReconciled returns.
    let settled_rows: Vec<(Value,)> = sqlx::query_as(
        r#"SELECT items FROM "Return"
           WHERE tenant_id=$1::uuid AND "orderId"=$2 AND "stockReconciled"=true
           ORDER BY "createdAt" ASC, id ASC"#,
    )
    .bind(t)
    .bind(order_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let mut settled: HashMap<(String, String), (i64, i64)> = HashMap::new();
    for (items_json,) in &settled_rows {
        let Some(arr) = items_json.as_array() else {
            continue;
        };
        for p_item in arr {
            let qty = p_item
                .get("quantity")
                .and_then(Value::as_f64)
                .unwrap_or(0.0)
                .floor() as i64;
            let Some(product_id) = p_item.get("productId").and_then(Value::as_str) else {
                continue;
            };
            if qty <= 0 {
                continue;
            }
            let damaged = (p_item
                .get("damagedQuantity")
                .and_then(Value::as_f64)
                .unwrap_or(0.0)
                .floor() as i64)
                .clamp(0, qty);
            let variant = p_item
                .get("variantId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let cur = settled
                .entry((product_id.to_string(), variant))
                .or_insert((0, 0));
            cur.0 += qty - damaged;
            cur.1 += qty;
        }
    }
    let mut take_settled =
        |product_id: &str, variant_id: Option<&str>, claim_qty: i64| -> (i64, i64) {
            let key = (
                product_id.to_string(),
                variant_id.unwrap_or_default().to_string(),
            );
            let Some(cur) = settled.get_mut(&key) else {
                return (0, 0);
            };
            if claim_qty <= 0 {
                return (0, 0);
            }
            let total = claim_qty.min(cur.1);
            let good = total.min(cur.0);
            cur.1 -= total;
            cur.0 -= good;
            (good, total)
        };

    for (
        item_id,
        product_id,
        variant_id,
        combo_id,
        quantity,
        is_manual,
        item_reserved,
        item_deducted,
        prod_id,
        prod_mode,
        prod_manage,
    ) in &items
    {
        if *is_manual || (product_id.is_none() && combo_id.is_none()) {
            continue;
        }
        if combo_id.is_some() {
            #[allow(clippy::type_complexity)]
            let snaps: Vec<(
                String,
                String,
                Option<String>,
                i64,
                bool,
                bool,
                Option<String>,
                Option<String>,
                Option<bool>,
            )> = sqlx::query_as(
                r#"SELECT s.id,s."productId",s."variantId",s."totalQuantity",
                     s."managedStockReserved",s."managedStockDeducted",
                     p.id,p."availabilityMode"::text,p."manageStock"
                   FROM "OrderItemComboComponent" s
                   LEFT JOIN "Product" p
                     ON p.tenant_id=$1::uuid AND p.id=s."productId"
                   WHERE s.tenant_id=$1::uuid AND s."orderItemId"=$2
                   ORDER BY s."createdAt" ASC, s.id ASC"#,
            )
            .bind(t)
            .bind(item_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(db_err)?;
            if snaps.is_empty() {
                // Legacy no-snapshot combo: parent-flag managed restore.
                if let (Some(_), Some(pid)) = (prod_id, product_id) {
                    let legacy_ref = format!("{reference}-legacy-combo");
                    if prod_mode.as_deref() != Some("MANAGED_STOCK")
                        || !prod_manage.unwrap_or(false)
                    {
                        if (*item_deducted || *item_reserved)
                            && claim_flags(conn, t, false, item_id, "both").await?
                        {
                            settle_managed_counters(
                                conn,
                                t,
                                pid,
                                variant_id.as_deref(),
                                *item_deducted,
                                *item_reserved,
                                *quantity,
                                &reference,
                                performed_by,
                            )
                            .await;
                        }
                    } else if *item_deducted {
                        if claim_flags(conn, t, false, item_id, "deducted").await? {
                            operate_managed(
                                conn,
                                t,
                                "add",
                                &ManagedOp {
                                    product_id: pid,
                                    variant_id: variant_id.as_deref(),
                                    qty: *quantity,
                                    reference: &legacy_ref,
                                    performed_by: Some(performed_by.unwrap_or("system")),
                                    ledger_type: Some(if reference_prefix == "cancel" {
                                        "CANCEL_RELEASE"
                                    } else {
                                        "RETURN"
                                    }),
                                    reference_type: None,
                                    reference_id: None,
                                },
                            )
                            .await?;
                        }
                    } else if *item_reserved
                        && claim_flags(conn, t, false, item_id, "reserved").await?
                    {
                        operate_managed(
                            conn,
                            t,
                            "release",
                            &ManagedOp {
                                product_id: pid,
                                variant_id: variant_id.as_deref(),
                                qty: *quantity,
                                reference: &legacy_ref,
                                performed_by: Some(performed_by.unwrap_or("system")),
                                ledger_type: Some("CANCEL_RELEASE"),
                                reference_type: None,
                                reference_id: None,
                            },
                        )
                        .await?;
                    }
                }
                continue;
            }
            for (
                snap_id,
                snap_product,
                snap_variant,
                total_qty,
                snap_reserved,
                snap_deducted,
                snap_prod_id,
                snap_mode,
                snap_manage,
            ) in &snaps
            {
                if snap_prod_id.is_none() {
                    continue;
                }
                let product = OrderProduct {
                    mode: snap_mode.clone(),
                    manage_stock: snap_manage.unwrap_or(false),
                };
                let (good, total) = take_settled(snap_product, snap_variant.as_deref(), *total_qty);
                let effective = (total_qty - total).max(0);
                restore_managed_claim(
                    conn,
                    t,
                    true,
                    snap_id,
                    snap_product,
                    snap_variant.as_deref(),
                    *snap_deducted,
                    *snap_reserved,
                    &product,
                    effective,
                    &reference,
                    reference_prefix,
                    performed_by,
                )
                .await?;
                if let Some(cycle) = &cycle_id
                    && physical_restore_applies(product.mode.as_deref(), im_enabled)
                {
                    restore_physical_for_order(
                        conn,
                        t,
                        true,
                        snap_id,
                        cycle,
                        "COMBO_COMPONENT",
                        &reference,
                        performed_by,
                        good,
                        total,
                        effective,
                    )
                    .await?;
                }
            }
            continue;
        }

        // Standalone item.
        let (Some(_), Some(pid)) = (prod_id, product_id) else {
            continue;
        };
        let product = OrderProduct {
            mode: prod_mode.clone(),
            manage_stock: prod_manage.unwrap_or(false),
        };
        let (good, total) = take_settled(pid, variant_id.as_deref(), *quantity);
        let effective = (quantity - total).max(0);
        restore_managed_claim(
            conn,
            t,
            false,
            item_id,
            pid,
            variant_id.as_deref(),
            *item_deducted,
            *item_reserved,
            &product,
            effective,
            &reference,
            reference_prefix,
            performed_by,
        )
        .await?;
        if let Some(cycle) = &cycle_id
            && physical_restore_applies(product.mode.as_deref(), im_enabled)
        {
            restore_physical_for_order(
                conn,
                t,
                false,
                item_id,
                cycle,
                "ORDER_ITEM",
                &reference,
                performed_by,
                good,
                total,
                effective,
            )
            .await?;
        }
    }

    let mut cycle_terminated = false;
    if let Some(cycle) = &cycle_id {
        let rows: Vec<(String,)> = sqlx::query_as(
            r#"UPDATE "OrderStockCycle" c
               SET status='TERMINATED',"updatedAt"=(now() AT TIME ZONE 'UTC')
               WHERE c.tenant_id=$1::uuid AND c.id=$2 AND c.status='ACTIVE'
               RETURNING c.id"#,
        )
        .bind(t)
        .bind(cycle)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        cycle_terminated = !rows.is_empty();
    }
    Ok((true, cycle_terminated))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn items_shape_guards() {
        let ok = validate_items_shape(&json!([
            {"productId":"p1","variantId":null,"quantity":2,"damagedQuantity":1}
        ]))
        .unwrap();
        assert_eq!(ok[0].quantity, 2);
        assert_eq!(ok[0].damaged_quantity, 1);
        assert!(validate_items_shape(&json!([{"quantity":1}])).is_err());
        assert!(validate_items_shape(&json!([{"productId":"p","quantity":0}])).is_err());
        assert!(
            validate_items_shape(&json!([{"productId":"p","quantity":1,"damagedQuantity":2}]))
                .is_err()
        );
        assert!(
            validate_items_shape(&json!([
                {"productId":"p","quantity":1},{"productId":"p","quantity":1}
            ]))
            .is_err()
        );
        assert!(validate_items_shape(&json!({"x":1})).is_err());
    }

    #[test]
    fn recognition_derivation() {
        let timeline = json!([
            {"status":"Delivered","timestamp":"2026-12-20T10:00:00.000Z"},
            {"status":"Shipping","timestamp":"2026-12-21T10:00:00.000Z"},
            {"status":"Delivered","timestamp":"2026-12-22T10:00:00.000Z"},
            {"status":"Delivered","timestamp":"not-a-date"}
        ]);
        let (first, revenue, source) = derive_recognition(&timeline, Some(123));
        assert_eq!(source, Some("timeline"));
        assert!(first < revenue);
        let (first, revenue, source) = derive_recognition(&json!([]), Some(456));
        assert_eq!(
            (first, revenue, source),
            (None, Some(456), Some("dispatch"))
        );
        let (_, revenue, source) = derive_recognition(&json!([]), None);
        assert_eq!((revenue, source), (None, None));
    }

    #[test]
    fn router_pi_add_matrix() {
        assert!(!router_pi_add(None, true));
        assert!(!router_pi_add(Some("ALWAYS_IN_STOCK"), true));
        assert!(!router_pi_add(Some("MANAGED_STOCK"), false));
        assert!(!router_pi_add(Some("INVENTORY_CONTROLLED"), false));
        assert!(router_pi_add(Some("MANAGED_STOCK"), true));
        assert!(router_pi_add(Some("INVENTORY_CONTROLLED"), true));
    }

    #[test]
    fn customization_detection() {
        assert!(!has_customization(&json!(null)));
        assert!(!has_customization(&json!({"groups":[]})));
        assert!(has_customization(
            &json!({"groups":[{"options":[{"id":"1"}]}]})
        ));
        assert!(has_customization(&json!({"groups":[{"text":" engrave "}]})));
        assert!(!has_customization(&json!({"groups":[{"text":"  "}]})));
    }
}
