//! Provider basket (Node provider-basket.service + parsers):
//! ProviderPrice rows, median targeted rate (suggestion only),
//! stale-provider review, API fetch (Hetzner/DigitalOcean/Vultr)
//! and superadmin reminder mail. Tokens are per-call operator
//! secrets: never logged, stored or returned. External HTTP and
//! mail run outside DB transactions; each fetched price records
//! in its own write tx, per-provider failures reported not thrown.

use std::collections::BTreeSet;
use std::str::FromStr;
use std::time::Duration;

use ecomate_core::error::HttpError;
use rust_decimal::Decimal;
use serde_json::{Map, Value, json};
use sqlx::PgConnection;

use crate::error::ApiError;
use crate::metered::{
    dec_js_string, dec_json, dec_of_number, dec_of_text, iso_ms, now_ms, round2_dec, wall_ms,
};
use crate::operator::OperatorContext;
use crate::rowjson::{db_err, new_id};
use crate::state::PlatformState;

pub(crate) const BASKET_PROVIDERS: [&str; 7] = [
    "hetzner",
    "digitalocean",
    "vultr",
    "linode",
    "contabo",
    "ovh",
    "hostinger",
];
pub(crate) const STALE_DAYS: i64 = 30;
const DAY_MS: i64 = 86_400_000;

fn bad(message: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(message))
}

#[derive(Debug, Clone)]
pub(crate) struct BasketRow {
    pub provider: String,
    pub spec_key: String,
    pub amount_bdt: Decimal,
    pub currency: String,
    pub source: String,
    /// Epoch millis; None = stored NULL (Node insert quirk).
    pub fetched_at_ms: Option<i64>,
}

async fn provider_price_rows(conn: &mut PgConnection) -> Result<Vec<BasketRow>, ApiError> {
    let rows: Vec<(String, String, String, String, String, Option<i64>)> = sqlx::query_as(
        r#"SELECT provider, "specKey", "amountBdt"::text, currency,
             source::text,
             (extract(epoch from ("fetchedAt" AT TIME ZONE 'UTC')) * 1000)::bigint
           FROM "ProviderPrice"
           ORDER BY "fetchedAt" DESC NULLS LAST, id DESC"#,
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(rows
        .into_iter()
        .map(
            |(provider, spec_key, amount, currency, source, fetched_at_ms)| BasketRow {
                provider,
                spec_key,
                amount_bdt: dec_of_text(&amount).unwrap_or(Decimal::ZERO),
                currency,
                source,
                fetched_at_ms,
            },
        )
        .collect())
}

/// Latest row per (provider, specKey) in Node read order.
pub(crate) fn latest_rows(rows: Vec<BasketRow>) -> Vec<BasketRow> {
    let mut seen: Vec<(String, String)> = Vec::new();
    let mut latest = Vec::new();
    for row in rows {
        let key = (row.provider.clone(), row.spec_key.clone());
        if seen.contains(&key) {
            continue;
        }
        seen.push(key);
        latest.push(row);
    }
    latest
}

/// Node suggestTargetedRate: median of finite positive amounts.
pub(crate) fn median(amounts: &[Decimal]) -> Option<Decimal> {
    let mut values: Vec<Decimal> = amounts
        .iter()
        .copied()
        .filter(|d| *d > Decimal::ZERO)
        .collect();
    if values.is_empty() {
        return None;
    }
    values.sort();
    let mid = values.len() / 2;
    if values.len() % 2 == 1 {
        Some(values[mid])
    } else {
        Some((values[mid - 1] + values[mid]) / Decimal::from(2))
    }
}

/// Node findStaleProviders. A stored NULL fetchedAt reads as the
/// epoch in Node (`new Date(null)`), so it is always stale.
pub(crate) fn stale_providers(latest: &[BasketRow], now: i64) -> Vec<String> {
    let cutoff = now - STALE_DAYS * DAY_MS;
    let mut stale: BTreeSet<String> = BTreeSet::new();
    for row in latest {
        if row.source != "MANUAL" && row.source != "QUOTE" {
            continue;
        }
        if row.fetched_at_ms.unwrap_or(0) < cutoff {
            stale.insert(row.provider.clone());
        }
    }
    let known: BTreeSet<&str> = latest.iter().map(|r| r.provider.as_str()).collect();
    for provider in BASKET_PROVIDERS {
        if !known.contains(provider) {
            stale.insert(provider.to_string());
        }
    }
    stale.into_iter().collect()
}

pub(crate) fn overview_value(latest: &[BasketRow], now: i64) -> Value {
    let mut spec_keys: Vec<String> = Vec::new();
    for row in latest {
        if !spec_keys.contains(&row.spec_key) {
            spec_keys.push(row.spec_key.clone());
        }
    }
    let mut targeted = Map::new();
    for spec_key in &spec_keys {
        let amounts: Vec<Decimal> = latest
            .iter()
            .filter(|r| &r.spec_key == spec_key)
            .map(|r| r.amount_bdt)
            .collect();
        targeted.insert(
            spec_key.clone(),
            median(&amounts).map(dec_json).unwrap_or(Value::Null),
        );
    }
    json!({
        "latest": latest.iter().map(|row| json!({
            "provider": row.provider,
            "specKey": row.spec_key,
            "amountBdt": dec_json(row.amount_bdt),
            "currency": row.currency,
            "source": row.source,
            // Node: new Date(null) serializes as the epoch.
            "fetchedAt": iso_ms(row.fetched_at_ms.unwrap_or(0)),
        })).collect::<Vec<_>>(),
        "targetedBySpec": Value::Object(targeted),
        "stale": stale_providers(latest, now),
        "staleDays": STALE_DAYS,
    })
}

pub(crate) async fn overview(conn: &mut PgConnection) -> Result<Value, ApiError> {
    let latest = latest_rows(provider_price_rows(conn).await?);
    Ok(overview_value(&latest, now_ms()))
}

// ── record ─────────────────────────────────────────────────────

#[derive(Debug, Clone)]
pub(crate) struct RecordInput {
    pub provider: String,
    pub spec_key: String,
    pub amount_bdt: Decimal,
    pub currency: String,
    pub source: String,
    pub notes: Option<String>,
}

/// DTO + service validation, Node messages. DTO layer first
/// (class-validator shapes), then service rules verbatim.
pub(crate) fn validate_record(body: &Value) -> Result<RecordInput, ApiError> {
    let provider = body
        .get("provider")
        .and_then(Value::as_str)
        .ok_or_else(|| bad("provider must be a string"))?;
    let spec_key = body
        .get("specKey")
        .and_then(Value::as_str)
        .ok_or_else(|| bad("specKey must be a string"))?;
    let amount = dec_of_number(body.get("amountBdt"))
        .ok_or_else(|| bad("amountBdt must be a number conforming to the specified constraints"))?;
    if amount < Decimal::ZERO {
        return Err(bad("amountBdt must not be less than 0"));
    }
    let currency = match body.get("currency") {
        None | Some(Value::Null) => "BDT".to_string(),
        Some(v) => v
            .as_str()
            .ok_or_else(|| bad("currency must be a string"))?
            .to_string(),
    };
    let source = body
        .get("source")
        .and_then(Value::as_str)
        .filter(|s| ["API", "MANUAL", "QUOTE"].contains(s))
        .ok_or_else(|| bad("source must be one of the following values: API, MANUAL, QUOTE"))?;
    let is_renewal = match body.get("isRenewalPrice") {
        None | Some(Value::Null) => None,
        Some(v) => Some(
            v.as_bool()
                .ok_or_else(|| bad("isRenewalPrice must be a boolean value"))?,
        ),
    };
    let notes = match body.get("notes") {
        None | Some(Value::Null) => None,
        Some(v) => Some(
            v.as_str()
                .ok_or_else(|| bad("notes must be a string"))?
                .to_string(),
        ),
    };
    validate_record_input(
        provider, spec_key, amount, currency, source, is_renewal, notes,
    )
}

fn validate_record_input(
    provider: &str,
    spec_key: &str,
    amount_bdt: Decimal,
    currency: String,
    source: &str,
    is_renewal_price: Option<bool>,
    notes: Option<String>,
) -> Result<RecordInput, ApiError> {
    if provider.trim().is_empty() || spec_key.trim().is_empty() {
        return Err(bad("provider and specKey are required"));
    }
    if amount_bdt <= Decimal::ZERO {
        return Err(bad("amountBdt must be a positive number"));
    }
    if !["API", "MANUAL", "QUOTE"].contains(&source) {
        return Err(bad("source must be API, MANUAL or QUOTE"));
    }
    if is_renewal_price == Some(false) {
        return Err(bad(
            "The basket stores RENEWAL prices only — never promo prices",
        ));
    }
    Ok(RecordInput {
        provider: provider.trim().to_string(),
        spec_key: spec_key.trim().to_string(),
        amount_bdt,
        currency,
        source: source.to_string(),
        notes,
    })
}

/// Node insertProviderPrice: fetchedAt NULL (kept verbatim —
/// overview reads it back as the epoch, stale logic as ancient),
/// amount HALF_UP 2dp at the persist boundary.
pub(crate) async fn record_price(
    conn: &mut PgConnection,
    actor_id: &str,
    input: &RecordInput,
) -> Result<Value, ApiError> {
    let now = now_ms();
    #[allow(clippy::type_complexity)]
    let row: (
        String,
        String,
        String,
        String,
        String,
        String,
        Option<i64>,
        bool,
        Option<String>,
        Option<String>,
        i64,
        i64,
    ) = sqlx::query_as(
        r#"INSERT INTO "ProviderPrice"
             (id, provider, "specKey", "amountBdt", currency, source,
              "fetchedAt", "isRenewalPrice", notes, "createdById",
              "createdAt", "updatedAt")
           VALUES ($1, $2, $3, $4::numeric, $5,
                   $6::"ProviderPriceSource", NULL, true, $7, $8,
                   $9::timestamp, $9::timestamp)
           RETURNING id, provider, "specKey", "amountBdt"::text,
             currency, source::text,
             (extract(epoch from ("fetchedAt" AT TIME ZONE 'UTC')) * 1000)::bigint,
             "isRenewalPrice", notes, "createdById",
             (extract(epoch from ("createdAt" AT TIME ZONE 'UTC')) * 1000)::bigint,
             (extract(epoch from ("updatedAt" AT TIME ZONE 'UTC')) * 1000)::bigint"#,
    )
    .bind(new_id())
    .bind(&input.provider)
    .bind(&input.spec_key)
    .bind(format!("{:.2}", round2_dec(input.amount_bdt)))
    .bind(&input.currency)
    .bind(&input.source)
    .bind(input.notes.as_deref())
    .bind(actor_id)
    .bind(wall_ms(now))
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let (
        id,
        provider,
        spec_key,
        amount,
        currency,
        source,
        fetched_at_ms,
        is_renewal,
        notes,
        created_by_id,
        created_ms,
        updated_ms,
    ) = row;
    Ok(json!({
        "id": id,
        "provider": provider,
        "specKey": spec_key,
        "amountBdt": dec_json(dec_of_text(&amount).unwrap_or(Decimal::ZERO)),
        "currency": currency,
        "source": source,
        "fetchedAt": fetched_at_ms.map(iso_ms),
        "isRenewalPrice": is_renewal,
        "notes": notes,
        "createdById": created_by_id,
        "createdAt": iso_ms(created_ms),
        "updatedAt": iso_ms(updated_ms),
    }))
}

// ── fetch from provider APIs ───────────────────────────────────

/// Node Number(value) for parser fields: JSON number or numeric
/// string; anything else is NaN -> None here.
fn parser_number(v: Option<&Value>) -> Option<Decimal> {
    match v {
        Some(Value::Number(n)) => Decimal::from_str(&n.to_string()).ok(),
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                // Number("") === 0 in JS; parsers then reject <= 0.
                return Some(Decimal::ZERO);
            }
            Decimal::from_str(trimmed).ok()
        }
        Some(Value::Bool(b)) => Some(if *b { Decimal::ONE } else { Decimal::ZERO }),
        Some(Value::Null) => Some(Decimal::ZERO),
        _ => None,
    }
    .filter(|d| *d > Decimal::ZERO)
}

pub(crate) fn parse_hetzner(payload: &Value, server_type: &str) -> Option<Decimal> {
    let types = payload.get("pricing")?.get("server_types")?.as_array()?;
    let matched = types.iter().find(|entry| {
        entry
            .get("server_type")
            .and_then(|s| s.get("name"))
            .and_then(Value::as_str)
            == Some(server_type)
    })?;
    let net = matched
        .get("prices")?
        .as_array()?
        .first()?
        .get("price_monthly")?
        .get("net");
    parser_number(net)
}

pub(crate) fn parse_digitalocean(payload: &Value, slug: &str) -> Option<Decimal> {
    let sizes = payload.get("sizes")?.as_array()?;
    let matched = sizes
        .iter()
        .find(|size| size.get("slug").and_then(Value::as_str) == Some(slug))?;
    parser_number(matched.get("price_monthly"))
}

pub(crate) fn parse_vultr(payload: &Value, plan_id: &str) -> Option<Decimal> {
    let plans = payload.get("plans")?.as_array()?;
    let matched = plans
        .iter()
        .find(|plan| plan.get("id").and_then(Value::as_str) == Some(plan_id))?;
    parser_number(matched.get("price_per_month"))
}

struct FetchPlan {
    provider: &'static str,
    url: &'static str,
    token: Option<String>,
    spec_name: String,
    spec_key: String,
    fx_rate: Decimal,
    fx_currency: &'static str,
}

fn fetch_string(obj: &Map<String, Value>, field: &str, prefix: &str) -> Result<String, ApiError> {
    obj.get(field)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| bad(format!("{prefix}.{field} must be a string")))
}

fn fetch_fx(obj: &Map<String, Value>, field: &str, prefix: &str) -> Result<Decimal, ApiError> {
    let fx = dec_of_number(obj.get(field)).ok_or_else(|| {
        bad(format!(
            "{prefix}.{field} must be a number conforming to the specified constraints"
        ))
    })?;
    if fx < Decimal::ZERO {
        return Err(bad(format!("{prefix}.{field} must not be less than 0")));
    }
    Ok(fx)
}

/// BasketFetchDto validation (nested class-validator shapes).
fn validate_fetch_plan(body: &Value) -> Result<Vec<FetchPlan>, ApiError> {
    let mut plans = Vec::new();
    if let Some(raw) = body.get("hetzner").filter(|v| !v.is_null()) {
        let obj = raw
            .as_object()
            .ok_or_else(|| bad("hetzner must be an object"))?;
        plans.push(FetchPlan {
            provider: "hetzner",
            url: "https://api.hetzner.cloud/v1/pricing",
            token: Some(fetch_string(obj, "token", "hetzner")?),
            spec_name: fetch_string(obj, "serverType", "hetzner")?,
            spec_key: fetch_string(obj, "specKey", "hetzner")?,
            fx_rate: fetch_fx(obj, "fxRateBdtPerEur", "hetzner")?,
            fx_currency: "EUR",
        });
    }
    if let Some(raw) = body.get("digitalocean").filter(|v| !v.is_null()) {
        let obj = raw
            .as_object()
            .ok_or_else(|| bad("digitalocean must be an object"))?;
        plans.push(FetchPlan {
            provider: "digitalocean",
            url: "https://api.digitalocean.com/v2/sizes?per_page=200",
            token: Some(fetch_string(obj, "token", "digitalocean")?),
            spec_name: fetch_string(obj, "slug", "digitalocean")?,
            spec_key: fetch_string(obj, "specKey", "digitalocean")?,
            fx_rate: fetch_fx(obj, "fxRateBdtPerUsd", "digitalocean")?,
            fx_currency: "USD",
        });
    }
    if let Some(raw) = body.get("vultr").filter(|v| !v.is_null()) {
        let obj = raw
            .as_object()
            .ok_or_else(|| bad("vultr must be an object"))?;
        plans.push(FetchPlan {
            provider: "vultr",
            url: "https://api.vultr.com/v2/plans",
            token: None,
            spec_name: fetch_string(obj, "planId", "vultr")?,
            spec_key: fetch_string(obj, "specKey", "vultr")?,
            fx_rate: fetch_fx(obj, "fxRateBdtPerUsd", "vultr")?,
            fx_currency: "USD",
        });
    }
    Ok(plans)
}

async fn fetch_one_price(plan: &FetchPlan) -> Result<Decimal, String> {
    let headers: Vec<(&str, String)> = match &plan.token {
        Some(token) => vec![("authorization", format!("Bearer {token}"))],
        None => Vec::new(),
    };
    let response = crate::proxy::forward(
        "GET",
        plan.url,
        &headers,
        None,
        Duration::from_millis(8_000),
    )
    .await?;
    if !(200..300).contains(&response.status) {
        return Err(match plan.provider {
            "hetzner" => format!("Hetzner pricing API HTTP {}", response.status),
            "digitalocean" => format!("DigitalOcean sizes API HTTP {}", response.status),
            _ => format!("Vultr plans API HTTP {}", response.status),
        });
    }
    let payload: Value = serde_json::from_slice(&response.body)
        .map_err(|_| "provider returned invalid JSON".to_string())?;
    let monthly = match plan.provider {
        "hetzner" => parse_hetzner(&payload, &plan.spec_name),
        "digitalocean" => parse_digitalocean(&payload, &plan.spec_name),
        _ => parse_vultr(&payload, &plan.spec_name),
    };
    monthly
        .map(|price| price * plan.fx_rate)
        .ok_or_else(|| match plan.provider {
            "hetzner" => format!("server type {} not in Hetzner pricing", plan.spec_name),
            "digitalocean" => format!("size {} not in DigitalOcean sizes", plan.spec_name),
            _ => format!("plan {} not in Vultr plans", plan.spec_name),
        })
}

/// Node fetchFromApis: order hetzner, digitalocean, vultr;
/// per-provider result, never thrown.
pub(crate) async fn fetch_from_apis(
    state: &PlatformState,
    op: &OperatorContext,
    body: &Value,
) -> Result<Value, ApiError> {
    let plans = validate_fetch_plan(body)?;
    let mut results: Vec<Value> = Vec::new();
    for plan in &plans {
        results.push(fetch_one(state, op, plan).await);
    }
    Ok(json!({"results": results}))
}

async fn fetch_one(state: &PlatformState, op: &OperatorContext, plan: &FetchPlan) -> Value {
    let provider = plan.provider;
    if plan.fx_rate <= Decimal::ZERO {
        return json!({
            "provider": provider,
            "ok": false,
            "error": format!("no FX rate supplied for {}", plan.fx_currency),
        });
    }
    let amount_bdt = match fetch_one_price(plan).await {
        Ok(raw) => round2_dec(raw),
        Err(error) => return json!({"provider": provider, "ok": false, "error": error}),
    };
    if amount_bdt <= Decimal::ZERO {
        return json!({
            "provider": provider,
            "ok": false,
            "error": "provider returned a non-positive price",
        });
    }
    let input = match validate_record_input(
        provider,
        &plan.spec_key,
        amount_bdt,
        "BDT".to_string(),
        "API",
        None,
        Some(format!(
            "fetched {}, FX {}→BDT {}",
            iso_ms(now_ms()),
            plan.fx_currency,
            dec_js_string(plan.fx_rate)
        )),
    ) {
        Ok(input) => input,
        Err(e) => {
            return json!({
                "provider": provider,
                "ok": false,
                "error": e.0.message.as_str().unwrap_or("fetch failed"),
            });
        }
    };
    let actor_id = op.id.clone();
    let recorded = state
        .write(op, "pricing.basket.fetch.record", |conn| {
            Box::pin(async move { record_price(conn, &actor_id, &input).await })
        })
        .await;
    match recorded {
        Ok(_) => json!({
            "provider": provider,
            "ok": true,
            "amountBdt": dec_json(amount_bdt),
        }),
        Err(e) => json!({
            "provider": provider,
            "ok": false,
            "error": e.0.message.as_str().unwrap_or("fetch failed"),
        }),
    }
}

// ── remind ─────────────────────────────────────────────────────

fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// Node sendStaleReminders: stale set + ACTIVE superadmins +
/// SMTP config read in one read tx, mail outside it. Unconfigured
/// SMTP mirrors Node deliver(): production fails per recipient
/// with the Node message; non-production logs and counts as
/// emailed (dev fallback), flagged in the lane report.
pub(crate) async fn send_stale_reminders(
    state: &PlatformState,
    op: &OperatorContext,
) -> Result<Value, ApiError> {
    let (stale, admins, rows) = state
        .read(op, "pricing.basket.remind.read", |conn| {
            Box::pin(async move {
                let latest = latest_rows(provider_price_rows(conn).await?);
                let stale = stale_providers(&latest, now_ms());
                let admins: Vec<(String,)> = sqlx::query_as(
                    r#"SELECT email FROM "PlatformUser"
                       WHERE role = 'SUPERADMIN'::"PlatformUserRole"
                         AND status = 'ACTIVE'::"PlatformUserStatus"
                       ORDER BY email ASC"#,
                )
                .fetch_all(&mut *conn)
                .await
                .map_err(db_err)?;
                let rows = crate::settings::repo::load_rows(conn).await?;
                Ok::<_, ApiError>((
                    stale,
                    admins.into_iter().map(|(email,)| email).collect::<Vec<_>>(),
                    rows,
                ))
            })
        })
        .await?;
    if stale.is_empty() {
        return Ok(json!({
            "stale": stale,
            "emailedTo": [],
            "delivered": true,
            "failures": [],
        }));
    }
    let smtp = crate::settings::value::smtp_effective(&rows, &crate::settings::value::env_of);
    let branding = crate::settings::value::branding_view(&rows);
    let platform_name = branding["platformName"]
        .as_str()
        .unwrap_or("EcoMate")
        .to_string();
    let support_email = branding["supportEmail"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let subject = format!(
        "[{platform_name} ops] Provider basket review due: {}",
        stale.join(", ")
    );
    let text = format!(
        "The following providers need a price review (manual/quote entry older than {STALE_DAYS} days, or no price at all): {}.\n\nOpen the console → Pricing → Rate cards → Provider basket to record a fresh renewal price. Reminder prices are renewal prices only — never promos.",
        stale.join(", ")
    );
    let html = format!("<p>{}</p>", escape_html(&text).replace('\n', "<br/>"));
    let production = std::env::var("NODE_ENV").as_deref() == Ok("production");
    let mut emailed_to: Vec<String> = Vec::new();
    let mut failures: Vec<String> = Vec::new();
    for email in &admins {
        if !smtp.configured {
            if production {
                failures.push(format!(
                    "{email}: Email delivery is not configured. Set SMTP_HOST/SMTP_FROM."
                ));
            } else {
                tracing::info!(
                    recipient = %email,
                    "basket reminder dev fallback: SMTP unconfigured, not sent"
                );
                emailed_to.push(email.clone());
            }
            continue;
        }
        let mail = crate::settings::mail::OutgoingMail {
            to: email.clone(),
            subject: subject.clone(),
            text: Some(text.clone()),
            html: Some(html.clone()),
            reply_to: None,
        };
        match crate::settings::mail::send_message(&smtp, &platform_name, &support_email, &mail)
            .await
        {
            Ok(()) => emailed_to.push(email.clone()),
            Err(e) => failures.push(format!(
                "{email}: {}",
                e.0.message.as_str().unwrap_or("send failed")
            )),
        }
    }
    // Node audit descriptor (pricing.basket_reminder_sent) rides
    // the platform audit sink purpose here; the AuditLog row leg
    // is the standing platform divergence, not faked.
    let _ = state
        .write(op, "pricing.basket.reminder_sent", |conn| {
            Box::pin(async move {
                let _ = conn;
                Ok::<(), ApiError>(())
            })
        })
        .await;
    Ok(json!({
        "stale": stale,
        "emailedTo": emailed_to,
        "delivered": failures.is_empty(),
        "failures": failures,
    }))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    fn row(
        provider: &str,
        spec: &str,
        amount: &str,
        source: &str,
        fetched: Option<i64>,
    ) -> BasketRow {
        BasketRow {
            provider: provider.into(),
            spec_key: spec.into(),
            amount_bdt: dec_of_text(amount).unwrap(),
            currency: "BDT".into(),
            source: source.into(),
            fetched_at_ms: fetched,
        }
    }

    #[test]
    fn median_and_stale() {
        assert_eq!(
            median(&[dec_of_text("100").unwrap(), dec_of_text("300").unwrap()]),
            dec_of_text("200")
        );
        assert_eq!(median(&[Decimal::ZERO]), None);
        let now = 100 * DAY_MS;
        let latest = vec![
            row("hetzner", "cx22", "500", "API", Some(0)),
            row("contabo", "vps", "400", "MANUAL", Some(now - 31 * DAY_MS)),
            row("local-bd", "vps", "400", "QUOTE", None),
        ];
        let stale = stale_providers(&latest, now);
        // API row never stales hetzner; absent providers stale.
        assert!(!stale.contains(&"hetzner".to_string()));
        assert!(stale.contains(&"contabo".to_string()));
        assert!(stale.contains(&"local-bd".to_string()));
        assert!(stale.contains(&"vultr".to_string()));
    }

    #[test]
    fn overview_epoch_for_null_fetched_at() {
        let latest = vec![row("hetzner", "cx22", "500.50", "MANUAL", None)];
        let out = overview_value(&latest, 100 * DAY_MS);
        assert_eq!(
            out["latest"][0]["fetchedAt"],
            json!("1970-01-01T00:00:00.000Z")
        );
        assert_eq!(out["targetedBySpec"]["cx22"], json!(500.5));
        assert_eq!(out["staleDays"], json!(30));
    }

    #[test]
    fn record_validation_messages() {
        let err = validate_record(&json!({
            "provider": " ", "specKey": "x", "amountBdt": 10, "source": "MANUAL"
        }))
        .unwrap_err();
        assert_eq!(err.0.message, json!("provider and specKey are required"));
        let err = validate_record(&json!({
            "provider": "hetzner", "specKey": "x", "amountBdt": 0, "source": "MANUAL"
        }))
        .unwrap_err();
        assert_eq!(err.0.message, json!("amountBdt must be a positive number"));
        let err = validate_record(&json!({
            "provider": "hetzner", "specKey": "x", "amountBdt": 10,
            "source": "MANUAL", "isRenewalPrice": false
        }))
        .unwrap_err();
        assert!(err.0.message.to_string().contains("RENEWAL prices only"));
        let ok = validate_record(&json!({
            "provider": " hetzner ", "specKey": " cx22 ",
            "amountBdt": 10, "source": "QUOTE", "currency": ""
        }))
        .unwrap();
        assert_eq!(ok.provider, "hetzner");
        assert_eq!(ok.currency, ""); // Node ?? keeps empty string
    }

    #[test]
    fn parsers() {
        let hetzner = json!({"pricing": {"server_types": [
            {"server_type": {"name": "cx22"},
             "prices": [{"price_monthly": {"net": "4.5100"}}]}
        ]}});
        assert_eq!(parse_hetzner(&hetzner, "cx22"), dec_of_text("4.51"));
        assert_eq!(parse_hetzner(&hetzner, "cx32"), None);
        let digitalocean = json!({"sizes": [{"slug": "s-1vcpu-1gb", "price_monthly": "6"}]});
        assert_eq!(
            parse_digitalocean(&digitalocean, "s-1vcpu-1gb"),
            dec_of_text("6")
        );
        let vultr = json!({"plans": [{"id": "vc2-1c-1gb", "price_per_month": 5}]});
        assert_eq!(parse_vultr(&vultr, "vc2-1c-1gb"), dec_of_text("5"));
        assert_eq!(parse_vultr(&json!({}), "x"), None);
    }

    #[test]
    fn fetch_plan_validation() {
        let plans = validate_fetch_plan(&json!({
            "vultr": {"planId": "p1", "specKey": "small", "fxRateBdtPerUsd": 0}
        }))
        .unwrap();
        assert_eq!(plans.len(), 1);
        assert_eq!(plans[0].fx_rate, Decimal::ZERO);
        assert!(
            validate_fetch_plan(&json!({
                "hetzner": {"serverType": "cx22", "specKey": "s", "fxRateBdtPerEur": 130}
            }))
            .is_err()
        );
    }
}
