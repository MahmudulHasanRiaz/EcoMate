//! Pricing SQL legs (wave 8 lane C). Node evidence: main
//! 69d487c add-ons/pricing/rate-card/commercial-config
//! .drizzle.ts reads + pricing.writes/money transitions +
//! service shaping (Number(price), toNumbers, toView).
//! Cascade legs (commercial approve/activate/preview, basket,
//! margin, add-on attach/detach/convert, override writes,
//! purchase create/cancel) stay honest 501 in handlers.

use serde_json::{Value, json};
use sqlx::PgConnection;

use crate::error::ApiError;
use crate::rowjson::{
    Col, Kind, db_err, fetch_json, fetch_json_one, joined_json, money_f64, num, obj_json, wall_now,
};
use ecomate_core::error::HttpError;

use Kind::{D, M, V};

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

type Binds = Vec<Option<String>>;

fn some(s: &str) -> Option<String> {
    Some(s.to_string())
}

fn price_number(row: &mut Value) {
    let price = money_f64(&row["price"]);
    if let Some(obj) = row.as_object_mut() {
        obj.insert("price".into(), num(price));
    }
}

/// Live attached definition, shared by list count and the
/// attached-tenants endpoint (single source): started, not
/// ended, not trial-unconfirmed. Counting every historical
/// SubscriptionAddOn row inflated attachedCount vs the
/// attached-tenants list.
const LIVE_ATTACHED: &str = "sa.\"startedAt\" <= (now() AT TIME ZONE 'UTC') \
    AND (sa.\"endedAt\" IS NULL OR sa.\"endedAt\" > (now() AT TIME ZONE 'UTC')) \
    AND NOT (COALESCE(sa.\"trialGranted\", false) = true AND sa.\"confirmedAt\" IS NULL)";

/// Placeholder price marker seeded in descriptions
/// ("Placeholder price — set real rate"): flag it in the payload
/// so no surface presents it as a real sellable rate.
pub fn placeholder_price(row: &Value) -> bool {
    let description = row["description"].as_str().unwrap_or_default();
    description.to_lowercase().contains("placeholder price")
}

/// GET /api/add-ons (price Number + live attachedCount +
/// placeholderPrice + linkedFeatureKey).
pub async fn list_add_ons(
    conn: &mut PgConnection,
    include_inactive: bool,
) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        "SELECT ({} || jsonb_build_object('_count', jsonb_build_object('subscriptions', \
         (SELECT count(DISTINCT s.\"tenantId\") FROM \"SubscriptionAddOn\" sa \
            JOIN \"Subscription\" s ON s.id::text = sa.\"subscriptionId\"::text \
            WHERE sa.\"addOnId\"::text = a.id::text AND {live})), \
         'linkedFeatureKey', (SELECT f.key FROM \"Feature\" f \
            WHERE f.\"addOnId\"::text = a.id::text AND f.\"isActive\" = true \
            ORDER BY f.key ASC LIMIT 1))) \
         FROM \"AddOn\" a {}ORDER BY a.\"sortOrder\" ASC, a.\"createdAt\" ASC, a.id ASC",
        obj_json("a.", ADD_ON),
        if include_inactive {
            ""
        } else {
            "WHERE a.\"isActive\" = true "
        },
        live = LIVE_ATTACHED,
    );
    let mut rows = fetch_json(conn, &sql, &[]).await?;
    for row in &mut rows {
        price_number(row);
        let attached = row["_count"]["subscriptions"].clone();
        let placeholder = placeholder_price(row);
        if let Some(obj) = row.as_object_mut() {
            obj.insert("attachedCount".into(), attached);
            obj.insert("placeholderPrice".into(), json!(placeholder));
            // Add-on with no linked active feature is why the
            // add-on count (71) exceeds add-on features (70):
            // name it per row instead of two disagreeing totals.
            let linked = obj.get("linkedFeatureKey").is_some_and(|v| !v.is_null());
            obj.insert("hasLinkedFeature".into(), json!(linked));
        }
    }
    Ok(rows)
}

/// GET /api/add-ons/{id}/attached-tenants.
pub async fn attached_tenants(
    conn: &mut PgConnection,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let exists = fetch_json_one(
        conn,
        "SELECT to_jsonb(id) FROM \"AddOn\" WHERE id = $1 LIMIT 1",
        &[some(id)],
    )
    .await?;
    if exists.is_none() {
        return Ok(None);
    }
    let now = wall_now();
    let tenants = fetch_json(
        conn,
        "SELECT jsonb_build_object('id', t.id::text, 'name', t.name, 'slug', t.slug) \
         FROM \"SubscriptionAddOn\" sa \
         JOIN \"Subscription\" s ON s.id::text = sa.\"subscriptionId\"::text \
         JOIN \"Tenant\" t ON t.id::text = s.\"tenantId\"::text \
         WHERE sa.\"addOnId\"::text = $1::text AND sa.\"startedAt\" <= $2::timestamp \
         AND (sa.\"endedAt\" IS NULL OR sa.\"endedAt\" > $2::timestamp) \
         AND NOT (COALESCE(sa.\"trialGranted\", false) = true \
                  AND sa.\"confirmedAt\" IS NULL) \
         ORDER BY sa.\"startedAt\" ASC, sa.id::text ASC",
        &[some(id), some(&now)],
    )
    .await?;
    // Distinct tenants: count must equal list attachedCount.
    let mut seen: Vec<String> = Vec::new();
    let tenants: Vec<Value> = tenants
        .into_iter()
        .filter(|t| {
            let tid = t["id"].as_str().unwrap_or_default().to_string();
            if seen.contains(&tid) {
                false
            } else {
                seen.push(tid);
                true
            }
        })
        .collect();
    Ok(Some(json!({
        "addOnId": id,
        "count": tenants.len(),
        "tenants": tenants,
    })))
}

fn display_interval(interval: &str, days: Option<i64>) -> String {
    match (interval, days) {
        ("CUSTOM", Some(1)) => "DAILY".into(),
        ("CUSTOM", Some(7)) => "WEEKLY".into(),
        _ => interval.to_string(),
    }
}

/// Node shapeAttached: pricingOverride + effectivePricing views.
fn shape_attached(row: &mut Value, now_ms: i64) {
    let started = row["startedAt"].as_str().unwrap_or_default();
    let ended = row["endedAt"].as_str();
    let started_ms = iso_ms(started);
    let ended_ms = ended.map(iso_ms);
    let active = started_ms <= now_ms && ended_ms.is_none_or(|e| e > now_ms);
    let state = if active {
        "ACTIVE"
    } else if started_ms > now_ms && ended.is_none() {
        "SCHEDULED"
    } else {
        "ENDED"
    };
    let price_override = if row["priceOverride"].is_null() {
        None
    } else {
        Some(money_f64(&row["priceOverride"]))
    };
    let interval_override = row["intervalOverride"].as_str().map(str::to_string);
    let days_override = row["intervalDaysOverride"].as_i64();
    let metering_override = if row["meteringOverride"].is_null() {
        None
    } else {
        Some(row["meteringOverride"].clone())
    };
    let catalog_price = money_f64(&row["addOn"]["price"]);
    let catalog_interval = row["addOn"]["interval"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let catalog_days = row["addOn"]["intervalDays"].as_i64();
    let catalog_metering = row["addOn"]["metering"].clone();

    let eff_price = price_override.unwrap_or(catalog_price);
    let eff_interval = interval_override.clone().unwrap_or(catalog_interval);
    let eff_days_raw = if interval_override.is_some() {
        days_override
    } else {
        catalog_days
    };
    let eff_days = if eff_interval == "CUSTOM" {
        eff_days_raw
    } else {
        None
    };
    let eff_metering = metering_override.clone().unwrap_or(catalog_metering);
    let has_override =
        price_override.is_some() || interval_override.is_some() || metering_override.is_some();

    if let Some(obj) = row.as_object_mut() {
        obj.insert(
            "priceOverride".into(),
            price_override.map_or(Value::Null, num),
        );
        if let Some(add_on) = obj.get_mut("addOn") {
            price_number(add_on);
        }
        obj.insert(
            "pricingOverride".into(),
            json!({
                "price": price_override.map_or(Value::Null, num),
                "interval": interval_override.as_ref().map(|i| display_interval(i, days_override)),
                "intervalDays": if interval_override.as_deref() == Some("CUSTOM") {
                    days_override.map_or(Value::Null, |d| json!(d))
                } else {
                    Value::Null
                },
                "metering": metering_override.clone().unwrap_or(Value::Null),
            }),
        );
        obj.insert(
            "effectivePricing".into(),
            json!({
                "price": num(eff_price),
                "interval": display_interval(&eff_interval, eff_days),
                "intervalDays": eff_days.map_or(Value::Null, |d| json!(d)),
                "metering": eff_metering,
                "hasOverride": has_override,
                "sources": {
                    "price": if price_override.is_some() { "tenant-override" } else { "catalog" },
                    "interval": if interval_override.is_some() { "tenant-override" } else { "catalog" },
                    "metering": if metering_override.is_some() { "tenant-override" } else { "catalog" },
                },
            }),
        );
        obj.insert("active".into(), json!(active));
        obj.insert("state".into(), json!(state));
    }
}

/// ISO-8601 UTC text -> epoch millis (0 on parse failure).
fn iso_ms(text: &str) -> i64 {
    let parts: Vec<&str> = text.split(['-', 'T', ':', '.', 'Z']).collect();
    if parts.len() < 7 {
        return 0;
    }
    let p = |i: usize| {
        parts
            .get(i)
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0)
    };
    // Days from civil (Howard Hinnant algorithm).
    let (y, m, d) = (p(0), p(1), p(2));
    let y_adj = if m <= 2 { y - 1 } else { y };
    let era = if y_adj >= 0 { y_adj } else { y_adj - 399 } / 400;
    let yoe = y_adj - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    (((days * 24 + p(3)) * 60 + p(4)) * 60 + p(5)) * 1000 + p(6)
}

/// GET /api/tenants/{id}/add-ons. None = tenant missing.
pub async fn list_attached(
    conn: &mut PgConnection,
    tenant_id: &str,
) -> Result<Option<Vec<Value>>, ApiError> {
    let tenant = fetch_json_one(
        conn,
        "SELECT to_jsonb(id) FROM \"Tenant\" WHERE id::text = $1::text LIMIT 1",
        &[some(tenant_id)],
    )
    .await?;
    if tenant.is_none() {
        return Ok(None);
    }
    let sub = fetch_json_one(
        conn,
        "SELECT to_jsonb(id) FROM \"Subscription\" WHERE \"tenantId\"::text = $1::text LIMIT 1",
        &[some(tenant_id)],
    )
    .await?;
    let Some(sub_id) = sub.as_ref().and_then(Value::as_str) else {
        return Ok(Some(Vec::new()));
    };
    let sub_cols: &[Col] = &[
        ("id", V),
        ("subscriptionId", V),
        ("addOnId", V),
        ("startedAt", D),
        ("endedAt", D),
        ("trialGranted", V),
        ("quantity", V),
        ("confirmedAt", D),
        ("priceOverride", M),
        ("intervalOverride", V),
        ("intervalDaysOverride", V),
        ("meteringOverride", V),
    ];
    let sql = format!(
        "SELECT ({} || jsonb_build_object('addOn', {})) \
         FROM \"SubscriptionAddOn\" sa JOIN \"AddOn\" a ON a.id = sa.\"addOnId\" \
         WHERE sa.\"subscriptionId\" = $1 ORDER BY sa.\"startedAt\" DESC, sa.id DESC",
        obj_json("sa.", sub_cols),
        obj_json("a.", ADD_ON),
    );
    let mut rows = fetch_json(conn, &sql, &[some(sub_id)]).await?;
    let now_ms = time::OffsetDateTime::now_utc().unix_timestamp() * 1000;
    for row in &mut rows {
        shape_attached(row, now_ms);
    }
    Ok(Some(rows))
}

/// Tenant + plan pricing doc for overrides/blocking reads.
pub async fn tenant_pricing_doc(
    conn: &mut PgConnection,
    tenant_id: &str,
) -> Result<Option<Value>, ApiError> {
    fetch_json_one(
        conn,
        "SELECT jsonb_build_object('id', t.id, 'status', t.status, \
         'graceEndsAt', to_char(t.\"graceEndsAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
         'planVersionId', pv.id, 'pricing', pv.pricing, \
         'subscriptionStatus', s.status, \
         'blockingOverride', CASE WHEN b.\"tenantId\" IS NULL THEN NULL ELSE \
           jsonb_build_object('tenantId', b.\"tenantId\", 'mode', b.mode, \
             'blockedAreas', coalesce(to_jsonb(b.\"blockedAreas\"), '[]'::jsonb), \
             'note', b.note, 'createdBy', b.\"createdBy\", 'updatedBy', b.\"updatedBy\", \
             'createdAt', to_char(b.\"createdAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
             'updatedAt', to_char(b.\"updatedAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) END) \
         FROM \"Tenant\" t \
         LEFT JOIN \"Subscription\" s ON s.\"tenantId\" = t.id \
         LEFT JOIN \"PlanVersion\" pv ON pv.id = s.\"planVersionId\" \
         LEFT JOIN \"TenantBlockingOverride\" b ON b.\"tenantId\" = t.id \
         WHERE t.id = $1 LIMIT 1",
        &[some(tenant_id)],
    )
    .await
}

/// GET pricing-overrides rows (key ASC).
pub async fn tenant_overrides(
    conn: &mut PgConnection,
    tenant_id: &str,
) -> Result<Vec<Value>, ApiError> {
    fetch_json(
        conn,
        "SELECT jsonb_build_object('key', key, 'value', value::text, 'note', note, \
         'createdBy', \"createdBy\", 'updatedBy', \"updatedBy\", \
         'updatedAt', to_char(\"updatedAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) \
         FROM \"TenantPricingOverride\" WHERE \"tenantId\"::text = $1::text ORDER BY key ASC",
        &[some(tenant_id)],
    )
    .await
}

/// GET /api/tenants/{id}/purchases. None = tenant missing.
pub async fn list_purchases(
    conn: &mut PgConnection,
    tenant_id: &str,
    status: Option<&str>,
) -> Result<Option<Vec<Value>>, ApiError> {
    let tenant = fetch_json_one(
        conn,
        "SELECT to_jsonb(id) FROM \"Tenant\" WHERE id::text = $1::text LIMIT 1",
        &[some(tenant_id)],
    )
    .await?;
    if tenant.is_none() {
        return Ok(None);
    }
    let purchase_cols: &[Col] = &[
        ("id", V),
        ("tenantId", V),
        ("subscriptionId", V),
        ("type", V),
        ("feeKey", V),
        ("label", V),
        ("amount", M),
        ("currency", V),
        ("effect", V),
        ("status", V),
        ("invoiceId", V),
        ("createdBy", V),
        ("appliedAt", D),
        ("createdAt", D),
        ("updatedAt", D),
    ];
    let invoice_cols: &[Col] = &[
        ("id", V),
        ("number", V),
        ("status", V),
        ("total", M),
        ("currency", V),
    ];
    let (where_status, binds): (String, Binds) = match status {
        Some(s) => (
            " AND p.status = $2::\"PurchaseStatus\"".into(),
            vec![some(tenant_id), some(s)],
        ),
        None => (String::new(), vec![some(tenant_id)]),
    };
    let sql = format!(
        "SELECT ({} || jsonb_build_object('invoice', {})) \
         FROM \"TenantPurchase\" p LEFT JOIN \"Invoice\" i ON i.id = p.\"invoiceId\" \
         WHERE p.\"tenantId\"::text = $1::text{where_status} \
         ORDER BY p.\"createdAt\" DESC, p.id DESC",
        obj_json("p.", purchase_cols),
        joined_json("i.", invoice_cols),
    );
    Ok(Some(fetch_json(conn, &sql, &binds).await?))
}

const CARD: &[Col] = &[
    ("id", V),
    ("version", V),
    ("status", V),
    ("effectiveFrom", D),
    ("effectiveTo", D),
    ("source", V),
    ("createdById", V),
    ("createdAt", D),
    ("updatedAt", D),
];

async fn attach_entries(conn: &mut PgConnection, cards: &mut [Value]) -> Result<(), ApiError> {
    if cards.is_empty() {
        return Ok(());
    }
    let ids: Vec<String> = cards
        .iter()
        .filter_map(|c| c["id"].as_str().map(str::to_string))
        .collect();
    let placeholders = (1..=ids.len())
        .map(|i| format!("${i}"))
        .collect::<Vec<_>>()
        .join(", ");
    let entry_cols: &[Col] = &[
        ("id", V),
        ("rateCardId", V),
        ("meterKey", V),
        ("unitCost", M),
        ("mcIdle", M),
        ("mcSat", M),
        ("variableSharePct", M),
        ("bindingPool", V),
        ("utilisationBand", V),
        ("stepCostBdt", M),
        ("stepCapacity", V),
        ("derivationMethod", V),
        ("poolRef", V),
        ("retryFactorApplied", V),
        ("confidence", V),
        ("window", V),
        ("derivedValue", M),
        ("drift", M),
        ("phasingSchedule", V),
        ("createdAt", D),
        ("updatedAt", D),
    ];
    let sql = format!(
        "SELECT {} FROM \"RateCardEntry\" WHERE \"rateCardId\" IN ({placeholders}) \
         ORDER BY \"createdAt\" ASC, id ASC",
        obj_json("", entry_cols)
    );
    let binds: Binds = ids.iter().map(|i| some(i)).collect();
    let entries = fetch_json(conn, &sql, &binds).await?;
    for card in cards.iter_mut() {
        let card_id = card["id"].as_str().unwrap_or_default().to_string();
        let mine: Vec<Value> = entries
            .iter()
            .filter(|e| e["rateCardId"].as_str() == Some(card_id.as_str()))
            .map(|e| {
                let mut entry = e.clone();
                // Node toNumbers: decimal fields -> numbers.
                for key in [
                    "unitCost",
                    "mcIdle",
                    "mcSat",
                    "variableSharePct",
                    "stepCostBdt",
                    "stepCapacity",
                    "derivedValue",
                    "drift",
                ] {
                    if !entry[key].is_null() {
                        let v = money_f64(&entry[key]);
                        if let Some(obj) = entry.as_object_mut() {
                            obj.insert(key.into(), num(v));
                        }
                    }
                }
                entry
            })
            .collect();
        if let Some(obj) = card.as_object_mut() {
            obj.insert("entries".into(), Value::Array(mine));
        }
    }
    Ok(())
}

/// Rate-card read by mode: latest | effective | history.
pub async fn rate_cards(conn: &mut PgConnection, mode: &str) -> Result<Vec<Value>, ApiError> {
    let (sql, binds): (String, Binds) = match mode {
        "latest" => (
            format!(
                "SELECT {} FROM \"RateCard\" \
                 WHERE status IN ('ACTIVE'::\"RateCardStatus\", 'SCHEDULED'::\"RateCardStatus\") \
                 ORDER BY \"effectiveFrom\" DESC, version DESC LIMIT 1",
                obj_json("", CARD)
            ),
            Vec::new(),
        ),
        "effective" => (
            format!(
                "SELECT {} FROM \"RateCard\" WHERE status = 'ACTIVE'::\"RateCardStatus\" \
                 AND \"effectiveFrom\" <= $1::timestamp \
                 AND (\"effectiveTo\" IS NULL OR \"effectiveTo\" > $1::timestamp) \
                 ORDER BY version DESC LIMIT 1",
                obj_json("", CARD)
            ),
            vec![some(&wall_now())],
        ),
        _ => (
            format!(
                "SELECT {} FROM \"RateCard\" ORDER BY version DESC",
                obj_json("", CARD)
            ),
            Vec::new(),
        ),
    };
    let mut cards = fetch_json(conn, &sql, &binds).await?;
    attach_entries(conn, &mut cards).await?;
    Ok(cards)
}

/// POST rate-cards/{id}/publish — two-person rule, DRAFT ->
/// SCHEDULED (future) or ACTIVE (due, superseding current).
pub async fn publish_rate_card(
    conn: &mut PgConnection,
    id: &str,
    actor_id: &str,
) -> Result<Value, ApiError> {
    let card_sql = format!(
        "SELECT ({} || jsonb_build_object('_effectiveFromWall', \
         to_char(\"effectiveFrom\", 'YYYY-MM-DD\"T\"HH24:MI:SS.MS'))) \
         FROM \"RateCard\" WHERE id = $1 LIMIT 1 FOR UPDATE",
        obj_json("", CARD)
    );
    let card = fetch_json_one(conn, &card_sql, &[some(id)]).await?;
    let Some(card) = card else {
        return Err(ApiError(HttpError::not_found("rate card not found")));
    };
    let status = card["status"].as_str().unwrap_or_default();
    if status != "DRAFT" {
        return Err(ApiError(HttpError::bad_request(format!(
            "only a DRAFT rate card can be published (is {status})"
        ))));
    }
    match card["createdById"].as_str() {
        None => {
            return Err(ApiError(HttpError::forbidden(
                "rate card has no recorded maker — the two-person publish rule cannot be verified",
            )));
        }
        Some(maker) if maker == actor_id => {
            return Err(ApiError(HttpError::forbidden(
                "the maker cannot publish their own rate card — a different superadmin must approve it",
            )));
        }
        Some(_) => {}
    }
    let effective_wall = card["_effectiveFromWall"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let now = wall_now();
    let future = effective_wall > now;
    let target = if future { "SCHEDULED" } else { "ACTIVE" };
    let update_sql = format!(
        "UPDATE \"RateCard\" SET status = $1::\"RateCardStatus\", \"updatedAt\" = $2::timestamp \
         WHERE id = $3 AND status = 'DRAFT'::\"RateCardStatus\" RETURNING {}",
        obj_json("", CARD)
    );
    let updated = fetch_json_one(conn, &update_sql, &[some(target), some(&now), some(id)]).await?;
    let Some(mut updated) = updated else {
        return Err(ApiError(HttpError::bad_request(format!(
            "only a DRAFT rate card can be published (is {status})"
        ))));
    };
    if !future {
        sqlx::query(
            "UPDATE \"RateCard\" SET status = 'SUPERSEDED'::\"RateCardStatus\", \
             \"effectiveTo\" = $1::timestamp, \"updatedAt\" = $2::timestamp \
             WHERE status = 'ACTIVE'::\"RateCardStatus\" AND id <> $3",
        )
        .bind(&effective_wall)
        .bind(&now)
        .bind(id)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    let mut cards = vec![updated.clone()];
    attach_entries(conn, &mut cards).await?;
    updated = cards.into_iter().next().unwrap_or(updated);
    Ok(updated)
}

/// POST rate-cards/activate-due — per-card results, never throws
/// per card (Node activateDue). Due = SCHEDULED + effectiveFrom
/// <= now (order assumption: version ASC, named in coverage).
pub async fn activate_due_rate_cards(conn: &mut PgConnection) -> Result<Vec<Value>, ApiError> {
    let now = wall_now();
    let due = fetch_json(
        conn,
        "SELECT jsonb_build_object('id', id, 'version', version, \
         'effectiveFromWall', to_char(\"effectiveFrom\", 'YYYY-MM-DD\"T\"HH24:MI:SS.MS')) \
         FROM \"RateCard\" WHERE status = 'SCHEDULED'::\"RateCardStatus\" \
         AND \"effectiveFrom\" <= $1::timestamp ORDER BY version ASC",
        &[some(&now)],
    )
    .await?;
    let mut results = Vec::new();
    for card in due {
        let id = card["id"].as_str().unwrap_or_default().to_string();
        let version = card["version"].clone();
        let effective_wall = card["effectiveFromWall"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        let activated = sqlx::query_scalar::<_, String>(
            "UPDATE \"RateCard\" SET status = 'ACTIVE'::\"RateCardStatus\", \
             \"updatedAt\" = $1::timestamp WHERE id = $2 \
             AND status = 'SCHEDULED'::\"RateCardStatus\" RETURNING id",
        )
        .bind(&now)
        .bind(&id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        match activated {
            Some(_) => {
                sqlx::query(
                    "UPDATE \"RateCard\" SET status = 'SUPERSEDED'::\"RateCardStatus\", \
                     \"effectiveTo\" = $1::timestamp, \"updatedAt\" = $2::timestamp \
                     WHERE status = 'ACTIVE'::\"RateCardStatus\" AND id <> $3",
                )
                .bind(&effective_wall)
                .bind(&now)
                .bind(&id)
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
                results.push(json!({ "id": id, "version": version, "activated": true }));
            }
            None => {
                results.push(json!({
                    "id": id, "version": version, "activated": false,
                    "error": "rate card is no longer due (is SCHEDULED)",
                }));
            }
        }
    }
    Ok(results)
}

const CONFIG_NUMERIC: &[&str] = &[
    "minimumMarginPct",
    "safetyBufferPct",
    "tierMarginPct",
    "absoluteMarginFloorPct",
    "defaultSoftCeilingMultiple",
    "defaultHardCeilingMultiple",
    "consistencyDivergencePct",
    "paygIdleRatioAssumptionPct",
];

fn config_sql(where_sql: &str) -> String {
    let cols: &[Col] = &[
        ("id", V),
        ("version", V),
        ("status", V),
        ("effectiveFrom", D),
        ("effectiveTo", D),
        ("changeReason", V),
        ("immediate", V),
        ("emergencyReason", V),
        ("selfApproved", V),
        ("supersedesVersion", V),
        ("createdById", V),
        ("approvedById", V),
        ("minimumMarginPct", M),
        ("safetyBufferPct", M),
        ("tierMarginPct", M),
        ("absoluteMarginFloorPct", M),
        ("defaultOverageMode", V),
        ("defaultSoftCeilingMultiple", M),
        ("defaultHardCeilingMultiple", M),
        ("consistencyDivergencePct", M),
        ("overrideDefaultExpiryDays", V),
        ("paygIdleRatioAssumptionPct", M),
        ("paygDormancyDays", V),
        ("configChangeGraceDays", V),
        ("vatMode", V),
        ("vatRatePct", M),
        ("overheadBudgetBdt", M),
        ("createdAt", D),
        ("updatedAt", D),
    ];
    format!(
        "SELECT {} FROM \"CommercialConfig\" {where_sql}",
        obj_json("", cols)
    )
}

/// Node toView: decimal fields -> numbers (vat/overhead nullable).
fn config_view(mut row: Value) -> Value {
    for key in CONFIG_NUMERIC
        .iter()
        .chain(["vatRatePct", "overheadBudgetBdt"].iter())
    {
        if !row[*key].is_null() {
            let v = money_f64(&row[*key]);
            if let Some(obj) = row.as_object_mut() {
                obj.insert((*key).into(), num(v));
            }
        }
    }
    row
}

/// Commercial-config read by mode: effective | version | history.
pub async fn commercial_configs(
    conn: &mut PgConnection,
    mode: &str,
    version: Option<i64>,
) -> Result<Vec<Value>, ApiError> {
    let (sql, binds): (String, Binds) = match mode {
        "effective" => (
            config_sql(
                "WHERE status = 'ACTIVE'::\"CommercialConfigStatus\" \
                 AND \"effectiveFrom\" <= $1::timestamp \
                 AND (\"effectiveTo\" IS NULL OR \"effectiveTo\" > $1::timestamp) \
                 ORDER BY version DESC LIMIT 1",
            ),
            vec![some(&wall_now())],
        ),
        "version" => (
            config_sql("WHERE version = $1::int LIMIT 1"),
            vec![version.map(|v| v.to_string())],
        ),
        _ => (config_sql("ORDER BY version DESC"), Vec::new()),
    };
    let rows = fetch_json(conn, &sql, &binds).await?;
    Ok(rows.into_iter().map(config_view).collect())
}

/// GET commercial-config/frozen/plan-versions.
pub async fn frozen_plan_versions(conn: &mut PgConnection) -> Result<Value, ApiError> {
    let row = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('commercialConfigVersion', \"commercialConfigVersion\", \
         'frozenPlanVersionIds', coalesce(to_jsonb(\"frozenPlanVersionIds\"), '[]'::jsonb), \
         'runAt', to_char(\"createdAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) \
         FROM \"CommercialConfigCascadeRun\" \
         WHERE \"runType\" = 'ACTIVATION'::\"CascadeRunType\" \
         ORDER BY \"createdAt\" DESC, id DESC LIMIT 1",
        &[],
    )
    .await?;
    Ok(row.unwrap_or_else(|| {
        json!({
            "commercialConfigVersion": null,
            "frozenPlanVersionIds": [],
            "runAt": null,
        })
    }))
}

/// Commercial-config cancel/reject transition (Node messages,
/// 409 ConflictException).
pub async fn transition_commercial_config(
    conn: &mut PgConnection,
    id: &str,
    action: &str,
) -> Result<Value, ApiError> {
    let existing = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('status', status) FROM \"CommercialConfig\" \
         WHERE id = $1 LIMIT 1",
        &[some(id)],
    )
    .await?;
    let Some(existing) = existing else {
        return Err(ApiError(HttpError::not_found(format!(
            "Commercial config {id} not found"
        ))));
    };
    let status = existing["status"].as_str().unwrap_or_default().to_string();
    let (from, to, message): (&[&str], &str, String) = match action {
        "cancel" => (
            &["DRAFT", "SCHEDULED"],
            "CANCELLED",
            format!("Only a DRAFT or SCHEDULED config can be cancelled (current: {status})"),
        ),
        _ => (
            &["DRAFT"],
            "REJECTED",
            format!("Only a DRAFT config can be rejected (current: {status})"),
        ),
    };
    if !from.contains(&status.as_str()) {
        return Err(ApiError(HttpError::conflict(message)));
    }
    let placeholders = (0..from.len())
        .map(|i| format!("${}::\"CommercialConfigStatus\"", i + 4))
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!(
        "UPDATE \"CommercialConfig\" SET status = $1::\"CommercialConfigStatus\", \
         \"updatedAt\" = $2::timestamp WHERE id = $3 AND status IN ({placeholders}) \
         RETURNING {}",
        obj_json(
            "",
            &[
                ("id", V),
                ("version", V),
                ("status", V),
                ("effectiveFrom", D),
                ("effectiveTo", D),
                ("changeReason", V),
                ("immediate", V),
                ("emergencyReason", V),
                ("selfApproved", V),
                ("supersedesVersion", V),
                ("createdById", V),
                ("approvedById", V),
                ("minimumMarginPct", M),
                ("safetyBufferPct", M),
                ("tierMarginPct", M),
                ("absoluteMarginFloorPct", M),
                ("defaultOverageMode", V),
                ("defaultSoftCeilingMultiple", M),
                ("defaultHardCeilingMultiple", M),
                ("consistencyDivergencePct", M),
                ("overrideDefaultExpiryDays", V),
                ("paygIdleRatioAssumptionPct", M),
                ("paygDormancyDays", V),
                ("configChangeGraceDays", V),
                ("vatMode", V),
                ("vatRatePct", M),
                ("overheadBudgetBdt", M),
                ("createdAt", D),
                ("updatedAt", D),
            ],
        )
    );
    let mut binds: Binds = vec![some(to), some(&wall_now()), some(id)];
    for s in from {
        binds.push(some(s));
    }
    match fetch_json_one(conn, &sql, &binds).await? {
        Some(row) => Ok(config_view(row)),
        None => Err(ApiError(HttpError::conflict(message))),
    }
}

#[cfg(test)]
mod placeholder_tests {
    use super::placeholder_price;
    use serde_json::json;

    #[test]
    fn placeholder_marker_flagged() {
        assert!(placeholder_price(
            &json!({"description": "Placeholder price — set real rate"})
        ));
        assert!(!placeholder_price(&json!({"description": "Real rate"})));
        assert!(!placeholder_price(&json!({"description": null})));
    }
}
