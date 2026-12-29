//! Pricing write legs (wave 28 lane 2): add-on CRUD/from-feature,
//! tenant attach family, blocking/pricing override writes,
//! purchase create/cancel, pricing preview. Money integer poisha
//! HALF_UP once per persisted field; Decimal fields bind exact
//! text ::numeric; tenantId binds $n::uuid.

use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{Value, json};
use sqlx::PgConnection;
use std::str::FromStr;

use super::repo;
use crate::error::ApiError;
use crate::rowjson::{
    Col, Kind, db_err, fetch_json, fetch_json_one, money_f64, new_id, num, obj_json, wall_now,
};
use ecomate_core::error::HttpError;

use Kind::{D, M, V};

pub(super) fn some(s: &str) -> Option<String> {
    Some(s.to_string())
}

pub(super) fn bad(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(m))
}

pub(super) fn conflict(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::conflict(m))
}

/// Exact poisha from decimal text, HALF_UP once at 2dp.
pub(super) fn parse_poisha(text: &str) -> Option<i128> {
    let t = text.trim();
    let (neg, rest) = match t.strip_prefix('-') {
        Some(r) => (true, r),
        None => (false, t.strip_prefix('+').unwrap_or(t)),
    };
    let (whole, frac) = match rest.split_once('.') {
        Some((w, f)) => (w, f),
        None => (rest, ""),
    };
    if (whole.is_empty() && frac.is_empty())
        || !whole.bytes().all(|b| b.is_ascii_digit())
        || !frac.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let whole_val: i128 = if whole.is_empty() {
        0
    } else {
        whole.parse().ok()?
    };
    let mut cents: i128 = frac
        .bytes()
        .take(2)
        .fold(0i128, |acc, b| acc * 10 + i128::from(b - b'0'));
    if frac.len() == 1 {
        cents *= 10;
    }
    if frac.len() > 2 && frac.as_bytes()[2] >= b'5' {
        cents += 1;
    }
    let total = whole_val.checked_mul(100)?.checked_add(cents)?;
    Some(if neg { -total } else { total })
}

pub(super) fn fmt_poisha(poisha: i128) -> String {
    let sign = if poisha < 0 { "-" } else { "" };
    let abs = poisha.abs();
    format!("{sign}{}.{:02}", abs / 100, abs % 100)
}

pub(super) fn poisha_number(poisha: i128) -> Value {
    let text = fmt_poisha(poisha);
    let trimmed = text.trim_end_matches('0').trim_end_matches('.');
    serde_json::from_str(trimmed).unwrap_or(Value::Null)
}

/// JSON number/string -> poisha, HALF_UP once. None = invalid.
pub(super) fn money_poisha(v: &Value) -> Option<i128> {
    match v {
        Value::Number(n) => parse_poisha(&n.to_string()),
        Value::String(s) => parse_poisha(s),
        _ => None,
    }
}

/// JSON number/string -> exact Decimal bind text, HALF_UP once at
/// `scale` dp (persisted Decimal fields).
pub(super) fn decimal_text(v: &Value, scale: u32) -> Option<String> {
    let raw = match v {
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.trim().to_string(),
        _ => return None,
    };
    let dec = Decimal::from_str(&raw).ok()?;
    Some(
        dec.round_dp_with_strategy(scale, RoundingStrategy::MidpointAwayFromZero)
            .normalize()
            .to_string(),
    )
}

pub(super) fn decimal_of(v: &Value) -> Option<Decimal> {
    match v {
        Value::Number(n) => Decimal::from_str(&n.to_string()).ok(),
        Value::String(s) => Decimal::from_str(s.trim()).ok(),
        _ => None,
    }
}

pub(super) fn decimal_number(dec: Decimal) -> Value {
    serde_json::from_str(&dec.normalize().to_string()).unwrap_or(Value::Null)
}

/// Normalise interval input: DAILY/WEEKLY fold to CUSTOM days
/// (display_interval inverse). Returns (interval, days).
pub(super) fn normalise_interval(
    raw: &str,
    days: Option<i64>,
) -> Result<(String, Option<i64>), ApiError> {
    match raw.to_uppercase().as_str() {
        "DAILY" => Ok(("CUSTOM".into(), Some(1))),
        "WEEKLY" => Ok(("CUSTOM".into(), Some(7))),
        "MONTHLY" | "YEARLY" | "ONE_TIME" => Ok((raw.to_uppercase(), None)),
        "CUSTOM" => match days {
            Some(d) if (1..=3660).contains(&d) => Ok(("CUSTOM".into(), Some(d))),
            _ => Err(bad("intervalDays must be between 1 and 3660 for CUSTOM")),
        },
        _ => Err(bad(
            "interval must be one of MONTHLY, YEARLY, CUSTOM, ONE_TIME, DAILY, WEEKLY",
        )),
    }
}

pub(super) fn slugify(name: &str) -> String {
    let mut out = String::new();
    let mut last_dash = true;
    for c in name.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash {
            out.push('-');
            last_dash = true;
        }
    }
    out.trim_matches('-').to_string()
}

fn string_array(v: Option<&Value>, field: &str) -> Result<Vec<String>, ApiError> {
    match v {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => {
            let mut out = Vec::new();
            for item in items {
                match item.as_str() {
                    Some(s) if !s.trim().is_empty() => out.push(s.trim().to_string()),
                    _ => return Err(bad(format!("{field} must be an array of strings"))),
                }
            }
            Ok(out)
        }
        Some(_) => Err(bad(format!("{field} must be an array"))),
    }
}

const ADD_ON: &[Col] = &[
    ("id", V),
    ("slug", V),
    ("name", V),
    ("description", V),
    ("price", M),
    ("currency", V),
    ("interval", V),
    ("intervalDays", V),
    ("features", V),
    ("limits", V),
    ("isActive", V),
    ("isPublic", V),
    ("sortOrder", V),
    ("metering", V),
    ("createdAt", D),
    ("updatedAt", D),
];

async fn add_on_view(conn: &mut PgConnection, id: &str) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT ({} || jsonb_build_object('_count', jsonb_build_object('subscriptions', \
         (SELECT count(*) FROM \"SubscriptionAddOn\" sa WHERE sa.\"addOnId\" = a.id)))) \
         FROM \"AddOn\" a WHERE a.id = $1 LIMIT 1",
        obj_json("a.", ADD_ON)
    );
    let mut row = fetch_json_one(conn, &sql, &[some(id)]).await?;
    if let Some(row) = row.as_mut() {
        let price = money_f64(&row["price"]);
        let attached = row["_count"]["subscriptions"].clone();
        if let Some(obj) = row.as_object_mut() {
            obj.insert("price".into(), num(price));
            obj.insert("attachedCount".into(), attached);
        }
    }
    Ok(row)
}

struct AddOnFields {
    slug: String,
    name: String,
    description: Option<String>,
    price_poisha: i128,
    currency: String,
    interval: String,
    interval_days: Option<i64>,
    features: Vec<String>,
    limits: Value,
    is_active: bool,
    is_public: bool,
    sort_order: i64,
    metering: Value,
}

fn parse_add_on(body: &Value, require_name: bool) -> Result<AddOnFields, ApiError> {
    let name = body["name"].as_str().unwrap_or_default().trim().to_string();
    if require_name && name.is_empty() {
        return Err(bad("name is required"));
    }
    if name.chars().count() > 200 {
        return Err(bad("name must be shorter than or equal to 200 characters"));
    }
    let slug_raw = body["slug"].as_str().unwrap_or_default().trim().to_string();
    let slug = if slug_raw.is_empty() {
        slugify(&name)
    } else {
        slugify(&slug_raw)
    };
    if require_name && slug.is_empty() {
        return Err(bad("slug is required"));
    }
    let price_poisha = match body.get("price") {
        None | Some(Value::Null) => 0,
        Some(v) => money_poisha(v)
            .filter(|p| *p >= 0)
            .ok_or_else(|| bad("price must be a non-negative number"))?,
    };
    let currency = body["currency"]
        .as_str()
        .unwrap_or("BDT")
        .trim()
        .to_uppercase();
    if currency.len() != 3 || !currency.bytes().all(|b| b.is_ascii_alphabetic()) {
        return Err(bad("currency must be a 3-letter code"));
    }
    let (interval, interval_days) = normalise_interval(
        body["interval"].as_str().unwrap_or("MONTHLY"),
        body["intervalDays"].as_i64(),
    )?;
    let features = string_array(body.get("features"), "features")?;
    crate::plans::catalogue::validate_grant_features(&features, "Add-on features").map_err(bad)?;
    let limits = match body.get("limits") {
        None | Some(Value::Null) => json!({}),
        Some(v) if v.is_object() => v.clone(),
        Some(_) => return Err(bad("limits must be an object")),
    };
    let metering = match body.get("metering") {
        None | Some(Value::Null) => Value::Null,
        Some(v) if v.is_object() => v.clone(),
        Some(_) => return Err(bad("metering must be an object")),
    };
    Ok(AddOnFields {
        slug,
        name,
        description: body["description"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        price_poisha,
        currency,
        interval,
        interval_days,
        features,
        limits,
        is_active: body["isActive"].as_bool().unwrap_or(true),
        is_public: body["isPublic"].as_bool().unwrap_or(false),
        sort_order: body["sortOrder"].as_i64().unwrap_or(0),
        metering,
    })
}

async fn insert_add_on(conn: &mut PgConnection, fields: &AddOnFields) -> Result<Value, ApiError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1))")
        .bind(format!("add-on-slug:{}", fields.slug))
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    let existing = fetch_json_one(
        conn,
        "SELECT to_jsonb(id) FROM \"AddOn\" WHERE slug = $1 LIMIT 1",
        &[some(&fields.slug)],
    )
    .await?;
    if existing.is_some() {
        return Err(conflict("An add-on with this slug already exists"));
    }
    let id = new_id();
    let now = wall_now();
    sqlx::query(
        "INSERT INTO \"AddOn\" (\"id\", \"slug\", \"name\", \"description\", \"price\", \
         \"currency\", \"interval\", \"intervalDays\", \"features\", \"limits\", \
         \"isActive\", \"isPublic\", \"sortOrder\", \"metering\", \
         \"createdAt\", \"updatedAt\") VALUES \
         ($1, $2, $3, $4, $5::numeric, $6, $7::\"BillingInterval\", $8::int, \
         $9::jsonb, $10::jsonb, $11, $12, $13::int, $14::jsonb, \
         $15::timestamp, $15::timestamp)",
    )
    .bind(&id)
    .bind(&fields.slug)
    .bind(&fields.name)
    .bind(fields.description.as_deref())
    .bind(fmt_poisha(fields.price_poisha))
    .bind(&fields.currency)
    .bind(&fields.interval)
    .bind(fields.interval_days.map(|d| d.to_string()))
    .bind(json!(fields.features).to_string())
    .bind(fields.limits.to_string())
    .bind(fields.is_active)
    .bind(fields.is_public)
    .bind(fields.sort_order.to_string())
    .bind(if fields.metering.is_null() {
        None
    } else {
        Some(fields.metering.to_string())
    })
    .bind(&now)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    add_on_view(conn, &id)
        .await?
        .ok_or_else(|| ApiError(HttpError::internal()))
}

/// POST /api/add-ons
pub async fn create_add_on(conn: &mut PgConnection, body: &Value) -> Result<Value, ApiError> {
    let fields = parse_add_on(body, true)?;
    insert_add_on(conn, &fields).await
}

/// POST /api/add-ons/from-feature — catalogue feature as add-on.
pub async fn add_on_from_feature(conn: &mut PgConnection, body: &Value) -> Result<Value, ApiError> {
    let key = body["featureKey"]
        .as_str()
        .or_else(|| body["key"].as_str())
        .unwrap_or_default()
        .trim()
        .to_string();
    if key.is_empty()
        || key.len() > 64
        || !key
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
    {
        return Err(bad("featureKey must be a lowercase feature key"));
    }
    let mut merged = body.clone();
    if let Some(obj) = merged.as_object_mut() {
        obj.entry("name".to_string()).or_insert_with(|| {
            json!(
                key.split('_')
                    .map(|w| {
                        let mut chars = w.chars();
                        match chars.next() {
                            Some(first) => {
                                first.to_uppercase().collect::<String>() + chars.as_str()
                            }
                            None => String::new(),
                        }
                    })
                    .collect::<Vec<_>>()
                    .join(" ")
            )
        });
        obj.entry("slug".to_string())
            .or_insert_with(|| json!(slugify(&key)));
        obj.insert("features".into(), json!([key]));
    }
    let fields = parse_add_on(&merged, true)?;
    insert_add_on(conn, &fields).await
}

/// PATCH /api/add-ons/{id} — partial update, slug stays unique.
pub async fn update_add_on(
    conn: &mut PgConnection,
    id: &str,
    body: &Value,
) -> Result<Value, ApiError> {
    let existing = add_on_view(conn, id)
        .await?
        .ok_or_else(|| ApiError::not_found("Add-on"))?;
    let mut sets: Vec<String> = Vec::new();
    let mut binds: Vec<Option<String>> = Vec::new();
    let push = |sets: &mut Vec<String>,
                binds: &mut Vec<Option<String>>,
                col: &str,
                cast: &str,
                value: Option<String>| {
        binds.push(value);
        sets.push(format!("\"{col}\" = ${}{cast}", binds.len()));
    };
    if let Some(v) = body.get("name") {
        let name = v.as_str().unwrap_or_default().trim();
        if name.is_empty() {
            return Err(bad("name is required"));
        }
        push(&mut sets, &mut binds, "name", "", some(name));
    }
    if let Some(v) = body.get("slug") {
        let slug = slugify(v.as_str().unwrap_or_default());
        if slug.is_empty() {
            return Err(bad("slug is required"));
        }
        if slug != existing["slug"].as_str().unwrap_or_default() {
            let clash = fetch_json_one(
                conn,
                "SELECT to_jsonb(id) FROM \"AddOn\" WHERE slug = $1 AND id <> $2 LIMIT 1",
                &[some(&slug), some(id)],
            )
            .await?;
            if clash.is_some() {
                return Err(conflict("An add-on with this slug already exists"));
            }
        }
        push(&mut sets, &mut binds, "slug", "", some(&slug));
    }
    if let Some(v) = body.get("description") {
        let value = v
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        push(&mut sets, &mut binds, "description", "", value);
    }
    if let Some(v) = body.get("price") {
        let poisha = money_poisha(v)
            .filter(|p| *p >= 0)
            .ok_or_else(|| bad("price must be a non-negative number"))?;
        push(
            &mut sets,
            &mut binds,
            "price",
            "::numeric",
            some(&fmt_poisha(poisha)),
        );
    }
    if let Some(v) = body.get("currency") {
        let currency = v.as_str().unwrap_or_default().trim().to_uppercase();
        if currency.len() != 3 || !currency.bytes().all(|b| b.is_ascii_alphabetic()) {
            return Err(bad("currency must be a 3-letter code"));
        }
        push(&mut sets, &mut binds, "currency", "", some(&currency));
    }
    if body.get("interval").is_some() || body.get("intervalDays").is_some() {
        let raw = body["interval"]
            .as_str()
            .unwrap_or_else(|| existing["interval"].as_str().unwrap_or("MONTHLY"));
        let days = body["intervalDays"]
            .as_i64()
            .or_else(|| existing["intervalDays"].as_i64());
        let (interval, interval_days) = normalise_interval(raw, days)?;
        push(
            &mut sets,
            &mut binds,
            "interval",
            "::\"BillingInterval\"",
            some(&interval),
        );
        push(
            &mut sets,
            &mut binds,
            "intervalDays",
            "::int",
            interval_days.map(|d| d.to_string()),
        );
    }
    if let Some(v) = body.get("features") {
        let features = string_array(Some(v), "features")?;
        crate::plans::catalogue::validate_grant_features(&features, "Add-on features")
            .map_err(bad)?;
        push(
            &mut sets,
            &mut binds,
            "features",
            "::jsonb",
            some(&json!(features).to_string()),
        );
    }
    if let Some(v) = body.get("limits") {
        if !v.is_object() && !v.is_null() {
            return Err(bad("limits must be an object"));
        }
        push(
            &mut sets,
            &mut binds,
            "limits",
            "::jsonb",
            some(&if v.is_null() { json!({}) } else { v.clone() }.to_string()),
        );
    }
    if let Some(v) = body.get("metering") {
        if !v.is_object() && !v.is_null() {
            return Err(bad("metering must be an object"));
        }
        push(
            &mut sets,
            &mut binds,
            "metering",
            "::jsonb",
            if v.is_null() {
                None
            } else {
                some(&v.to_string())
            },
        );
    }
    for (field, col) in [("isActive", "isActive"), ("isPublic", "isPublic")] {
        if let Some(v) = body.get(field) {
            let value = v
                .as_bool()
                .ok_or_else(|| bad(format!("{field} must be a boolean")))?;
            push(
                &mut sets,
                &mut binds,
                col,
                "::bool",
                some(&value.to_string()),
            );
        }
    }
    if let Some(v) = body.get("sortOrder") {
        let value = v
            .as_i64()
            .ok_or_else(|| bad("sortOrder must be an integer"))?;
        push(
            &mut sets,
            &mut binds,
            "sortOrder",
            "::int",
            some(&value.to_string()),
        );
    }
    if sets.is_empty() {
        return Ok(existing);
    }
    binds.push(some(&wall_now()));
    sets.push(format!("\"updatedAt\" = ${}::timestamp", binds.len()));
    binds.push(some(id));
    let sql = format!(
        "UPDATE \"AddOn\" SET {} WHERE id = ${} RETURNING to_jsonb(id)",
        sets.join(", "),
        binds.len()
    );
    let updated = fetch_json_one(conn, &sql, &binds).await?;
    if updated.is_none() {
        return Err(ApiError::not_found("Add-on"));
    }
    add_on_view(conn, id)
        .await?
        .ok_or_else(|| ApiError::not_found("Add-on"))
}

/// POST /api/add-ons/{id}/archive — deactivate (attachments kept).
pub async fn archive_add_on(conn: &mut PgConnection, id: &str) -> Result<Value, ApiError> {
    let updated = fetch_json_one(
        conn,
        "UPDATE \"AddOn\" SET \"isActive\" = false, \"updatedAt\" = $1::timestamp \
         WHERE id = $2 RETURNING to_jsonb(id)",
        &[some(&wall_now()), some(id)],
    )
    .await?;
    if updated.is_none() {
        return Err(ApiError::not_found("Add-on"));
    }
    add_on_view(conn, id)
        .await?
        .ok_or_else(|| ApiError::not_found("Add-on"))
}

async fn tenant_subscription(conn: &mut PgConnection, tenant_id: &str) -> Result<String, ApiError> {
    let tenant = fetch_json_one(
        conn,
        "SELECT to_jsonb(id) FROM \"Tenant\" WHERE id::text = $1::text LIMIT 1",
        &[some(tenant_id)],
    )
    .await?;
    if tenant.is_none() {
        return Err(ApiError::not_found("Tenant"));
    }
    let sub = fetch_json_one(
        conn,
        "SELECT to_jsonb(id) FROM \"Subscription\" WHERE \"tenantId\"::text = $1::text \
         ORDER BY \"createdAt\" ASC LIMIT 1 FOR UPDATE",
        &[some(tenant_id)],
    )
    .await?;
    match sub.as_ref().and_then(Value::as_str) {
        Some(id) => Ok(id.to_string()),
        None => Err(bad("This tenant has no subscription")),
    }
}

async fn attached_row(
    conn: &mut PgConnection,
    tenant_id: &str,
    add_on_id: &str,
) -> Result<Value, ApiError> {
    let rows = repo::list_attached(conn, tenant_id)
        .await?
        .ok_or_else(|| ApiError::not_found("Tenant"))?;
    rows.into_iter()
        .find(|r| r["addOnId"].as_str() == Some(add_on_id))
        .ok_or_else(|| ApiError::not_found("Attached add-on"))
}

#[allow(clippy::type_complexity)]
fn override_fields(
    body: &Value,
) -> Result<(Option<String>, Option<String>, Option<String>, Value), ApiError> {
    let price = match body.get("priceOverride").or_else(|| body.get("price")) {
        None | Some(Value::Null) => None,
        Some(v) => Some(fmt_poisha(
            money_poisha(v)
                .filter(|p| *p >= 0)
                .ok_or_else(|| bad("price must be a non-negative number"))?,
        )),
    };
    let (interval, days) = match body
        .get("intervalOverride")
        .or_else(|| body.get("interval"))
        .and_then(Value::as_str)
    {
        None => (None, None),
        Some(raw) => {
            let days_in = body
                .get("intervalDaysOverride")
                .or_else(|| body.get("intervalDays"))
                .and_then(Value::as_i64);
            let (interval, days) = normalise_interval(raw, days_in)?;
            (Some(interval), days.map(|d| d.to_string()))
        }
    };
    let metering = match body
        .get("meteringOverride")
        .or_else(|| body.get("metering"))
    {
        None | Some(Value::Null) => Value::Null,
        Some(v) if v.is_object() => v.clone(),
        Some(_) => return Err(bad("metering must be an object")),
    };
    Ok((price, interval, days, metering))
}

/// POST /api/tenants/{id}/add-ons/{addOnId}/attach
pub async fn attach_add_on(
    conn: &mut PgConnection,
    tenant_id: &str,
    add_on_id: &str,
    body: &Value,
) -> Result<Value, ApiError> {
    let add_on = add_on_view(conn, add_on_id)
        .await?
        .ok_or_else(|| ApiError::not_found("Add-on"))?;
    if add_on["isActive"].as_bool() != Some(true) {
        return Err(bad("This add-on is archived"));
    }
    let subscription_id = tenant_subscription(conn, tenant_id).await?;
    let quantity = body["quantity"].as_i64().unwrap_or(1);
    if !(1..=1000).contains(&quantity) {
        return Err(bad("quantity must be between 1 and 1000"));
    }
    let existing = fetch_json_one(
        conn,
        "SELECT to_jsonb(id) FROM \"SubscriptionAddOn\" \
         WHERE \"subscriptionId\" = $1 AND \"addOnId\" = $2 \
         AND \"endedAt\" IS NULL LIMIT 1",
        &[some(&subscription_id), some(add_on_id)],
    )
    .await?;
    if existing.is_some() {
        return Err(conflict("This add-on is already attached to the tenant"));
    }
    let (price, interval, days, metering) = override_fields(body)?;
    let started_at = match body["startedAt"].as_str() {
        Some(raw) => raw.trim_end_matches('Z').to_string(),
        None => wall_now(),
    };
    let trial_granted = body["trialGranted"].as_bool().unwrap_or(false);
    let confirmed_at = if body["confirm"].as_bool() == Some(true) {
        Some(wall_now())
    } else {
        body["confirmedAt"]
            .as_str()
            .map(|raw| raw.trim_end_matches('Z').to_string())
    };
    sqlx::query(
        "INSERT INTO \"SubscriptionAddOn\" (\"id\", \"subscriptionId\", \"addOnId\", \
         \"startedAt\", \"endedAt\", \"trialGranted\", \"quantity\", \"confirmedAt\", \
         \"priceOverride\", \"intervalOverride\", \"intervalDaysOverride\", \
         \"meteringOverride\") VALUES \
         ($1, $2, $3, $4::timestamp, NULL, $5, $6::int, $7::timestamp, \
         $8::numeric, $9::\"BillingInterval\", $10::int, $11::jsonb)",
    )
    .bind(new_id())
    .bind(&subscription_id)
    .bind(add_on_id)
    .bind(&started_at)
    .bind(trial_granted)
    .bind(quantity.to_string())
    .bind(confirmed_at.as_deref())
    .bind(price.as_deref())
    .bind(interval.as_deref())
    .bind(days.as_deref())
    .bind(if metering.is_null() {
        None
    } else {
        Some(metering.to_string())
    })
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    attached_row(conn, tenant_id, add_on_id).await
}

/// DELETE /api/tenants/{id}/add-ons/{addOnId} — end the attachment
/// exactly once (conditional claim).
pub async fn detach_add_on(
    conn: &mut PgConnection,
    tenant_id: &str,
    add_on_id: &str,
) -> Result<Value, ApiError> {
    let subscription_id = tenant_subscription(conn, tenant_id).await?;
    let claimed = fetch_json_one(
        conn,
        "UPDATE \"SubscriptionAddOn\" SET \"endedAt\" = $1::timestamp \
         WHERE \"subscriptionId\" = $2 AND \"addOnId\" = $3 \
         AND \"endedAt\" IS NULL RETURNING to_jsonb(id)",
        &[some(&wall_now()), some(&subscription_id), some(add_on_id)],
    )
    .await?;
    if claimed.is_none() {
        let ever = fetch_json_one(
            conn,
            "SELECT to_jsonb(id) FROM \"SubscriptionAddOn\" \
             WHERE \"subscriptionId\" = $1 AND \"addOnId\" = $2 LIMIT 1",
            &[some(&subscription_id), some(add_on_id)],
        )
        .await?;
        return Err(if ever.is_some() {
            conflict("This add-on is already detached")
        } else {
            ApiError::not_found("Attached add-on")
        });
    }
    attached_row(conn, tenant_id, add_on_id).await
}

/// POST /api/tenants/{id}/add-ons/{addOnId}/confirm — idempotent
/// confirm claim on the open attachment.
pub async fn confirm_add_on(
    conn: &mut PgConnection,
    tenant_id: &str,
    add_on_id: &str,
) -> Result<Value, ApiError> {
    let subscription_id = tenant_subscription(conn, tenant_id).await?;
    let claimed = fetch_json_one(
        conn,
        "UPDATE \"SubscriptionAddOn\" SET \"confirmedAt\" = $1::timestamp \
         WHERE \"subscriptionId\" = $2 AND \"addOnId\" = $3 \
         AND \"endedAt\" IS NULL AND \"confirmedAt\" IS NULL \
         RETURNING to_jsonb(id)",
        &[some(&wall_now()), some(&subscription_id), some(add_on_id)],
    )
    .await?;
    if claimed.is_none() {
        let open = fetch_json_one(
            conn,
            "SELECT to_jsonb(id) FROM \"SubscriptionAddOn\" \
             WHERE \"subscriptionId\" = $1 AND \"addOnId\" = $2 \
             AND \"endedAt\" IS NULL LIMIT 1",
            &[some(&subscription_id), some(add_on_id)],
        )
        .await?;
        if open.is_none() {
            return Err(ApiError::not_found("Attached add-on"));
        }
        // Already confirmed: idempotent success.
    }
    attached_row(conn, tenant_id, add_on_id).await
}

/// PATCH /api/tenants/{id}/add-ons/{addOnId}/pricing — tenant
/// pricing override on the open attachment (null clears a field).
pub async fn patch_attached_pricing(
    conn: &mut PgConnection,
    tenant_id: &str,
    add_on_id: &str,
    body: &Value,
) -> Result<Value, ApiError> {
    let subscription_id = tenant_subscription(conn, tenant_id).await?;
    let mut sets: Vec<String> = Vec::new();
    let mut binds: Vec<Option<String>> = Vec::new();
    if body.get("price").is_some() || body.get("priceOverride").is_some() {
        let raw = body.get("priceOverride").or_else(|| body.get("price"));
        let value = match raw {
            Some(Value::Null) | None => None,
            Some(v) => Some(fmt_poisha(
                money_poisha(v)
                    .filter(|p| *p >= 0)
                    .ok_or_else(|| bad("price must be a non-negative number"))?,
            )),
        };
        binds.push(value);
        sets.push(format!("\"priceOverride\" = ${}::numeric", binds.len()));
    }
    if body.get("interval").is_some()
        || body.get("intervalOverride").is_some()
        || body.get("intervalDays").is_some()
        || body.get("intervalDaysOverride").is_some()
    {
        let raw = body
            .get("intervalOverride")
            .or_else(|| body.get("interval"));
        let (interval, days) = match raw {
            Some(Value::Null) | None => (None, None),
            Some(v) => {
                let days_in = body
                    .get("intervalDaysOverride")
                    .or_else(|| body.get("intervalDays"))
                    .and_then(Value::as_i64);
                let (interval, days) = normalise_interval(v.as_str().unwrap_or_default(), days_in)?;
                (Some(interval), days.map(|d| d.to_string()))
            }
        };
        binds.push(interval);
        sets.push(format!(
            "\"intervalOverride\" = ${}::\"BillingInterval\"",
            binds.len()
        ));
        binds.push(days);
        sets.push(format!("\"intervalDaysOverride\" = ${}::int", binds.len()));
    }
    if body.get("metering").is_some() || body.get("meteringOverride").is_some() {
        let raw = body
            .get("meteringOverride")
            .or_else(|| body.get("metering"));
        let value = match raw {
            Some(Value::Null) | None => None,
            Some(v) if v.is_object() => Some(v.to_string()),
            Some(_) => return Err(bad("metering must be an object")),
        };
        binds.push(value);
        sets.push(format!("\"meteringOverride\" = ${}::jsonb", binds.len()));
    }
    if body.get("quantity").is_some() {
        let quantity = body["quantity"]
            .as_i64()
            .filter(|q| (1..=1000).contains(q))
            .ok_or_else(|| bad("quantity must be between 1 and 1000"))?;
        binds.push(some(&quantity.to_string()));
        sets.push(format!("\"quantity\" = ${}::int", binds.len()));
    }
    if sets.is_empty() {
        return attached_row(conn, tenant_id, add_on_id).await;
    }
    binds.push(some(&subscription_id));
    let sub_idx = binds.len();
    binds.push(some(add_on_id));
    let sql = format!(
        "UPDATE \"SubscriptionAddOn\" SET {} \
         WHERE \"subscriptionId\" = ${sub_idx} AND \"addOnId\" = ${} \
         AND \"endedAt\" IS NULL RETURNING to_jsonb(id)",
        sets.join(", "),
        binds.len()
    );
    let updated = fetch_json_one(conn, &sql, &binds).await?;
    if updated.is_none() {
        return Err(ApiError::not_found("Attached add-on"));
    }
    attached_row(conn, tenant_id, add_on_id).await
}

/// Areas that can never be blocked (Node blocking R-4 sanitize).
const FORBIDDEN_BLOCKED_AREAS: &[&str] = &["orders", "storefront_checkout"];

/// PUT /api/tenants/{id}/blocking-override
pub async fn put_blocking_override(
    conn: &mut PgConnection,
    tenant_id: &str,
    actor_id: &str,
    body: &Value,
) -> Result<Value, ApiError> {
    let tenant = fetch_json_one(
        conn,
        "SELECT to_jsonb(id) FROM \"Tenant\" WHERE id::text = $1::text LIMIT 1",
        &[some(tenant_id)],
    )
    .await?;
    if tenant.is_none() {
        return Err(ApiError::not_found("Tenant"));
    }
    let mode = body["mode"].as_str().unwrap_or("grace_then_block");
    if !["grace_then_block", "block_immediately"].contains(&mode) {
        return Err(bad(
            "mode must be one of grace_then_block, block_immediately",
        ));
    }
    let mut areas: Vec<String> = Vec::new();
    for area in string_array(body.get("blockedAreas"), "blockedAreas")? {
        if FORBIDDEN_BLOCKED_AREAS.contains(&area.as_str()) {
            continue;
        }
        if !areas.contains(&area) {
            areas.push(area);
        }
    }
    let note = body["note"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let now = wall_now();
    sqlx::query(
        "INSERT INTO \"TenantBlockingOverride\" (\"tenantId\", \"mode\", \
         \"blockedAreas\", \"note\", \"createdBy\", \"updatedBy\", \
         \"createdAt\", \"updatedAt\") VALUES \
         ($1::uuid, $2, $3, $4, $5, $5, $6::timestamp, $6::timestamp) \
         ON CONFLICT (\"tenantId\") DO UPDATE SET \
           mode = EXCLUDED.mode, \"blockedAreas\" = EXCLUDED.\"blockedAreas\", \
           note = EXCLUDED.note, \"updatedBy\" = EXCLUDED.\"updatedBy\", \
           \"updatedAt\" = EXCLUDED.\"updatedAt\"",
    )
    .bind(tenant_id)
    .bind(mode)
    .bind(&areas)
    .bind(note.as_deref())
    .bind(actor_id)
    .bind(&now)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    let row = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('tenantId', \"tenantId\"::text, 'mode', mode, \
           'blockedAreas', coalesce(to_jsonb(\"blockedAreas\"), '[]'::jsonb), \
           'note', note, 'createdBy', \"createdBy\", 'updatedBy', \"updatedBy\", \
           'createdAt', to_char(\"createdAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
           'updatedAt', to_char(\"updatedAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) \
         FROM \"TenantBlockingOverride\" WHERE \"tenantId\"::text = $1::text LIMIT 1",
        &[some(tenant_id)],
    )
    .await?
    .ok_or_else(|| ApiError(HttpError::internal()))?;
    Ok(json!({ "tenantId": tenant_id, "override": row }))
}

/// DELETE /api/tenants/{id}/blocking-override
pub async fn delete_blocking_override(
    conn: &mut PgConnection,
    tenant_id: &str,
) -> Result<Value, ApiError> {
    let tenant = fetch_json_one(
        conn,
        "SELECT to_jsonb(id) FROM \"Tenant\" WHERE id::text = $1::text LIMIT 1",
        &[some(tenant_id)],
    )
    .await?;
    if tenant.is_none() {
        return Err(ApiError::not_found("Tenant"));
    }
    let deleted = fetch_json_one(
        conn,
        "DELETE FROM \"TenantBlockingOverride\" WHERE \"tenantId\"::text = $1::text \
         RETURNING to_jsonb(\"tenantId\"::text)",
        &[some(tenant_id)],
    )
    .await?;
    if deleted.is_none() {
        return Err(ApiError::not_found("Blocking override"));
    }
    Ok(json!({ "tenantId": tenant_id, "deleted": true }))
}

fn override_key_ok(key: &str) -> bool {
    if ["per_order_rate", "minimum_monthly", "base_fee"].contains(&key) {
        return true;
    }
    match key.strip_prefix("feature:") {
        Some(feature) => crate::plans::catalogue::FEATURE_KEYS.contains(&feature),
        None => false,
    }
}

/// POST /api/tenants/{id}/pricing-overrides — upsert one override.
pub async fn put_pricing_override(
    conn: &mut PgConnection,
    tenant_id: &str,
    actor_id: &str,
    body: &Value,
) -> Result<Value, ApiError> {
    let tenant = fetch_json_one(
        conn,
        "SELECT to_jsonb(id) FROM \"Tenant\" WHERE id::text = $1::text LIMIT 1",
        &[some(tenant_id)],
    )
    .await?;
    if tenant.is_none() {
        return Err(ApiError::not_found("Tenant"));
    }
    let key = body["key"].as_str().unwrap_or_default().trim().to_string();
    if !override_key_ok(&key) {
        return Err(bad(
            "key must be per_order_rate, minimum_monthly, base_fee or feature:<key>",
        ));
    }
    let raw = body.get("value").ok_or_else(|| bad("value is required"))?;
    let value_text = decimal_text(raw, 4)
        .filter(|t| !t.starts_with('-'))
        .ok_or_else(|| bad("value must be a non-negative number"))?;
    let note = body["note"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let now = wall_now();
    let row = fetch_json_one(
        conn,
        "INSERT INTO \"TenantPricingOverride\" (\"id\", \"tenantId\", \"key\", \"value\", \
           \"note\", \"createdBy\", \"updatedBy\", \"createdAt\", \"updatedAt\") VALUES \
           ($1, $2::uuid, $3, $4::numeric, $5, $6, $6, $7::timestamp, $7::timestamp) \
         ON CONFLICT (\"tenantId\", \"key\") DO UPDATE SET \
           value = EXCLUDED.value, note = EXCLUDED.note, \
           \"updatedBy\" = EXCLUDED.\"updatedBy\", \
           \"updatedAt\" = EXCLUDED.\"updatedAt\" \
         RETURNING jsonb_build_object('key', key, 'value', value::text, \
           'note', note, 'createdBy', \"createdBy\", 'updatedBy', \"updatedBy\", \
           'updatedAt', to_char(\"updatedAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))",
        &[
            some(&new_id()),
            some(tenant_id),
            some(&key),
            some(&value_text),
            note.clone(),
            some(actor_id),
            some(&now),
        ],
    )
    .await?
    .ok_or_else(|| ApiError(HttpError::internal()))?;
    let mut out = row;
    let value_number = num(money_f64(&out["value"]));
    if let Some(obj) = out.as_object_mut() {
        obj.insert("value".into(), value_number);
        obj.insert("tenantId".into(), json!(tenant_id));
    }
    Ok(out)
}

/// DELETE /api/tenants/{id}/pricing-overrides/{key}
pub async fn delete_pricing_override(
    conn: &mut PgConnection,
    tenant_id: &str,
    key: &str,
) -> Result<Value, ApiError> {
    let tenant = fetch_json_one(
        conn,
        "SELECT to_jsonb(id) FROM \"Tenant\" WHERE id::text = $1::text LIMIT 1",
        &[some(tenant_id)],
    )
    .await?;
    if tenant.is_none() {
        return Err(ApiError::not_found("Tenant"));
    }
    let deleted = fetch_json_one(
        conn,
        "DELETE FROM \"TenantPricingOverride\" \
         WHERE \"tenantId\"::text = $1::text AND key = $2 RETURNING to_jsonb(key)",
        &[some(tenant_id), some(key)],
    )
    .await?;
    if deleted.is_none() {
        return Err(ApiError::not_found("Pricing override"));
    }
    Ok(json!({ "tenantId": tenant_id, "key": key, "deleted": true }))
}

async fn purchase_row(
    conn: &mut PgConnection,
    tenant_id: &str,
    purchase_id: &str,
) -> Result<Value, ApiError> {
    let rows = repo::list_purchases(conn, tenant_id, None)
        .await?
        .ok_or_else(|| ApiError::not_found("Tenant"))?;
    rows.into_iter()
        .find(|r| r["id"].as_str() == Some(purchase_id))
        .ok_or_else(|| ApiError::not_found("Purchase"))
}

/// Apply a paid purchase effect exactly once (PENDING/PAID claim):
/// LIMIT_INCREASE / RATE_TIER / FEATURE_UNLOCK (paid-leg parity).
async fn apply_purchase_effect(conn: &mut PgConnection, purchase_id: &str) -> Result<(), ApiError> {
    let purchase = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('tenantId', \"tenantId\"::text, \
           'subscriptionId', \"subscriptionId\", 'type', type::text, \
           'feeKey', \"feeKey\", 'effect', effect, 'status', status::text) \
         FROM \"TenantPurchase\" WHERE id = $1 LIMIT 1",
        &[some(purchase_id)],
    )
    .await?
    .ok_or_else(|| ApiError::not_found("Purchase"))?;
    if !matches!(purchase["status"].as_str(), Some("PENDING" | "PAID")) {
        return Ok(());
    }
    let now = wall_now();
    let claimed = fetch_json_one(
        conn,
        "UPDATE \"TenantPurchase\" SET status = 'APPLIED'::\"PurchaseStatus\", \
         \"appliedAt\" = $1::timestamp, \"updatedAt\" = $1::timestamp \
         WHERE id = $2 AND status IN \
           ('PENDING'::\"PurchaseStatus\", 'PAID'::\"PurchaseStatus\") \
         RETURNING to_jsonb(id)",
        &[some(&now), some(purchase_id)],
    )
    .await?;
    if claimed.is_none() {
        return Ok(());
    }
    let tenant_id = purchase["tenantId"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let subscription_id = purchase["subscriptionId"].as_str().map(str::to_string);
    let effect = purchase["effect"].clone();
    let note = format!(
        "one-time purchase {}",
        purchase["feeKey"].as_str().unwrap_or_default()
    );
    match purchase["type"].as_str() {
        Some("LIMIT_INCREASE") => {
            if let (Some(sub_id), Some(limits)) =
                (subscription_id.as_deref(), effect["limits"].as_object())
            {
                let plan = fetch_json_one(
                    conn,
                    "SELECT jsonb_build_object('limits', pv.limits) \
                     FROM \"Subscription\" s \
                     JOIN \"PlanVersion\" pv ON pv.id = s.\"planVersionId\" \
                     WHERE s.id = $1 LIMIT 1",
                    &[some(sub_id)],
                )
                .await?;
                let plan_limits = plan
                    .as_ref()
                    .map(|p| p["limits"].clone())
                    .unwrap_or_else(|| json!({}));
                for (key, delta_raw) in limits {
                    let Some(delta) = delta_raw.as_i64().filter(|d| *d > 0) else {
                        continue;
                    };
                    let existing = fetch_json_one(
                        conn,
                        "SELECT jsonb_build_object('value', value) \
                         FROM \"TenantLimitOverride\" \
                         WHERE \"tenantId\"::text = $1::text AND key = $2 LIMIT 1",
                        &[some(&tenant_id), some(key)],
                    )
                    .await?;
                    let effective = match &existing {
                        Some(row) => row["value"].as_i64(),
                        None => plan_limits[key]
                            .as_f64()
                            .filter(|v| v.is_finite())
                            .map(|v| v.floor() as i64),
                    };
                    let Some(effective) = effective else { continue };
                    fetch_json_one(
                        conn,
                        "INSERT INTO \"TenantLimitOverride\" (\"id\", \"tenantId\", \
                           \"key\", \"value\", \"note\", \"createdAt\", \"updatedAt\") \
                         VALUES ($1, $2::uuid, $3, $4::bigint, $5, \
                           $6::timestamp, $6::timestamp) \
                         ON CONFLICT (\"tenantId\", \"key\") DO UPDATE SET \
                           value = EXCLUDED.value, note = EXCLUDED.note, \
                           \"updatedAt\" = EXCLUDED.\"updatedAt\" \
                         RETURNING to_jsonb(id)",
                        &[
                            some(&new_id()),
                            some(&tenant_id),
                            some(key),
                            some(&(effective + delta).to_string()),
                            some(&note),
                            some(&wall_now()),
                        ],
                    )
                    .await?;
                }
            }
        }
        Some("RATE_TIER") => {
            if let Some(rate) = effect.get("perOrderRate")
                && let Some(rate_text) = decimal_text(rate, 4).filter(|t| !t.starts_with('-'))
            {
                fetch_json_one(
                    conn,
                    "INSERT INTO \"TenantPricingOverride\" (\"id\", \"tenantId\", \
                           \"key\", \"value\", \"note\", \"createdAt\", \"updatedAt\") \
                         VALUES ($1, $2::uuid, 'per_order_rate', $3::numeric, $4, \
                           $5::timestamp, $5::timestamp) \
                         ON CONFLICT (\"tenantId\", \"key\") DO UPDATE SET \
                           value = EXCLUDED.value, note = EXCLUDED.note, \
                           \"updatedAt\" = EXCLUDED.\"updatedAt\" \
                         RETURNING to_jsonb(id)",
                    &[
                        some(&new_id()),
                        some(&tenant_id),
                        some(&rate_text),
                        some(&note),
                        some(&wall_now()),
                    ],
                )
                .await?;
            }
        }
        Some("FEATURE_UNLOCK") => {
            if let Some(sub_id) = subscription_id.as_deref() {
                let features: Vec<String> = effect["features"]
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .filter_map(|v| v.as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default();
                if !features.is_empty() {
                    let sub = fetch_json_one(
                        conn,
                        "SELECT jsonb_build_object('snapshot', \"entitlementsSnapshot\") \
                         FROM \"Subscription\" WHERE id = $1 LIMIT 1 FOR UPDATE",
                        &[some(sub_id)],
                    )
                    .await?;
                    if let Some(sub) = sub {
                        let mut snapshot = if sub["snapshot"].is_object() {
                            sub["snapshot"].clone()
                        } else {
                            json!({})
                        };
                        let mut merged: Vec<String> = snapshot["features"]
                            .as_array()
                            .map(|a| {
                                a.iter()
                                    .filter_map(|v| v.as_str().map(str::to_string))
                                    .collect()
                            })
                            .unwrap_or_default();
                        for feature in features {
                            if !merged.contains(&feature) {
                                merged.push(feature);
                            }
                        }
                        if let Some(obj) = snapshot.as_object_mut() {
                            obj.insert("features".into(), json!(merged));
                            obj.insert("changedAt".into(), json!(format!("{}Z", wall_now())));
                        }
                        sqlx::query(
                            "UPDATE \"Subscription\" \
                             SET \"entitlementsSnapshot\" = $1::jsonb, \
                             \"updatedAt\" = $2::timestamp WHERE id = $3",
                        )
                        .bind(snapshot.to_string())
                        .bind(wall_now())
                        .bind(sub_id)
                        .execute(&mut *conn)
                        .await
                        .map_err(db_err)?;
                    }
                }
            }
        }
        _ => {}
    }
    Ok(())
}

/// POST /api/tenants/{id}/purchases — purchase + ONE_TIME invoice
/// + open credit + settle; effect applies when PAID at creation.
pub async fn create_purchase(
    conn: &mut PgConnection,
    tenant_id: &str,
    actor_id: &str,
    body: &Value,
) -> Result<Value, ApiError> {
    let tenant = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('status', status::text) FROM \"Tenant\" \
         WHERE id::text = $1::text LIMIT 1",
        &[some(tenant_id)],
    )
    .await?
    .ok_or_else(|| ApiError::not_found("Tenant"))?;
    if matches!(tenant["status"].as_str(), Some("DELETED" | "CANCELLED")) {
        return Err(bad(
            "Cannot create a purchase for a deleted or cancelled tenant",
        ));
    }
    let purchase_type = body["type"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_uppercase();
    if !["LIMIT_INCREASE", "RATE_TIER", "FEATURE_UNLOCK"].contains(&purchase_type.as_str()) {
        return Err(bad(
            "type must be one of LIMIT_INCREASE, RATE_TIER, FEATURE_UNLOCK",
        ));
    }
    let fee_key = body["feeKey"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_string();
    if fee_key.is_empty() {
        return Err(bad("feeKey is required"));
    }
    let label = body["label"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&fee_key)
        .to_string();
    let amount_poisha = body
        .get("amount")
        .and_then(money_poisha)
        .filter(|p| *p > 0)
        .ok_or_else(|| bad("amount must be a positive number"))?;
    let currency = body["currency"]
        .as_str()
        .unwrap_or("BDT")
        .trim()
        .to_uppercase();
    if currency.len() != 3 || !currency.bytes().all(|b| b.is_ascii_alphabetic()) {
        return Err(bad("currency must be a 3-letter code"));
    }
    let effect = match body.get("effect") {
        None | Some(Value::Null) => json!({}),
        Some(v) if v.is_object() => v.clone(),
        Some(_) => return Err(bad("effect must be an object")),
    };
    if purchase_type == "FEATURE_UNLOCK" {
        let features: Vec<String> = match effect.get("features") {
            Some(Value::Array(items)) if !items.is_empty() => items
                .iter()
                .map(|f| {
                    f.as_str()
                        .map(str::to_string)
                        .ok_or_else(|| bad("effect.features must be an array of strings"))
                })
                .collect::<Result<_, _>>()?,
            _ => return Err(bad("effect.features must be a non-empty array of strings")),
        };
        crate::plans::catalogue::validate_grant_features(&features, "Feature unlock")
            .map_err(bad)?;
    }
    let subscription_id = match body["subscriptionId"].as_str() {
        Some(id) => {
            let sub = fetch_json_one(
                conn,
                "SELECT to_jsonb(id) FROM \"Subscription\" \
                 WHERE id = $1 AND \"tenantId\"::text = $2::text LIMIT 1",
                &[some(id), some(tenant_id)],
            )
            .await?;
            if sub.is_none() {
                return Err(ApiError::not_found("Subscription"));
            }
            Some(id.to_string())
        }
        None => {
            let sub = fetch_json_one(
                conn,
                "SELECT to_jsonb(id) FROM \"Subscription\" \
                 WHERE \"tenantId\"::text = $1::text ORDER BY \"createdAt\" ASC LIMIT 1",
                &[some(tenant_id)],
            )
            .await?;
            sub.as_ref().and_then(Value::as_str).map(str::to_string)
        }
    };
    // Invoice first (numbering lock), then purchase linked to it.
    let now = time::OffsetDateTime::now_utc();
    let prefix = format!("INV-{:02}{:02}-", now.year() % 100, u8::from(now.month()));
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1))")
        .bind(format!("billing-invoice-number:{prefix}"))
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    let (ny, nm) = if now.month() == time::Month::December {
        (now.year() + 1, 1)
    } else {
        (now.year(), u8::from(now.month()) + 1)
    };
    let count_row = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('count', count(*)) FROM \"Invoice\" \
         WHERE \"createdAt\" >= $1::timestamp AND \"createdAt\" < $2::timestamp",
        &[
            some(&format!(
                "{:04}-{:02}-01T00:00:00.000",
                now.year(),
                u8::from(now.month())
            )),
            some(&format!("{ny:04}-{nm:02}-01T00:00:00.000")),
        ],
    )
    .await?
    .ok_or_else(|| ApiError(HttpError::internal()))?;
    let count = count_row["count"].as_i64().unwrap_or(0);
    // Counter-behind heal: seeded/imported numbers ahead of the
    // month count must not be re-minted (probe only covers 3).
    let max_seq: i64 = sqlx::query_scalar(
        "SELECT COALESCE(MAX(substring(number from '([0-9]+)$')::bigint), 0) \
         FROM \"Invoice\" WHERE number ~ ('^' || $1 || '[0-9]+$')",
    )
    .bind(&prefix)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let count = count.max(max_seq);
    let mut number = format!(
        "{prefix}{:06}",
        (now.unix_timestamp_nanos() / 1_000_000) % 1_000_000
    );
    for attempt in 0..3 {
        let candidate = format!("{prefix}{:04}", count + 1 + attempt);
        if fetch_json_one(
            conn,
            "SELECT to_jsonb(id) FROM \"Invoice\" WHERE number = $1 LIMIT 1",
            &[some(&candidate)],
        )
        .await?
        .is_none()
        {
            number = candidate;
            break;
        }
    }
    let invoice_id = new_id();
    let purchase_id = new_id();
    let now_wall = wall_now();
    let due = {
        let t = now + time::Duration::days(7);
        format!(
            "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}",
            t.year(),
            u8::from(t.month()),
            t.day(),
            t.hour(),
            t.minute(),
            t.second(),
            t.millisecond()
        )
    };
    sqlx::query(
        "INSERT INTO \"Invoice\" (\"id\", \"tenantId\", \"subscriptionId\", \"number\", \
         \"status\", \"subtotal\", \"discount\", \"tax\", \"total\", \"currency\", \"dueAt\", \
         \"paidAt\", \"periodStart\", \"periodEnd\", \"notes\", \"kind\", \"metadata\", \
         \"createdAt\", \"updatedAt\") VALUES ($1, $2::uuid, $3, $4, \
         'OPEN'::\"InvoiceStatus\", $5::numeric, 0, 0, $5::numeric, $6, \
         $7::timestamp, NULL, NULL, NULL, NULL, 'ONE_TIME'::\"InvoiceKind\", \
         $8::jsonb, $9::timestamp, $9::timestamp)",
    )
    .bind(&invoice_id)
    .bind(tenant_id)
    .bind(subscription_id.as_deref())
    .bind(&number)
    .bind(fmt_poisha(amount_poisha))
    .bind(&currency)
    .bind(&due)
    .bind(json!({"purchaseId": purchase_id, "feeKey": fee_key}).to_string())
    .bind(&now_wall)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    sqlx::query(
        "INSERT INTO \"InvoiceLine\" (\"id\", \"invoiceId\", \"description\", \
         \"quantity\", \"unitPrice\", \"amount\") VALUES \
         ($1, $2, $3, 1, $4::numeric, $4::numeric)",
    )
    .bind(new_id())
    .bind(&invoice_id)
    .bind(&label)
    .bind(fmt_poisha(amount_poisha))
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    sqlx::query(
        "INSERT INTO \"TenantPurchase\" (\"id\", \"tenantId\", \"subscriptionId\", \
         \"type\", \"feeKey\", \"label\", \"amount\", \"currency\", \"effect\", \
         \"status\", \"invoiceId\", \"createdBy\", \"appliedAt\", \
         \"createdAt\", \"updatedAt\") VALUES \
         ($1, $2::uuid, $3, $4::\"PurchaseType\", $5, $6, $7::numeric, $8, \
         $9::jsonb, 'PENDING'::\"PurchaseStatus\", $10, $11, NULL, \
         $12::timestamp, $12::timestamp)",
    )
    .bind(&purchase_id)
    .bind(tenant_id)
    .bind(subscription_id.as_deref())
    .bind(&purchase_type)
    .bind(&fee_key)
    .bind(&label)
    .bind(fmt_poisha(amount_poisha))
    .bind(&currency)
    .bind(effect.to_string())
    .bind(&invoice_id)
    .bind(actor_id)
    .bind(&now_wall)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    // Open credit spend + settle; PAID at creation applies effect.
    let mut remaining = amount_poisha;
    let notes = fetch_json(
        conn,
        "SELECT jsonb_build_object('id', id, 'amount', amount::text, \
           'currency', currency) FROM \"CreditNote\" \
         WHERE \"tenantId\"::text = $1::text AND \"appliedInvoiceId\" IS NULL \
         ORDER BY \"createdAt\" ASC, id ASC",
        &[some(tenant_id)],
    )
    .await?;
    for note in notes {
        if remaining <= 0 {
            break;
        }
        let note_id = note["id"].as_str().unwrap_or_default().to_string();
        let claimed = fetch_json_one(
            conn,
            "UPDATE \"CreditNote\" SET \"appliedInvoiceId\" = $1 \
             WHERE id = $2 AND \"appliedInvoiceId\" IS NULL RETURNING to_jsonb(id)",
            &[some(&invoice_id), some(&note_id)],
        )
        .await?;
        if claimed.is_none() {
            continue;
        }
        let amount = parse_poisha(note["amount"].as_str().unwrap_or("0")).unwrap_or(0);
        if amount > remaining {
            sqlx::query(
                "INSERT INTO \"CreditNote\" (\"id\", \"tenantId\", \"amount\", \
                 \"currency\", \"reason\", \"appliedInvoiceId\", \"createdAt\") \
                 VALUES ($1, $2::uuid, $3::numeric, $4, $5, NULL, $6::timestamp)",
            )
            .bind(new_id())
            .bind(tenant_id)
            .bind(fmt_poisha(amount - remaining))
            .bind(note["currency"].as_str().unwrap_or("BDT"))
            .bind(format!("Credit remainder from invoice {number}"))
            .bind(wall_now())
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
            remaining = 0;
        } else {
            remaining -= amount;
        }
    }
    if remaining <= 0 {
        let settled = fetch_json_one(
            conn,
            "UPDATE \"Invoice\" SET status = 'PAID'::\"InvoiceStatus\", \
             \"paidAt\" = $1::timestamp, \"updatedAt\" = $1::timestamp \
             WHERE id = $2 AND status = 'OPEN'::\"InvoiceStatus\" RETURNING to_jsonb(id)",
            &[some(&wall_now()), some(&invoice_id)],
        )
        .await?;
        if settled.is_some() {
            apply_purchase_effect(conn, &purchase_id).await?;
        }
    }
    purchase_row(conn, tenant_id, &purchase_id).await
}

/// POST /api/tenants/{id}/purchases/{purchaseId}/cancel — PENDING
/// claim; its OPEN invoice is voided in the same tx.
pub async fn cancel_purchase(
    conn: &mut PgConnection,
    tenant_id: &str,
    purchase_id: &str,
) -> Result<Value, ApiError> {
    let purchase = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('status', status::text, \
           'invoiceId', \"invoiceId\") FROM \"TenantPurchase\" \
         WHERE id = $1 AND \"tenantId\"::text = $2::text LIMIT 1",
        &[some(purchase_id), some(tenant_id)],
    )
    .await?
    .ok_or_else(|| ApiError::not_found("Purchase"))?;
    if purchase["status"].as_str() != Some("PENDING") {
        return Err(conflict("Only a pending purchase can be cancelled"));
    }
    let now = wall_now();
    let claimed = fetch_json_one(
        conn,
        "UPDATE \"TenantPurchase\" SET status = 'CANCELLED'::\"PurchaseStatus\", \
         \"updatedAt\" = $1::timestamp WHERE id = $2 \
         AND \"tenantId\"::text = $3::text \
         AND status = 'PENDING'::\"PurchaseStatus\" RETURNING to_jsonb(id)",
        &[some(&now), some(purchase_id), some(tenant_id)],
    )
    .await?;
    if claimed.is_none() {
        return Err(conflict("Only a pending purchase can be cancelled"));
    }
    if let Some(invoice_id) = purchase["invoiceId"].as_str() {
        let _ = fetch_json_one(
            conn,
            "UPDATE \"Invoice\" SET status = 'VOID'::\"InvoiceStatus\", \
             \"updatedAt\" = $1::timestamp WHERE id = $2 \
             AND status = 'OPEN'::\"InvoiceStatus\" RETURNING to_jsonb(id)",
            &[some(&now), some(invoice_id)],
        )
        .await?;
    }
    purchase_row(conn, tenant_id, purchase_id).await
}

/// Canonical PricingDocument JSON for a resolved doc: the full
/// parsed version document (freeMonths/oneTimeFees/overLimit/
/// blocking preserved) with the resolved baseFee/metering/
/// meters/featurePrices/pricedLimits overlaid, so console reads
/// `effectivePricing.baseFee.amount` /
/// `effectivePricing.metering.ratePerUnit` exactly as Node.
fn effective_pricing_json(version_row: &Value, doc: &crate::metered::PricingDoc) -> Value {
    let mut out = crate::plans::pricing::resolve_version_pricing(version_row);
    let Some(map) = out.as_object_mut() else {
        return out;
    };
    match &doc.base_fee {
        Some((amount, currency)) => {
            map.insert(
                "baseFee".into(),
                json!({"amount": crate::metered::dec_json(*amount), "currency": currency}),
            );
        }
        None => {
            map.remove("baseFee");
        }
    }
    match &doc.billing_cycle {
        Some(cycle) => {
            map.insert("billingCycle".into(), json!(cycle));
        }
        None => {
            map.remove("billingCycle");
        }
    }
    let metering_json = |m: &crate::metered::Metering| {
        let mut v = json!({
            "metric": m.metric,
            "included": crate::metered::dec_json(m.included),
            "ratePerUnit": crate::metered::dec_json(m.rate_per_unit),
            "minimumMonthly": m.minimum_monthly.map(crate::metered::dec_json),
        });
        if let Some(w) = &m.window {
            v["window"] = json!(w);
        }
        v
    };
    match &doc.metering {
        Some(m) => {
            map.insert("metering".into(), metering_json(m));
        }
        None => {
            map.remove("metering");
        }
    }
    if doc.meters.is_empty() {
        map.remove("meters");
    } else {
        map.insert(
            "meters".into(),
            Value::Array(doc.meters.iter().map(metering_json).collect()),
        );
    }
    if doc.feature_prices.is_empty() {
        map.remove("featurePrices");
    } else {
        map.insert(
            "featurePrices".into(),
            Value::Array(
                doc.feature_prices
                    .iter()
                    .map(|e| {
                        let mut v = json!({
                            "featureKey": e.feature_key,
                            "amount": crate::metered::dec_json(e.amount),
                            "period": e.period,
                        });
                        if let Some(days) = e.period_days {
                            v["periodDays"] = crate::metered::dec_json(days);
                        }
                        if e.included {
                            v["included"] = json!(true);
                        }
                        v
                    })
                    .collect(),
            ),
        );
    }
    if doc.priced_limits.is_empty() {
        map.remove("pricedLimits");
    } else {
        map.insert(
            "pricedLimits".into(),
            Value::Array(
                doc.priced_limits
                    .iter()
                    .map(|l| {
                        json!({
                            "limitKey": l.limit_key,
                            "included": crate::metered::dec_json(l.included),
                            "unitPrice": crate::metered::dec_json(l.unit_price),
                        })
                    })
                    .collect(),
            ),
        );
    }
    out
}

/// Node ResolvedAddOn JSON (undefined fields dropped).
fn resolved_add_on_json(a: &crate::metered::ResolvedAddOn) -> Value {
    let mut v = json!({
        "name": a.name,
        "baseFee": crate::metered::dec_json(a.base_fee),
        "catalogFee": crate::metered::dec_json(a.catalog_fee),
        "priceOverridden": a.price_overridden,
        "features": a.features,
        "includedInPackage": a.included_in_package,
    });
    if let Some(m) = &a.metering {
        let mut metering = json!({
            "metric": m.metric,
            "included": crate::metered::dec_json(m.included),
            "ratePerUnit": crate::metered::dec_json(m.rate_per_unit),
            "minimumMonthly": m.minimum_monthly.map(crate::metered::dec_json),
        });
        if let Some(w) = &m.window {
            metering["window"] = json!(w);
        }
        v["metering"] = metering;
    }
    if let Some(period) = &a.period {
        v["period"] = json!(period);
    }
    if let Some(days) = a.period_days {
        v["periodDays"] = crate::metered::dec_json(days);
    }
    v
}

/// Pure canonical preview shape (Node PricingService.preview +
/// console PricingPreview): planId/planName/versionId/version,
/// effectivePricing, sources, addOns, hypotheticalOrders and
/// bill{lines[{description,quantity,unitPrice}],total,trace}.
/// Money fields are JSON numbers, never strings/undefined, so
/// the plan/pricing card cannot render NaN.
#[allow(clippy::too_many_arguments)]
fn preview_shape(
    plan_id: &str,
    plan_name: &str,
    version_id: &str,
    version: &Value,
    effective_pricing: Value,
    sources: &crate::metered::Sources,
    add_ons: &[crate::metered::ResolvedAddOn],
    orders: i64,
    bill: crate::metered::EngineOutput,
) -> Value {
    json!({
        "planId": plan_id,
        "planName": plan_name,
        "versionId": version_id,
        "version": version,
        "effectivePricing": effective_pricing,
        "sources": {
            "baseFee": sources.base_fee,
            "ratePerUnit": sources.rate_per_unit,
            "minimumMonthly": sources.minimum_monthly,
        },
        "addOns": add_ons.iter().map(resolved_add_on_json).collect::<Vec<_>>(),
        "hypotheticalOrders": orders,
        "bill": {
            "lines": bill.lines.iter().map(|l| json!({
                "description": l.description,
                "quantity": 1,
                "unitPrice": poisha_number(l.unit_price_poisha),
            })).collect::<Vec<_>>(),
            "total": poisha_number(bill.total_poisha),
            "trace": bill.trace,
        },
    })
}

/// GET /api/plans/{id}/versions/{versionId}/pricing-preview
/// (Node PricingService.preview): with tenantId, the tenant
/// subscription's overrides/purchases/add-ons resolve into the
/// effective pricing; without, plan values only. orders defaults
/// to 0 (Node), never to the included allowance.
pub async fn pricing_preview(
    conn: &mut PgConnection,
    plan_id: &str,
    version_id: &str,
    tenant_id: Option<&str>,
    orders: i64,
) -> Result<Value, ApiError> {
    let row = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('planId', p.id, 'planName', p.name, \
           'versionId', pv.id, 'version', pv.version, \
           'price', pv.price::text, 'currency', pv.currency, \
           'interval', pv.interval::text, 'intervalDays', pv.\"intervalDays\", \
           'features', pv.features, 'limits', pv.limits, 'pricing', pv.pricing) \
         FROM \"Plan\" p JOIN \"PlanVersion\" pv ON pv.\"planId\" = p.id \
         WHERE pv.id = $1 LIMIT 1",
        &[some(version_id)],
    )
    .await?;
    let Some(row) = row.filter(|r| r["planId"].as_str() == Some(plan_id)) else {
        return Err(ApiError::not_found("Plan version"));
    };
    let plan_name = row["planName"].as_str().unwrap_or_default().to_string();
    let price_text = row["price"].as_str().unwrap_or("0").to_string();
    let currency = row["currency"].as_str().unwrap_or("BDT").to_string();
    let features: Vec<String> = row["features"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|i| i.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let now = crate::metered::now_ms();
    let resolved = match tenant_id {
        Some(tenant_id) => {
            let sub = fetch_json_one(
                conn,
                "SELECT to_jsonb(id) FROM \"Subscription\" \
                 WHERE \"tenantId\"::text = $1::text LIMIT 1",
                &[some(tenant_id)],
            )
            .await?;
            let Some(sub_id) = sub.as_ref().and_then(Value::as_str) else {
                return Err(ApiError(HttpError::not_found("Tenant has no subscription")));
            };
            crate::metered::resolve_subscription_pricing(
                conn,
                sub_id,
                &row["pricing"],
                &price_text,
                &currency,
                &features,
                now,
            )
            .await?
        }
        None => {
            let (pricing, sources) = crate::metered::resolve_effective_pricing(
                crate::metered::resolve_version_pricing(&row["pricing"], &price_text, &currency),
                &[],
                &[],
            );
            crate::metered::ResolvedPricing {
                pricing,
                sources,
                add_ons: Vec::new(),
            }
        }
    };
    let interval = row["interval"].as_str().unwrap_or("MONTHLY");
    let interval_days = row["intervalDays"].as_i64();
    let period_end = crate::tenants::pure::add_interval_ms(now, interval, interval_days);
    let interval_label = match interval {
        "ONE_TIME" => "one-time".to_string(),
        "YEARLY" => "yearly".to_string(),
        "CUSTOM" => format!("{}-day", interval_days.unwrap_or(30)),
        _ => "monthly".to_string(),
    };
    let usage = [("orders_per_month".to_string(), Decimal::from(orders))];
    let bill = crate::metered::engine_compute(&crate::metered::EngineInput {
        pricing: &resolved.pricing,
        sources: &resolved.sources,
        add_ons: &resolved.add_ons,
        usage: &usage,
        held_limits: None,
        period_start_ms: now,
        period_end_ms: period_end,
        plan_name: &plan_name,
        interval_label: &interval_label,
        period_label: format!(
            "{} to {}",
            crate::metered::dhaka_date(now),
            crate::metered::dhaka_date(period_end)
        ),
        minimum_factor: None,
    })?;
    Ok(preview_shape(
        plan_id,
        &plan_name,
        version_id,
        &row["version"],
        effective_pricing_json(&row, &resolved.pricing),
        &resolved.sources,
        &resolved.add_ons,
        orders,
        bill,
    ))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod preview_tests {
    use super::*;

    #[test]
    fn preview_shape_is_canonical() {
        // Legacy version: pricing {} -> baseFee falls back to the
        // price column; metering rate/included/minimum present.
        let row = json!({
            "planId": "p1", "planName": "Growth", "versionId": "v1",
            "version": 3, "price": "490.00", "currency": "BDT",
            "interval": "MONTHLY", "intervalDays": null,
            "features": [], "limits": {},
            "pricing": {"pricingVersion": 1, "freeMonths": 2,
                        "metering": {"metric": "orders_per_month",
                                     "included": 100, "ratePerUnit": 10,
                                     "minimumMonthly": 500}},
        });
        let (pricing, sources) = crate::metered::resolve_effective_pricing(
            crate::metered::resolve_version_pricing(&row["pricing"], "490.00", "BDT"),
            &[],
            &[],
        );
        let usage = [("orders_per_month".to_string(), Decimal::from(150))];
        let bill = crate::metered::engine_compute(&crate::metered::EngineInput {
            pricing: &pricing,
            sources: &sources,
            add_ons: &[],
            usage: &usage,
            held_limits: None,
            period_start_ms: 1_767_225_600_000,
            period_end_ms: 1_769_904_000_000,
            plan_name: "Growth",
            interval_label: "monthly",
            period_label: "2026-01-01 to 2026-02-01".into(),
            minimum_factor: None,
        })
        .expect("engine");
        let out = preview_shape(
            "p1",
            "Growth",
            "v1",
            &row["version"],
            effective_pricing_json(&row, &pricing),
            &sources,
            &[],
            150,
            bill,
        );
        // Canonical fields the console card reads.
        assert_eq!(out["planId"], "p1");
        assert_eq!(out["planName"], "Growth");
        assert_eq!(out["versionId"], "v1");
        assert_eq!(out["version"], 3);
        assert_eq!(out["hypotheticalOrders"], 150);
        assert_eq!(out["effectivePricing"]["baseFee"]["amount"], 490);
        assert_eq!(out["effectivePricing"]["baseFee"]["currency"], "BDT");
        assert_eq!(out["effectivePricing"]["metering"]["ratePerUnit"], 10);
        assert_eq!(out["effectivePricing"]["metering"]["included"], 100);
        assert_eq!(out["effectivePricing"]["metering"]["minimumMonthly"], 500);
        assert_eq!(out["effectivePricing"]["freeMonths"], 2);
        assert_eq!(out["sources"]["baseFee"], "plan");
        assert_eq!(out["addOns"], json!([]));
        // Bill: base 490 + max(500, 50 x 10) = 990; numeric lines.
        assert_eq!(out["bill"]["total"], 990);
        for line in out["bill"]["lines"].as_array().expect("lines") {
            assert!(line["quantity"].is_number());
            assert!(line["unitPrice"].is_number());
            assert!(line["description"].is_string());
        }
        assert_eq!(out["bill"]["trace"]["planName"], "Growth");
        // No legacy non-canonical shape leaks.
        assert!(out.get("estimate").is_none());
        assert!(out.get("pricing").is_none());
        assert!(out.get("price").is_none());
    }
}
