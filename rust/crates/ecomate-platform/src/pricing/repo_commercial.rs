//! Commercial-config / rate-card / basket legs (wave 28 lane 2).
//! Config lifecycle gates reuse dto::config_action_allowed exact
//! messages; transitions are conditional claims; Decimal fields
//! bind exact text ::numeric HALF_UP once at 4dp. Basket record/
//! read persist in PlatformSetting 'pricing_basket'; fetch/remind
//! end in named conditional 501s after validation + SQL (external
//! competitor-price fetch / mail transport seams absent).

use serde_json::{Value, json};
use sqlx::PgConnection;

use super::dto::config_action_allowed;
use super::repo;
use super::repo_write::{
    bad, conflict, decimal_of, decimal_text, money_poisha, poisha_number, some,
};
use crate::error::ApiError;
use crate::rowjson::{db_err, fetch_json_one, new_id, wall_now};
use ecomate_core::error::HttpError;

const PCT_FIELDS: &[&str] = &[
    "minimumMarginPct",
    "safetyBufferPct",
    "tierMarginPct",
    "absoluteMarginFloorPct",
    "consistencyDivergencePct",
    "paygIdleRatioAssumptionPct",
];
const MULTIPLE_FIELDS: &[&str] = &["defaultSoftCeilingMultiple", "defaultHardCeilingMultiple"];
const INT_FIELDS: &[&str] = &[
    "overrideDefaultExpiryDays",
    "paygDormancyDays",
    "configChangeGraceDays",
];

async fn config_by_id(conn: &mut PgConnection, id: &str) -> Result<Option<Value>, ApiError> {
    let rows = repo::commercial_configs(conn, "history", None).await?;
    Ok(rows.into_iter().find(|r| r["id"].as_str() == Some(id)))
}

async fn effective_config(conn: &mut PgConnection) -> Result<Option<Value>, ApiError> {
    let rows = repo::commercial_configs(conn, "effective", None).await?;
    Ok(rows.into_iter().next())
}

fn parse_wall(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_end_matches('Z');
    // Accept date-only as midnight UTC.
    let candidate = if trimmed.len() == 10 {
        format!("{trimmed}T00:00:00.000")
    } else if trimmed.len() == 19 {
        format!("{trimmed}.000")
    } else {
        trimmed.to_string()
    };
    let ok = candidate.len() >= 19
        && candidate.as_bytes().get(4) == Some(&b'-')
        && candidate.as_bytes().get(7) == Some(&b'-')
        && candidate.as_bytes().get(10) == Some(&b'T');
    if ok { Some(candidate) } else { None }
}

/// POST /api/pricing/commercial-config — propose a DRAFT version.
pub async fn propose_config(
    conn: &mut PgConnection,
    actor_id: &str,
    body: &Value,
) -> Result<Value, ApiError> {
    let change_reason = body["changeReason"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let Some(change_reason) = change_reason else {
        return Err(bad("changeReason is required"));
    };
    let immediate = body["immediate"].as_bool().unwrap_or(false);
    let emergency_reason = body["emergencyReason"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if immediate && emergency_reason.is_none() {
        return Err(bad("emergencyReason is required for an immediate config"));
    }
    let effective_from = match body["effectiveFrom"].as_str() {
        Some(raw) => {
            parse_wall(raw).ok_or_else(|| bad("effectiveFrom must be an ISO date-time"))?
        }
        None => wall_now(),
    };
    let effective = effective_config(conn).await?;
    // Field values: body wins, else inherit effective, else default.
    let mut decimal_binds: Vec<(String, Option<String>)> = Vec::new();
    for field in PCT_FIELDS.iter().chain(MULTIPLE_FIELDS.iter()) {
        let raw = body.get(*field).filter(|v| !v.is_null());
        let inherited = effective
            .as_ref()
            .and_then(|e| e.get(*field))
            .filter(|v| !v.is_null());
        let value = match (raw, inherited) {
            (Some(v), _) => Some(v.clone()),
            (None, Some(v)) => Some(v.clone()),
            (None, None) => None,
        };
        let text = match value {
            Some(v) => {
                let dec = decimal_of(&v).ok_or_else(|| bad(format!("{field} must be a number")))?;
                let is_pct = PCT_FIELDS.contains(field);
                let max = if is_pct { 100.0 } else { 1000.0 };
                let as_f64 = dec.to_string().parse::<f64>().unwrap_or(-1.0);
                if as_f64 < 0.0 || as_f64 > max {
                    return Err(bad(format!("{field} must be between 0 and {max}")));
                }
                decimal_text(&v, 4)
            }
            None => Some("0".to_string()),
        };
        decimal_binds.push(((*field).to_string(), text));
    }
    let mut int_binds: Vec<(String, Option<String>)> = Vec::new();
    for field in INT_FIELDS {
        let value = body[*field]
            .as_i64()
            .or_else(|| effective.as_ref().and_then(|e| e[*field].as_i64()))
            .unwrap_or(0);
        if !(0..=3650).contains(&value) {
            return Err(bad(format!("{field} must be between 0 and 3650")));
        }
        int_binds.push(((*field).to_string(), Some(value.to_string())));
    }
    let overage_mode = body["defaultOverageMode"]
        .as_str()
        .or_else(|| {
            effective
                .as_ref()
                .and_then(|e| e["defaultOverageMode"].as_str())
        })
        .unwrap_or("BLOCK")
        .to_string();
    let vat_mode = body["vatMode"]
        .as_str()
        .or_else(|| effective.as_ref().and_then(|e| e["vatMode"].as_str()))
        .map(str::to_string);
    let vat_rate = match body.get("vatRatePct").filter(|v| !v.is_null()) {
        Some(v) => decimal_text(v, 4),
        None => effective
            .as_ref()
            .and_then(|e| e.get("vatRatePct"))
            .filter(|v| !v.is_null())
            .and_then(|v| decimal_text(v, 4)),
    };
    let overhead = match body.get("overheadBudgetBdt").filter(|v| !v.is_null()) {
        Some(v) => decimal_text(v, 2),
        None => effective
            .as_ref()
            .and_then(|e| e.get("overheadBudgetBdt"))
            .filter(|v| !v.is_null())
            .and_then(|v| decimal_text(v, 2)),
    };
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('commercial-config-version'))")
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    let version_row = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('max', COALESCE(max(version), 0)) \
         FROM \"CommercialConfig\"",
        &[],
    )
    .await?
    .ok_or_else(|| ApiError(HttpError::internal()))?;
    let version = version_row["max"].as_i64().unwrap_or(0) + 1;
    let supersedes = effective.as_ref().and_then(|e| e["version"].as_i64());
    let id = new_id();
    let now = wall_now();
    let mut cols: Vec<String> = vec![
        "\"id\"".into(),
        "version".into(),
        "status".into(),
        "\"effectiveFrom\"".into(),
        "\"effectiveTo\"".into(),
        "\"changeReason\"".into(),
        "immediate".into(),
        "\"emergencyReason\"".into(),
        "\"selfApproved\"".into(),
        "\"supersedesVersion\"".into(),
        "\"createdById\"".into(),
        "\"approvedById\"".into(),
    ];
    let mut placeholders: Vec<String> = vec![
        "$1".into(),
        "$2::int".into(),
        "'DRAFT'::\"CommercialConfigStatus\"".into(),
        "$3::timestamp".into(),
        "NULL".into(),
        "$4".into(),
        "$5".into(),
        "$6".into(),
        "false".into(),
        "$7::int".into(),
        "$8".into(),
        "NULL".into(),
    ];
    let mut binds: Vec<Option<String>> = vec![
        some(&id),
        some(&version.to_string()),
        some(&effective_from),
        some(&change_reason),
        some(&immediate.to_string()),
        emergency_reason.clone(),
        supersedes.map(|v| v.to_string()),
        some(actor_id),
    ];
    // immediate is boolean: bind text with cast.
    placeholders[6] = "$5::bool".into();
    for (field, text) in decimal_binds.iter().chain(int_binds.iter()) {
        cols.push(format!("\"{field}\""));
        binds.push(text.clone());
        let cast = if INT_FIELDS.contains(&field.as_str()) {
            "::int"
        } else {
            "::numeric"
        };
        placeholders.push(format!("${}{cast}", binds.len()));
    }
    cols.push("\"defaultOverageMode\"".into());
    binds.push(some(&overage_mode));
    placeholders.push(format!("${}", binds.len()));
    cols.push("\"vatMode\"".into());
    binds.push(vat_mode.clone());
    placeholders.push(format!("${}", binds.len()));
    cols.push("\"vatRatePct\"".into());
    binds.push(vat_rate.clone());
    placeholders.push(format!("${}::numeric", binds.len()));
    cols.push("\"overheadBudgetBdt\"".into());
    binds.push(overhead.clone());
    placeholders.push(format!("${}::numeric", binds.len()));
    cols.push("\"createdAt\"".into());
    binds.push(some(&now));
    placeholders.push(format!("${}::timestamp", binds.len()));
    cols.push("\"updatedAt\"".into());
    placeholders.push(format!("${}::timestamp", binds.len()));
    let sql = format!(
        "INSERT INTO \"CommercialConfig\" ({}) VALUES ({}) RETURNING to_jsonb(id)",
        cols.join(", "),
        placeholders.join(", ")
    );
    let inserted = fetch_json_one(conn, &sql, &binds).await?;
    if inserted.is_none() {
        return Err(ApiError(HttpError::internal()));
    }
    config_by_id(conn, &id)
        .await?
        .ok_or_else(|| ApiError(HttpError::internal()))
}

async fn supersede_active(
    conn: &mut PgConnection,
    keep_id: &str,
    effective_from_wall: &str,
) -> Result<(), ApiError> {
    sqlx::query(
        "UPDATE \"CommercialConfig\" \
         SET status = 'SUPERSEDED'::\"CommercialConfigStatus\", \
         \"effectiveTo\" = $1::timestamp, \"updatedAt\" = $2::timestamp \
         WHERE status = 'ACTIVE'::\"CommercialConfigStatus\" AND id <> $3",
    )
    .bind(effective_from_wall)
    .bind(wall_now())
    .bind(keep_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

/// POST /api/pricing/commercial-config/{id}/approve — DRAFT claim
/// to SCHEDULED (future) or ACTIVE (due/immediate, superseding).
pub async fn approve_config(
    conn: &mut PgConnection,
    id: &str,
    actor_id: &str,
) -> Result<Value, ApiError> {
    let config = config_by_id(conn, id).await?.ok_or_else(|| {
        ApiError(HttpError::not_found(format!(
            "Commercial config {id} not found"
        )))
    })?;
    let status = config["status"].as_str().unwrap_or_default();
    let parsed =
        super::dto::ConfigStatus::parse(status).ok_or_else(|| ApiError(HttpError::internal()))?;
    config_action_allowed("approve", parsed).map_err(conflict)?;
    let effective_from = config["effectiveFrom"]
        .as_str()
        .unwrap_or_default()
        .trim_end_matches('Z')
        .to_string();
    let immediate = config["immediate"].as_bool() == Some(true);
    let now = wall_now();
    let due = immediate || effective_from <= now;
    let target = if due { "ACTIVE" } else { "SCHEDULED" };
    let self_approved = config["createdById"].as_str() == Some(actor_id);
    let claimed = fetch_json_one(
        conn,
        "UPDATE \"CommercialConfig\" \
         SET status = $1::\"CommercialConfigStatus\", \
         \"approvedById\" = $2, \"selfApproved\" = $3::bool, \
         \"updatedAt\" = $4::timestamp \
         WHERE id = $5 AND status = 'DRAFT'::\"CommercialConfigStatus\" \
         RETURNING to_jsonb(id)",
        &[
            some(target),
            some(actor_id),
            some(&self_approved.to_string()),
            some(&now),
            some(id),
        ],
    )
    .await?;
    if claimed.is_none() {
        return Err(conflict(format!(
            "Only a DRAFT config can be approved (current: {status})"
        )));
    }
    if due {
        supersede_active(conn, id, &effective_from).await?;
    }
    config_by_id(conn, id)
        .await?
        .ok_or_else(|| ApiError(HttpError::internal()))
}

/// POST /api/pricing/commercial-config/{id}/activate — SCHEDULED
/// claim to ACTIVE, superseding the current active config.
pub async fn activate_config(conn: &mut PgConnection, id: &str) -> Result<Value, ApiError> {
    let config = config_by_id(conn, id).await?.ok_or_else(|| {
        ApiError(HttpError::not_found(format!(
            "Commercial config {id} not found"
        )))
    })?;
    let status = config["status"].as_str().unwrap_or_default();
    let parsed =
        super::dto::ConfigStatus::parse(status).ok_or_else(|| ApiError(HttpError::internal()))?;
    config_action_allowed("activate", parsed).map_err(conflict)?;
    let now = wall_now();
    let claimed = fetch_json_one(
        conn,
        "UPDATE \"CommercialConfig\" \
         SET status = 'ACTIVE'::\"CommercialConfigStatus\", \
         \"effectiveFrom\" = LEAST(\"effectiveFrom\", $1::timestamp), \
         \"updatedAt\" = $1::timestamp \
         WHERE id = $2 AND status = 'SCHEDULED'::\"CommercialConfigStatus\" \
         RETURNING to_jsonb(id)",
        &[some(&now), some(id)],
    )
    .await?;
    if claimed.is_none() {
        return Err(conflict(format!(
            "Only a SCHEDULED config can be activated (current: {status})"
        )));
    }
    supersede_active(conn, id, &now).await?;
    config_by_id(conn, id)
        .await?
        .ok_or_else(|| ApiError(HttpError::internal()))
}

/// POST /api/pricing/commercial-config/{id}/preview — diff vs the
/// effective config + affected-surface counts (no writes).
pub async fn preview_config(conn: &mut PgConnection, id: &str) -> Result<Value, ApiError> {
    let config = config_by_id(conn, id).await?.ok_or_else(|| {
        ApiError(HttpError::not_found(format!(
            "Commercial config {id} not found"
        )))
    })?;
    let status = config["status"].as_str().unwrap_or_default();
    let parsed =
        super::dto::ConfigStatus::parse(status).ok_or_else(|| ApiError(HttpError::internal()))?;
    config_action_allowed("preview", parsed).map_err(conflict)?;
    let effective = effective_config(conn).await?;
    let mut changes: Vec<Value> = Vec::new();
    for field in PCT_FIELDS
        .iter()
        .chain(MULTIPLE_FIELDS.iter())
        .chain(INT_FIELDS.iter())
        .chain(
            [
                "defaultOverageMode",
                "vatMode",
                "vatRatePct",
                "overheadBudgetBdt",
            ]
            .iter(),
        )
    {
        let from = effective
            .as_ref()
            .map(|e| e[*field].clone())
            .unwrap_or(Value::Null);
        let to = config[*field].clone();
        if from != to {
            changes.push(json!({ "field": field, "from": from, "to": to }));
        }
    }
    let affected = fetch_json_one(
        conn,
        "SELECT jsonb_build_object( \
           'planVersions', (SELECT count(*) FROM \"PlanVersion\" \
             WHERE \"archivedAt\" IS NULL), \
           'tenants', (SELECT count(*) FROM \"Tenant\" \
             WHERE status <> 'DELETED'::\"TenantStatus\"), \
           'subscriptions', (SELECT count(*) FROM \"Subscription\" \
             WHERE status IN ('ACTIVE'::\"SubscriptionStatus\", \
               'TRIAL'::\"SubscriptionStatus\", \
               'PAST_DUE'::\"SubscriptionStatus\")), \
           'rateCardEntries', (SELECT count(*) FROM \"RateCardEntry\" e \
             JOIN \"RateCard\" rc ON rc.id = e.\"rateCardId\" \
             WHERE rc.status = 'ACTIVE'::\"RateCardStatus\"))",
        &[],
    )
    .await?
    .unwrap_or_else(|| json!({}));
    Ok(json!({
        "config": config,
        "effective": effective,
        "changes": changes,
        "affected": affected,
    }))
}

/// POST /api/pricing/rate-cards — create a DRAFT card + entries.
pub async fn create_rate_card(
    conn: &mut PgConnection,
    actor_id: &str,
    body: &Value,
) -> Result<Value, ApiError> {
    let effective_from = match body["effectiveFrom"].as_str() {
        Some(raw) => {
            parse_wall(raw).ok_or_else(|| bad("effectiveFrom must be an ISO date-time"))?
        }
        None => wall_now(),
    };
    let source = body["source"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("MANUAL")
        .to_string();
    let entries = match body.get("entries") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => items.clone(),
        Some(_) => return Err(bad("entries must be an array")),
    };
    if entries.len() > 500 {
        return Err(bad("entries must contain at most 500 items"));
    }
    // Validate entries before any write.
    struct Entry {
        binds: Vec<Option<String>>,
    }
    let mut parsed_entries: Vec<Entry> = Vec::new();
    for entry in &entries {
        let meter_key = entry["meterKey"].as_str().unwrap_or_default().trim();
        if meter_key.is_empty() || meter_key.len() > 64 {
            return Err(bad("each entry needs a meterKey"));
        }
        let decimal_field = |name: &str| -> Result<Option<String>, ApiError> {
            match entry.get(name).filter(|v| !v.is_null()) {
                None => Ok(None),
                Some(v) => decimal_text(v, 6)
                    .map(Some)
                    .ok_or_else(|| bad(format!("entry {name} must be a number"))),
            }
        };
        let unit_cost = decimal_field("unitCost")?
            .filter(|t| !t.starts_with('-'))
            .ok_or_else(|| bad("each entry needs a non-negative unitCost"))?;
        parsed_entries.push(Entry {
            binds: vec![
                some(meter_key),
                some(&unit_cost),
                decimal_field("mcIdle")?,
                decimal_field("mcSat")?,
                decimal_field("variableSharePct")?,
                entry["bindingPool"].as_str().map(str::to_string),
                entry["utilisationBand"].as_str().map(str::to_string),
                decimal_field("stepCostBdt")?,
                entry["stepCapacity"].as_i64().map(|v| v.to_string()),
                entry["derivationMethod"].as_str().map(str::to_string),
                entry["poolRef"].as_str().map(str::to_string),
                entry["retryFactorApplied"].as_bool().map(|v| v.to_string()),
                entry["confidence"].as_str().map(str::to_string),
                entry["window"].as_str().map(str::to_string),
                decimal_field("derivedValue")?,
                decimal_field("drift")?,
                entry
                    .get("phasingSchedule")
                    .filter(|v| !v.is_null())
                    .map(|v| v.to_string()),
            ],
        });
    }
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('rate-card-version'))")
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    let version_row = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('max', COALESCE(max(version), 0)) FROM \"RateCard\"",
        &[],
    )
    .await?
    .ok_or_else(|| ApiError(HttpError::internal()))?;
    let version = version_row["max"].as_i64().unwrap_or(0) + 1;
    let card_id = new_id();
    let now = wall_now();
    sqlx::query(
        "INSERT INTO \"RateCard\" (\"id\", \"version\", \"status\", \"effectiveFrom\", \
         \"effectiveTo\", \"source\", \"createdById\", \"createdAt\", \"updatedAt\") \
         VALUES ($1, $2::int, 'DRAFT'::\"RateCardStatus\", $3::timestamp, NULL, \
         $4, $5, $6::timestamp, $6::timestamp)",
    )
    .bind(&card_id)
    .bind(version.to_string())
    .bind(&effective_from)
    .bind(&source)
    .bind(actor_id)
    .bind(&now)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    for entry in parsed_entries {
        let mut binds: Vec<Option<String>> = vec![some(&new_id()), some(&card_id)];
        binds.extend(entry.binds);
        binds.push(some(&now));
        let sql = format!(
            "INSERT INTO \"RateCardEntry\" (\"id\", \"rateCardId\", \"meterKey\", \
             \"unitCost\", \"mcIdle\", \"mcSat\", \"variableSharePct\", \
             \"bindingPool\", \"utilisationBand\", \"stepCostBdt\", \
             \"stepCapacity\", \"derivationMethod\", \"poolRef\", \
             \"retryFactorApplied\", \"confidence\", \"window\", \
             \"derivedValue\", \"drift\", \"phasingSchedule\", \
             \"createdAt\", \"updatedAt\") VALUES \
             ($1, $2, $3, $4::numeric, $5::numeric, $6::numeric, $7::numeric, \
             $8, $9, $10::numeric, $11::int, $12, $13, $14::bool, $15, $16, \
             $17::numeric, $18::numeric, $19::jsonb, ${}::timestamp, ${}::timestamp)",
            binds.len(),
            binds.len()
        );
        let inserted =
            fetch_json_one(conn, &format!("{sql} RETURNING to_jsonb(id)"), &binds).await?;
        if inserted.is_none() {
            return Err(ApiError(HttpError::internal()));
        }
    }
    let cards = repo::rate_cards(conn, "history").await?;
    cards
        .into_iter()
        .find(|c| c["id"].as_str() == Some(card_id.as_str()))
        .ok_or_else(|| ApiError(HttpError::internal()))
}

async fn basket_stored(conn: &mut PgConnection) -> Result<Value, ApiError> {
    let row = fetch_json_one(
        conn,
        "SELECT value FROM \"PlatformSetting\" WHERE key = 'pricing_basket' LIMIT 1",
        &[],
    )
    .await?;
    Ok(match row {
        Some(Value::String(s)) => serde_json::from_str(&s).unwrap_or_else(|_| json!({})),
        Some(v) => v,
        None => json!({}),
    })
}

fn basket_view(stored: &Value) -> Value {
    let items = stored["items"].as_array().cloned().unwrap_or_default();
    let total_poisha: i128 = items
        .iter()
        .map(|item| item.get("price").and_then(money_poisha).unwrap_or(0).max(0))
        .sum();
    json!({
        "items": items,
        "itemCount": items.len(),
        "totalPrice": poisha_number(total_poisha),
        "recordedAt": stored["recordedAt"],
        "recordedBy": stored["recordedBy"],
    })
}

/// GET /api/pricing/basket
pub async fn get_basket(conn: &mut PgConnection) -> Result<Value, ApiError> {
    let stored = basket_stored(conn).await?;
    Ok(basket_view(&stored))
}

/// POST /api/pricing/basket/record — persist the recorded basket.
pub async fn record_basket(
    conn: &mut PgConnection,
    actor_id: &str,
    body: &Value,
) -> Result<Value, ApiError> {
    let items = match body.get("items") {
        Some(Value::Array(items)) => items.clone(),
        _ => return Err(bad("items must be an array")),
    };
    if items.is_empty() || items.len() > 200 {
        return Err(bad("items must contain between 1 and 200 entries"));
    }
    let mut normalised: Vec<Value> = Vec::new();
    for item in &items {
        let name = item["name"].as_str().unwrap_or_default().trim();
        if name.is_empty() {
            return Err(bad("each basket item needs a name"));
        }
        let price = item
            .get("price")
            .and_then(money_poisha)
            .filter(|p| *p >= 0)
            .ok_or_else(|| bad("each basket item needs a non-negative price"))?;
        let url = item["url"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(url) = url
            && !url.starts_with("https://")
            && !url.starts_with("http://")
        {
            return Err(bad("basket item url must be http(s)"));
        }
        normalised.push(json!({
            "name": name,
            "competitor": item["competitor"],
            "price": poisha_number(price),
            "currency": item["currency"].as_str().unwrap_or("BDT"),
            "url": url,
            "note": item["note"],
        }));
    }
    let stored = json!({
        "items": normalised,
        "recordedAt": format!("{}Z", wall_now()),
        "recordedBy": actor_id,
    });
    sqlx::query(
        "INSERT INTO \"PlatformSetting\" (key, value, \"updatedAt\") \
         VALUES ('pricing_basket', $1::jsonb, now()) \
         ON CONFLICT (key) DO UPDATE \
         SET value = EXCLUDED.value, \"updatedAt\" = EXCLUDED.\"updatedAt\"",
    )
    .bind(stored.to_string())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(basket_view(&stored))
}

/// POST /api/pricing/basket/fetch — validation + SQL probe, then
/// the named conditional 501 (external fetch seam).
pub async fn fetch_basket(conn: &mut PgConnection, body: &Value) -> Result<Value, ApiError> {
    if let Some(urls) = body.get("urls") {
        let urls = urls
            .as_array()
            .ok_or_else(|| bad("urls must be an array"))?;
        for url in urls {
            let url = url.as_str().unwrap_or_default();
            if !url.starts_with("https://") && !url.starts_with("http://") {
                return Err(bad("urls must be http(s) URLs"));
            }
        }
    }
    let stored = basket_stored(conn).await?;
    let _ = basket_view(&stored);
    Err(ApiError::not_ported(
        "Pricing basket fetch (external competitor-price fetch seam)",
    ))
}

/// POST /api/pricing/basket/remind — validation + SQL probe, then
/// the named conditional 501 (mail transport seam).
pub async fn remind_basket(conn: &mut PgConnection, body: &Value) -> Result<Value, ApiError> {
    if let Some(email) = body["email"].as_str()
        && !(email.contains('@') && email.contains('.'))
    {
        return Err(bad("email must be a valid email address"));
    }
    let stored = basket_stored(conn).await?;
    let view = basket_view(&stored);
    if view["itemCount"].as_u64().unwrap_or(0) == 0 {
        return Err(bad("Record a basket before sending a reminder"));
    }
    Err(ApiError::not_ported(
        "Pricing basket reminder (mail transport seam)",
    ))
}
