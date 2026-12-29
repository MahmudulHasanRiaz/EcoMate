//! Balances SQL legs (wave 28 lane 2). Console email/SMS balance
//! surface over the same lot/ledger/top-up tables the internal
//! balance legs use (wave 22 evidence): spendable = Σ remaining
//! over unexpired lots; adjust/top-up credit are exactly-once
//! conditional claims inside the caller's audit tx; money is
//! integer poisha, HALF_UP once per persisted field. Lot-source /
//! ledger-kind enum labels are resolved from pg_enum at runtime
//! (preference list), never guessed blindly.

use serde_json::{Value, json};
use sqlx::{PgConnection, Row};

use super::dto::{apply_adjust, validate_adjust};
use crate::error::ApiError;
use crate::rowjson::{db_err, fetch_count, fetch_json, fetch_json_one, new_id, wall_now};
use ecomate_core::error::HttpError;

/// Which balance system (table/column names are constants).
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Email,
    Sms,
}

impl Kind {
    fn setting_key(self) -> &'static str {
        match self {
            Kind::Email => "saas_smtp",
            Kind::Sms => "saas_sms",
        }
    }
    fn per_unit(self) -> &'static str {
        match self {
            Kind::Email => "PER_EMAIL",
            Kind::Sms => "PER_SMS",
        }
    }
    fn lot_table(self) -> &'static str {
        match self {
            Kind::Email => "EmailBalanceLot",
            Kind::Sms => "SmsBalanceLot",
        }
    }
    fn remaining_col(self) -> &'static str {
        match self {
            Kind::Email => "emailsRemaining",
            Kind::Sms => "smsRemaining",
        }
    }
    fn total_col(self) -> &'static str {
        match self {
            Kind::Email => "emailsTotal",
            Kind::Sms => "smsTotal",
        }
    }
    fn account_table(self) -> &'static str {
        match self {
            Kind::Email => "TenantEmailAccount",
            Kind::Sms => "TenantSmsAccount",
        }
    }
    fn ledger_table(self) -> &'static str {
        match self {
            Kind::Email => "EmailBalanceLedger",
            Kind::Sms => "SmsBalanceLedger",
        }
    }
    fn ledger_kind_type(self) -> &'static str {
        match self {
            Kind::Email => "EmailLedgerKind",
            Kind::Sms => "SmsLedgerKind",
        }
    }
    fn lot_source_type(self) -> &'static str {
        match self {
            Kind::Email => "EmailLotSource",
            Kind::Sms => "SmsLotSource",
        }
    }
    fn topup_table(self) -> &'static str {
        match self {
            Kind::Email => "EmailTopUp",
            Kind::Sms => "SmsTopUp",
        }
    }
    fn granted_col(self) -> &'static str {
        match self {
            Kind::Email => "emailsGranted",
            Kind::Sms => "smsGranted",
        }
    }
    fn topup_status_type(self) -> &'static str {
        match self {
            Kind::Email => "EmailTopUpStatus",
            Kind::Sms => "SmsTopUpStatus",
        }
    }
    fn unit_word(self) -> &'static str {
        match self {
            Kind::Email => "email",
            Kind::Sms => "sms",
        }
    }
    fn label(self) -> &'static str {
        match self {
            Kind::Email => "email",
            Kind::Sms => "sms",
        }
    }
}

fn some(s: &str) -> Option<String> {
    Some(s.to_string())
}

fn bad(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(m))
}

fn conflict(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::conflict(m))
}

/// Exact poisha from decimal text, HALF_UP once at 2dp.
pub fn parse_poisha(text: &str) -> Option<i128> {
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

/// Poisha -> exact 2dp bind text.
pub fn fmt_poisha(poisha: i128) -> String {
    let sign = if poisha < 0 { "-" } else { "" };
    let abs = poisha.abs();
    format!("{sign}{}.{:02}", abs / 100, abs % 100)
}

/// Poisha -> JSON number with exact digits.
pub fn poisha_number(poisha: i128) -> Value {
    let text = fmt_poisha(poisha);
    let trimmed = text.trim_end_matches('0').trim_end_matches('.');
    serde_json::from_str(trimmed).unwrap_or(Value::Null)
}

/// Balance settings slice (Node saas_smtp/saas_sms balance block).
pub struct Settings {
    unit: String,
    price_per_unit: Option<f64>,
    price_text: Option<String>,
    low_balance_threshold: i64,
    expiry_mode: String,
    expiry_days: i64,
    expiry_warn_days: i64,
}

fn settings_from(stored: &Value, per_unit: &str) -> Settings {
    let obj = stored.as_object();
    let get = |k: &str| obj.and_then(|o| o.get(k));
    let expiry = get("expiry").and_then(Value::as_object);
    let eget = |k: &str| expiry.and_then(|o| o.get(k));
    let as_number = |v: Option<&Value>, fallback: f64| {
        v.and_then(Value::as_f64)
            .filter(|n| n.is_finite())
            .unwrap_or(fallback)
    };
    let price = get("pricePerUnit")
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite() && *n >= 0.0);
    Settings {
        unit: if get("unit").and_then(Value::as_str) == Some("PER_1000") {
            "PER_1000".into()
        } else {
            per_unit.into()
        },
        price_per_unit: price,
        price_text: price.map(|_| {
            get("pricePerUnit")
                .map(Value::to_string)
                .unwrap_or_default()
        }),
        low_balance_threshold: (as_number(get("lowBalanceThreshold"), 10.0).floor() as i64).max(0),
        expiry_mode: match eget("mode").and_then(Value::as_str) {
            Some(m @ ("FIXED_DAYS" | "END_OF_PERIOD")) => m.into(),
            _ => "NONE".into(),
        },
        expiry_days: (as_number(eget("days"), 90.0).floor() as i64).max(1),
        expiry_warn_days: (as_number(eget("warnDays"), 7.0).floor() as i64).max(0),
    }
}

impl Settings {
    fn unit_size(&self) -> i128 {
        if self.unit == "PER_1000" { 1000 } else { 1 }
    }
    fn rate_configured(&self) -> bool {
        self.price_per_unit.is_some_and(|p| p > 0.0)
    }
    fn units_for_amount(&self, amount_poisha: i128) -> i64 {
        if !self.rate_configured() || amount_poisha <= 0 {
            return 0;
        }
        let (num, scale) = decimal_rational(self.price_text.as_deref().unwrap_or("0"));
        if num <= 0 {
            return 0;
        }
        let units = amount_poisha * self.unit_size() * 10i128.pow(scale) / (100 * num);
        units.clamp(0, i64::MAX as i128) as i64
    }
    fn minimum_bdt(&self) -> Value {
        match self.price_per_unit {
            Some(p) if p > 0.0 => serde_json::Number::from_f64(p / self.unit_size() as f64)
                .map_or(Value::Null, Value::Number),
            _ => Value::Null,
        }
    }
    fn minimum_text(&self) -> String {
        let (num, scale) = decimal_rational(self.price_text.as_deref().unwrap_or("0"));
        if num <= 0 {
            return "0".into();
        }
        let extra = if self.unit_size() == 1000 { 3 } else { 0 };
        decimal_text(num, scale + extra)
    }
    fn top_up_view(&self) -> Value {
        let rate = self.rate_configured();
        json!({
            "rateConfigured": rate,
            "unit": self.unit,
            "pricePerUnit": if rate { json!(self.price_per_unit) } else { Value::Null },
            "minimumBDT": if rate { self.minimum_bdt() } else { Value::Null },
            "expiryMode": self.expiry_mode,
            "expiryDays": if self.expiry_mode == "FIXED_DAYS" {
                json!(self.expiry_days)
            } else {
                Value::Null
            },
        })
    }
}

/// Exact (numerator, scale) for plain/exponent decimal text.
fn decimal_rational(text: &str) -> (i128, u32) {
    let t = text.trim();
    let plain = if t.contains(['e', 'E']) {
        t.parse::<f64>()
            .map(|v| format!("{v:.10}"))
            .unwrap_or_else(|_| "0".into())
    } else {
        t.to_string()
    };
    let (neg, rest) = match plain.strip_prefix('-') {
        Some(r) => (true, r),
        None => (false, plain.strip_prefix('+').unwrap_or(&plain)),
    };
    let (whole, frac) = match rest.split_once('.') {
        Some((w, f)) => (w, f.trim_end_matches('0')),
        None => (rest, ""),
    };
    let digits = format!("{whole}{frac}");
    let num: i128 = digits.parse().unwrap_or(0);
    (if neg { -num } else { num }, frac.len() as u32)
}

fn decimal_text(num: i128, scale: u32) -> String {
    if scale == 0 {
        return num.to_string();
    }
    let sign = if num < 0 { "-" } else { "" };
    let digits = format!("{:0>width$}", num.abs(), width = scale as usize + 1);
    let split = digits.len() - scale as usize;
    let frac = digits[split..].trim_end_matches('0');
    if frac.is_empty() {
        format!("{sign}{}", &digits[..split])
    } else {
        format!("{sign}{}.{frac}", &digits[..split])
    }
}

fn wall_after_days(days: i64) -> String {
    let t = time::OffsetDateTime::now_utc() + time::Duration::days(days);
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
}

async fn load_settings(conn: &mut PgConnection, kind: Kind) -> Result<Settings, ApiError> {
    let stored = crate::settings::repo::setting_value(conn, kind.setting_key()).await?;
    Ok(settings_from(&stored, kind.per_unit()))
}

async fn tenant_row(conn: &mut PgConnection, tenant_id: &str) -> Result<Option<Value>, ApiError> {
    fetch_json_one(
        conn,
        "SELECT jsonb_build_object('id', id, 'name', name, 'slug', slug, \
         'status', status::text) FROM \"Tenant\" WHERE id::text = $1::text LIMIT 1",
        &[some(tenant_id)],
    )
    .await
}

async fn spendable(conn: &mut PgConnection, kind: Kind, tenant_id: &str) -> Result<i64, ApiError> {
    let sql = format!(
        "SELECT jsonb_build_object('total', COALESCE(SUM(\"{}\"), 0)) \
         FROM \"{}\" WHERE \"tenantId\"::text = $1::text AND \"{}\" > 0 \
         AND (\"expiresAt\" IS NULL OR \"expiresAt\" > $2::timestamp)",
        kind.remaining_col(),
        kind.lot_table(),
        kind.remaining_col()
    );
    let row = fetch_json_one(conn, &sql, &[some(tenant_id), some(&wall_now())]).await?;
    Ok(row.as_ref().and_then(|r| r["total"].as_i64()).unwrap_or(0))
}

/// Resolve an enum label from pg_enum by preference; falls back to
/// the first declared label, error only when the type is absent.
async fn enum_label(
    conn: &mut PgConnection,
    type_name: &str,
    prefs: &[&str],
) -> Result<String, ApiError> {
    let rows = fetch_json(
        conn,
        "SELECT to_jsonb(e.enumlabel) FROM pg_enum e \
         JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = $1 \
         ORDER BY e.enumsortorder ASC",
        &[some(type_name)],
    )
    .await?;
    let labels: Vec<String> = rows
        .iter()
        .filter_map(|r| r.as_str().map(str::to_string))
        .collect();
    for pref in prefs {
        if labels.iter().any(|l| l == pref) {
            return Ok((*pref).to_string());
        }
    }
    labels
        .into_iter()
        .next()
        .ok_or_else(|| ApiError(HttpError::internal()))
}

async fn lock_tenant_balance(
    conn: &mut PgConnection,
    kind: Kind,
    tenant_id: &str,
) -> Result<(), ApiError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1))")
        .bind(format!("{}-balance:{tenant_id}", kind.label()))
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(())
}

async fn ensure_account(
    conn: &mut PgConnection,
    kind: Kind,
    tenant_id: &str,
) -> Result<(), ApiError> {
    let sql = format!(
        "INSERT INTO \"{}\" (\"tenantId\", \"balanceCached\", \"freeGrantClaimed\", \
         \"lowBalanceNotifiedAt\", \"updatedAt\") VALUES ($1::uuid, 0, false, NULL, $2::timestamp) \
         ON CONFLICT (\"tenantId\") DO NOTHING",
        kind.account_table()
    );
    sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(tenant_id)
        .bind(wall_now())
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(())
}

/// Recompute the cached balance from lots (source of truth) and
/// clear the low-balance notice when back above threshold.
async fn sync_cache(
    conn: &mut PgConnection,
    kind: Kind,
    tenant_id: &str,
    threshold: i64,
) -> Result<i64, ApiError> {
    ensure_account(conn, kind, tenant_id).await?;
    let balance = spendable(conn, kind, tenant_id).await?;
    let sql = format!(
        "UPDATE \"{}\" SET \"balanceCached\" = $1::int, \
         \"lowBalanceNotifiedAt\" = CASE WHEN $1::int >= $2::int \
           THEN NULL ELSE \"lowBalanceNotifiedAt\" END, \
         \"updatedAt\" = $3::timestamp WHERE \"tenantId\"::text = $4::text",
        kind.account_table()
    );
    sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(balance.to_string())
        .bind(threshold.to_string())
        .bind(wall_now())
        .bind(tenant_id)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(balance)
}

#[allow(clippy::too_many_arguments)]
async fn insert_ledger(
    conn: &mut PgConnection,
    kind: Kind,
    tenant_id: &str,
    lot_id: Option<&str>,
    ledger_label: &str,
    delta: i64,
    balance_after: i64,
    reference: Option<&str>,
    note: Option<&str>,
) -> Result<(), ApiError> {
    let sql = format!(
        "INSERT INTO \"{}\" (\"id\", \"tenantId\", \"lotId\", \"kind\", \"delta\", \
         \"balanceAfter\", \"reference\", \"note\", \"createdAt\") VALUES \
         ($1, $2::uuid, $3, $4::\"{}\", $5::int, $6::int, $7, $8, $9::timestamp)",
        kind.ledger_table(),
        kind.ledger_kind_type()
    );
    sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(new_id())
        .bind(tenant_id)
        .bind(lot_id)
        .bind(ledger_label)
        .bind(delta.to_string())
        .bind(balance_after.to_string())
        .bind(reference)
        .bind(note)
        .bind(wall_now())
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(())
}

/// GET /api/{email,sms}-balance/overview — fleet aggregates.
pub async fn overview(conn: &mut PgConnection, kind: Kind) -> Result<Value, ApiError> {
    let settings = load_settings(conn, kind).await?;
    let now = wall_now();
    let horizon = wall_after_days(settings.expiry_warn_days);
    let sql = format!(
        "SELECT jsonb_build_object( \
           'totalBalance', COALESCE((SELECT SUM(\"{rem}\") FROM \"{lot}\" \
             WHERE \"{rem}\" > 0 AND (\"expiresAt\" IS NULL OR \"expiresAt\" > $1::timestamp)), 0), \
           'tenantsWithBalance', (SELECT count(DISTINCT \"tenantId\") FROM \"{lot}\" \
             WHERE \"{rem}\" > 0 AND (\"expiresAt\" IS NULL OR \"expiresAt\" > $1::timestamp)), \
           'expiringSoon', COALESCE((SELECT SUM(\"{rem}\") FROM \"{lot}\" \
             WHERE \"{rem}\" > 0 AND \"expiresAt\" > $1::timestamp \
             AND \"expiresAt\" <= $2::timestamp), 0), \
           'pendingTopUps', (SELECT count(*) FROM \"{top}\" \
             WHERE status = 'PENDING'::\"{tst}\"), \
           'pendingAmount', COALESCE((SELECT SUM(\"amountBDT\") FROM \"{top}\" \
             WHERE status = 'PENDING'::\"{tst}\")::text, '0'), \
           'paidTopUps', (SELECT count(*) FROM \"{top}\" \
             WHERE status = 'PAID'::\"{tst}\"), \
           'paidAmount', COALESCE((SELECT SUM(\"amountBDT\") FROM \"{top}\" \
             WHERE status = 'PAID'::\"{tst}\")::text, '0'), \
           'grantedTotal', COALESCE((SELECT SUM(\"{granted}\") FROM \"{top}\" \
             WHERE status = 'PAID'::\"{tst}\"), 0))",
        rem = kind.remaining_col(),
        lot = kind.lot_table(),
        top = kind.topup_table(),
        tst = kind.topup_status_type(),
        granted = kind.granted_col(),
    );
    let agg = fetch_json_one(conn, &sql, &[some(&now), some(&horizon)])
        .await?
        .unwrap_or_else(|| json!({}));
    let low_sql = format!(
        "SELECT jsonb_build_object('id', t.id::text, 'tenantId', t.id::text, \
           'name', t.name, 'slug', t.slug, 'status', t.status::text, \
           'balance', COALESCE(b.total, 0)) \
         FROM \"{account}\" a JOIN \"Tenant\" t ON t.id::text = a.\"tenantId\"::text \
         LEFT JOIN (SELECT \"tenantId\", SUM(\"{rem}\") AS total FROM \"{lot}\" \
           WHERE \"{rem}\" > 0 AND (\"expiresAt\" IS NULL OR \"expiresAt\" > $1::timestamp) \
           GROUP BY \"tenantId\") b ON b.\"tenantId\"::text = a.\"tenantId\"::text \
         WHERE COALESCE(b.total, 0) < $2::bigint \
         ORDER BY COALESCE(b.total, 0) ASC, t.name ASC LIMIT 100",
        account = kind.account_table(),
        rem = kind.remaining_col(),
        lot = kind.lot_table(),
    );
    let low = fetch_json(
        conn,
        &low_sql,
        &[
            some(&now),
            some(&settings.low_balance_threshold.to_string()),
        ],
    )
    .await?;
    // Console overview contract (live bundle): expiringLots[] with
    // emailsRemaining/smsRemaining, topUpVolume{count,*Granted,revenueBDT}.
    // Missing expiringLots crashed overview render (length of undefined).
    let exp_sql = format!(
        "SELECT jsonb_build_object('id', id::text, 'tenantId', \"tenantId\"::text, \
           '{rem}', \"{rem}\", \
           'expiresAt', to_char(\"expiresAt\" AT TIME ZONE 'UTC', \
             'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) \
         FROM \"{lot}\" WHERE \"{rem}\" > 0 AND \"expiresAt\" > $1::timestamp \
           AND \"expiresAt\" <= $2::timestamp \
         ORDER BY \"expiresAt\" ASC LIMIT 500",
        rem = kind.remaining_col(),
        lot = kind.lot_table(),
    );
    let expiring_lots = fetch_json(conn, &exp_sql, &[some(&now), some(&horizon)]).await?;
    let pending_poisha = parse_poisha(agg["pendingAmount"].as_str().unwrap_or("0")).unwrap_or(0);
    let paid_poisha = parse_poisha(agg["paidAmount"].as_str().unwrap_or("0")).unwrap_or(0);
    let count = |key: &str| agg[key].as_i64().unwrap_or(0);
    Ok(json!({
        "kind": kind.label(),
        "totalBalance": count("totalBalance"),
        "tenantsWithBalance": count("tenantsWithBalance"),
        "expiringSoon": count("expiringSoon"),
        "threshold": settings.low_balance_threshold,
        "lowBalanceTenants": low,
        "pendingTopUps": {
            "count": count("pendingTopUps"),
            "amountBDT": poisha_number(pending_poisha),
        },
        "paidTopUps": {
            "count": count("paidTopUps"),
            "amountBDT": poisha_number(paid_poisha),
        },
        "grantedTotal": count("grantedTotal"),
        "expiringLots": expiring_lots,
        "topUpVolume": {
            "count": count("paidTopUps"),
            kind.granted_col(): count("grantedTotal"),
            "revenueBDT": poisha_number(paid_poisha),
        },
        "topUp": settings.top_up_view(),
    }))
}

/// Card-expected paged wrapper (Node `{data, meta}`): the console
/// balance cards read `.data` / `.meta` directly — a bare array
/// crashed the Usage tab (`history.length` / `ledger.data.length`
/// on undefined).
fn paged(data: Vec<Value>, page: i64, limit: i64, total: i64) -> Value {
    json!({
        "data": data,
        "meta": {
            "page": page,
            "limit": limit,
            "total": total,
            "totalPages": if limit > 0 { (total + limit - 1) / limit } else { 0 },
        },
    })
}

/// GET /api/tenants/{id}/{email,sms}-balance — tenant view + lots
/// + paged ledger, in the console card shape (EmailBalance /
///   SmsBalance in platform-admin types.ts): flat tenant fields,
///   lots carry emailsTotal/emailsRemaining (smsTotal/smsRemaining),
///   ledger is `{data, meta}`, plus freeGrantClaimed and topUps.
///   `tenant` / `kind` / `topUp` extras are kept for existing readers.
pub async fn tenant_balance(
    conn: &mut PgConnection,
    kind: Kind,
    tenant_id: &str,
    ledger_page: i64,
    ledger_limit: i64,
) -> Result<Value, ApiError> {
    let Some(tenant) = tenant_row(conn, tenant_id).await? else {
        return Err(ApiError::not_found("Tenant"));
    };
    let settings = load_settings(conn, kind).await?;
    let balance = spendable(conn, kind, tenant_id).await?;
    let now = wall_now();
    let horizon = wall_after_days(settings.expiry_warn_days);
    let lots_sql = format!(
        "SELECT jsonb_build_object('id', id, 'source', source::text, \
           '{total}', \"{total}\", '{rem}', \"{rem}\", \
           'total', \"{total}\", 'remaining', \"{rem}\", \
           'expiresAt', to_char(\"expiresAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
           'topUpId', \"topUpId\", \
           'createdAt', to_char(\"createdAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) \
         FROM \"{lot}\" WHERE \"tenantId\"::text = $1::text \
         ORDER BY \"createdAt\" DESC, id DESC LIMIT 100",
        total = kind.total_col(),
        rem = kind.remaining_col(),
        lot = kind.lot_table(),
    );
    let lots = fetch_json(conn, &lots_sql, &[some(tenant_id)]).await?;
    let expiring_sql = format!(
        "SELECT jsonb_build_object('lotId', id, '{rem}', \"{rem}\", \
           'expiresAt', to_char(\"expiresAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) \
         FROM \"{lot}\" WHERE \"tenantId\"::text = $1::text AND \"{rem}\" > 0 \
         AND \"expiresAt\" > $2::timestamp AND \"expiresAt\" <= $3::timestamp \
         ORDER BY \"expiresAt\" ASC, id ASC",
        rem = kind.remaining_col(),
        lot = kind.lot_table(),
    );
    let expiring = fetch_json(
        conn,
        &expiring_sql,
        &[some(tenant_id), some(&now), some(&horizon)],
    )
    .await?;
    let ledger_total = fetch_count(
        conn,
        &format!(
            "SELECT count(*)::text FROM \"{}\" WHERE \"tenantId\"::text = $1::text",
            kind.ledger_table()
        ),
        &[some(tenant_id)],
    )
    .await?;
    let ledger_sql = format!(
        "SELECT jsonb_build_object('id', id, 'lotId', \"lotId\", \
           'kind', kind::text, 'delta', delta, 'balanceAfter', \"balanceAfter\", \
           'reference', reference, 'note', note, \
           'createdAt', to_char(\"createdAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) \
         FROM \"{}\" WHERE \"tenantId\"::text = $1::text \
         ORDER BY \"createdAt\" DESC, id DESC \
         LIMIT $2::bigint OFFSET $3::bigint",
        kind.ledger_table()
    );
    let ledger = fetch_json(
        conn,
        &ledger_sql,
        &[
            some(tenant_id),
            some(&ledger_limit.to_string()),
            some(&((ledger_page - 1) * ledger_limit).to_string()),
        ],
    )
    .await?;
    let account_sql = format!(
        "SELECT jsonb_build_object('freeGrantClaimed', \"freeGrantClaimed\") \
         FROM \"{}\" WHERE \"tenantId\"::text = $1::text LIMIT 1",
        kind.account_table()
    );
    let free_grant_claimed = fetch_json_one(conn, &account_sql, &[some(tenant_id)])
        .await?
        .and_then(|row| row["freeGrantClaimed"].as_bool())
        .unwrap_or(false);
    let topups_sql = format!(
        "SELECT jsonb_build_object('id', id, 'invoiceId', \"invoiceId\", \
           '{granted}', \"{granted}\", 'status', status::text, \
           'createdAt', to_char(\"createdAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
           'paidAt', to_char(\"paidAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) \
         FROM \"{top}\" WHERE \"tenantId\"::text = $1::text \
         ORDER BY \"createdAt\" DESC, id DESC LIMIT 20",
        granted = kind.granted_col(),
        top = kind.topup_table(),
    );
    let top_ups = fetch_json(conn, &topups_sql, &[some(tenant_id)]).await?;
    Ok(json!({
        "tenantId": tenant["id"],
        "tenantName": tenant["name"],
        "tenantSlug": tenant["slug"],
        "tenantStatus": tenant["status"],
        "tenant": tenant,
        "kind": kind.label(),
        "balance": balance,
        "lowBalance": balance < settings.low_balance_threshold,
        "threshold": settings.low_balance_threshold,
        "freeGrantClaimed": free_grant_claimed,
        "expiringSoon": expiring,
        "lots": lots,
        "ledger": paged(ledger, ledger_page, ledger_limit, ledger_total),
        "topUps": top_ups,
        "topUp": settings.top_up_view(),
    }))
}

/// POST adjust — operator credit/debit. Positive mints a lot;
/// negative consumes lots earliest-expiry-first with per-lot
/// conditional claims; ledger + cache in the same tx.
pub async fn adjust(
    conn: &mut PgConnection,
    kind: Kind,
    tenant_id: &str,
    delta: i64,
    note: Option<&str>,
    actor_id: &str,
) -> Result<Value, ApiError> {
    validate_adjust(delta).map_err(bad)?;
    if tenant_row(conn, tenant_id).await?.is_none() {
        return Err(ApiError::not_found("Tenant"));
    }
    lock_tenant_balance(conn, kind, tenant_id).await?;
    let settings = load_settings(conn, kind).await?;
    let before = spendable(conn, kind, tenant_id).await?;
    apply_adjust(before, delta).map_err(|_| {
        bad(format!(
            "Insufficient {} balance: {before} available, {} requested",
            kind.unit_word(),
            delta.abs()
        ))
    })?;
    let reference = format!("adjust:{actor_id}");
    if delta > 0 {
        let source = enum_label(
            conn,
            kind.lot_source_type(),
            &["ADJUSTMENT", "MANUAL", "GRANT", "FREE", "TOPUP"],
        )
        .await?;
        let ledger_label = enum_label(
            conn,
            kind.ledger_kind_type(),
            &["ADJUSTMENT", "MANUAL", "GRANT"],
        )
        .await?;
        let lot_id = new_id();
        let sql = format!(
            "INSERT INTO \"{}\" (\"id\", \"tenantId\", \"source\", \"{}\", \"{}\", \
             \"expiresAt\", \"topUpId\", \"createdAt\") VALUES \
             ($1, $2::uuid, $3::\"{}\", $4::int, $4::int, NULL, NULL, $5::timestamp)",
            kind.lot_table(),
            kind.total_col(),
            kind.remaining_col(),
            kind.lot_source_type()
        );
        sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(&lot_id)
            .bind(tenant_id)
            .bind(&source)
            .bind(delta.to_string())
            .bind(wall_now())
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        let after = sync_cache(conn, kind, tenant_id, settings.low_balance_threshold).await?;
        insert_ledger(
            conn,
            kind,
            tenant_id,
            Some(&lot_id),
            &ledger_label,
            delta,
            after,
            Some(&reference),
            note,
        )
        .await?;
        return Ok(json!({
            "tenantId": tenant_id,
            "kind": kind.label(),
            "delta": delta,
            "balanceBefore": before,
            "balance": after,
            "lotId": lot_id,
        }));
    }
    let ledger_label = enum_label(
        conn,
        kind.ledger_kind_type(),
        &["ADJUSTMENT", "MANUAL", "DEDUCT", "SEND"],
    )
    .await?;
    let lots_sql = format!(
        "SELECT id, \"{}\"::bigint AS remaining FROM \"{}\" \
         WHERE \"tenantId\"::text = $1::text AND \"{}\" > 0 \
         AND (\"expiresAt\" IS NULL OR \"expiresAt\" > $2::timestamp) \
         ORDER BY \"expiresAt\" ASC NULLS LAST, \"createdAt\" ASC, id ASC FOR UPDATE",
        kind.remaining_col(),
        kind.lot_table(),
        kind.remaining_col()
    );
    let rows = sqlx::query(sqlx::AssertSqlSafe(lots_sql))
        .bind(tenant_id)
        .bind(wall_now())
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    let mut remaining_to_take = delta.abs();
    let mut touched: Vec<String> = Vec::new();
    for row in &rows {
        if remaining_to_take <= 0 {
            break;
        }
        let lot_id: String = row.get("id");
        let lot_remaining: i64 = row.get("remaining");
        let take = lot_remaining.min(remaining_to_take);
        if take <= 0 {
            continue;
        }
        let claim_sql = format!(
            "UPDATE \"{}\" SET \"{rem}\" = \"{rem}\" - $1::int \
             WHERE id = $2 AND \"{rem}\" >= $1::int RETURNING id",
            kind.lot_table(),
            rem = kind.remaining_col()
        );
        let claimed = sqlx::query(sqlx::AssertSqlSafe(claim_sql))
            .bind(take.to_string())
            .bind(&lot_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
        if claimed.is_none() {
            return Err(conflict("Balance changed while adjusting — please retry"));
        }
        remaining_to_take -= take;
        touched.push(lot_id);
    }
    if remaining_to_take > 0 {
        return Err(conflict("Balance changed while adjusting — please retry"));
    }
    let after = sync_cache(conn, kind, tenant_id, settings.low_balance_threshold).await?;
    insert_ledger(
        conn,
        kind,
        tenant_id,
        touched.first().map(String::as_str),
        &ledger_label,
        delta,
        after,
        Some(&reference),
        note,
    )
    .await?;
    Ok(json!({
        "tenantId": tenant_id,
        "kind": kind.label(),
        "delta": delta,
        "balanceBefore": before,
        "balance": after,
        "lotIds": touched,
    }))
}

/// GET top-ups for one tenant (newest first, invoice joined) as
/// `{data, meta}` — the console cards read `.data` / `.meta`.
pub async fn list_topups(
    conn: &mut PgConnection,
    kind: Kind,
    tenant_id: &str,
    page: i64,
    limit: i64,
) -> Result<Value, ApiError> {
    if tenant_row(conn, tenant_id).await?.is_none() {
        return Err(ApiError::not_found("Tenant"));
    }
    let total = fetch_count(
        conn,
        &format!(
            "SELECT count(*)::text FROM \"{}\" WHERE \"tenantId\"::text = $1::text",
            kind.topup_table()
        ),
        &[some(tenant_id)],
    )
    .await?;
    let sql = format!(
        "SELECT jsonb_build_object('id', t.id, 'tenantId', t.\"tenantId\"::text, \
           'invoiceId', t.\"invoiceId\", 'amountBDT', t.\"amountBDT\"::text, \
           '{granted}', t.\"{granted}\", 'rateSnapshot', t.\"rateSnapshot\", \
           'status', t.status::text, \
           'createdAt', to_char(t.\"createdAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
           'paidAt', to_char(t.\"paidAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
           'invoice', CASE WHEN i.id IS NULL THEN NULL ELSE \
             jsonb_build_object('id', i.id, 'number', i.number, \
               'status', i.status::text, 'total', i.total::text, \
               'currency', i.currency) END) \
         FROM \"{top}\" t LEFT JOIN \"Invoice\" i ON i.id = t.\"invoiceId\" \
         WHERE t.\"tenantId\"::text = $1::text \
         ORDER BY t.\"createdAt\" DESC, t.id DESC \
         LIMIT $2::bigint OFFSET $3::bigint",
        granted = kind.granted_col(),
        top = kind.topup_table(),
    );
    let mut rows = fetch_json(
        conn,
        &sql,
        &[
            some(tenant_id),
            some(&limit.to_string()),
            some(&((page - 1) * limit).to_string()),
        ],
    )
    .await?;
    for row in &mut rows {
        let amount = parse_poisha(row["amountBDT"].as_str().unwrap_or("0")).unwrap_or(0);
        if let Some(obj) = row.as_object_mut() {
            obj.insert("amountBDT".into(), poisha_number(amount));
        }
    }
    Ok(paged(rows, page, limit, total))
}

async fn next_invoice_number(conn: &mut PgConnection) -> Result<String, ApiError> {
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
    let row = fetch_json_one(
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
    let count = row["count"].as_i64().unwrap_or(0);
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
    for attempt in 0..3 {
        let candidate = format!("{prefix}{:04}", count + 1 + attempt);
        let existing = fetch_json_one(
            conn,
            "SELECT to_jsonb(id) FROM \"Invoice\" WHERE number = $1 LIMIT 1",
            &[some(&candidate)],
        )
        .await?;
        if existing.is_none() {
            return Ok(candidate);
        }
    }
    Ok(format!(
        "{prefix}{:06}",
        (now.unix_timestamp_nanos() / 1_000_000) % 1_000_000
    ))
}

async fn invoice_remaining(conn: &mut PgConnection, invoice_id: &str) -> Result<i128, ApiError> {
    let row = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('total', i.total::text, \
           'paid', COALESCE((SELECT sum(amount) FROM \"Payment\" \
             WHERE \"invoiceId\" = i.id), 0)::text, \
           'credit', COALESCE((SELECT sum(amount) FROM \"CreditNote\" \
             WHERE \"appliedInvoiceId\" = i.id), 0)::text) \
         FROM \"Invoice\" i WHERE i.id = $1 LIMIT 1",
        &[some(invoice_id)],
    )
    .await?
    .ok_or_else(|| ApiError::not_found("Invoice"))?;
    let total = parse_poisha(row["total"].as_str().unwrap_or("0")).unwrap_or(0);
    let paid = parse_poisha(row["paid"].as_str().unwrap_or("0")).unwrap_or(0);
    let credit = parse_poisha(row["credit"].as_str().unwrap_or("0")).unwrap_or(0);
    Ok((total - paid - credit).max(0))
}

/// Open credit: oldest first, conditional claim, split excess.
async fn apply_open_credit(
    conn: &mut PgConnection,
    tenant_id: &str,
    invoice_id: &str,
    number: &str,
) -> Result<(), ApiError> {
    let mut remaining = invoice_remaining(conn, invoice_id).await?;
    if remaining <= 0 {
        return Ok(());
    }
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
            &[some(invoice_id), some(&note_id)],
        )
        .await?;
        if claimed.is_none() {
            continue;
        }
        let amount = parse_poisha(note["amount"].as_str().unwrap_or("0")).unwrap_or(0);
        if amount > remaining {
            let currency = note["currency"].as_str().unwrap_or("BDT").to_string();
            sqlx::query(
                "INSERT INTO \"CreditNote\" (\"id\", \"tenantId\", \"amount\", \"currency\", \
                 \"reason\", \"appliedInvoiceId\", \"createdAt\") VALUES \
                 ($1, $2::uuid, $3::numeric, $4, $5, NULL, $6::timestamp)",
            )
            .bind(new_id())
            .bind(tenant_id)
            .bind(fmt_poisha(amount - remaining))
            .bind(&currency)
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
    Ok(())
}

fn compute_expires(settings: &Settings, period_end_wall: Option<&str>) -> Option<String> {
    let now = time::OffsetDateTime::now_utc();
    match settings.expiry_mode.as_str() {
        "FIXED_DAYS" => Some(wall_after_days(settings.expiry_days.max(1))),
        "END_OF_PERIOD" => {
            let parsed = period_end_wall.and_then(|w| {
                time::OffsetDateTime::parse(
                    &format!("{w}Z"),
                    &time::format_description::well_known::Rfc3339,
                )
                .ok()
            });
            match parsed.filter(|e| *e > now) {
                Some(e) => Some(format!(
                    "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}",
                    e.year(),
                    u8::from(e.month()),
                    e.day(),
                    e.hour(),
                    e.minute(),
                    e.second(),
                    e.millisecond()
                )),
                None => Some(wall_after_days(30)),
            }
        }
        _ => None,
    }
}

/// Credit a PAID top-up exactly once (PENDING conditional claim):
/// lot + cache + GRANT ledger in this tx.
async fn credit_topup(
    conn: &mut PgConnection,
    kind: Kind,
    invoice_id: &str,
    number: &str,
    settings: &Settings,
) -> Result<(), ApiError> {
    let sql = format!(
        "SELECT jsonb_build_object('id', id, 'tenantId', \"tenantId\"::text, \
           'granted', \"{}\", 'status', status::text) \
         FROM \"{}\" WHERE \"invoiceId\" = $1 LIMIT 1",
        kind.granted_col(),
        kind.topup_table()
    );
    let Some(topup) = fetch_json_one(conn, &sql, &[some(invoice_id)]).await? else {
        return Ok(());
    };
    if topup["status"].as_str() != Some("PENDING") {
        return Ok(());
    }
    let topup_id = topup["id"].as_str().unwrap_or_default().to_string();
    let tenant_id = topup["tenantId"].as_str().unwrap_or_default().to_string();
    let granted = topup["granted"].as_i64().unwrap_or(0);
    lock_tenant_balance(conn, kind, &tenant_id).await?;
    let claim_sql = format!(
        "UPDATE \"{}\" SET status = 'PAID'::\"{}\", \"paidAt\" = $1::timestamp \
         WHERE id = $2 AND status = 'PENDING'::\"{}\" RETURNING to_jsonb(id)",
        kind.topup_table(),
        kind.topup_status_type(),
        kind.topup_status_type()
    );
    if fetch_json_one(conn, &claim_sql, &[some(&wall_now()), some(&topup_id)])
        .await?
        .is_none()
    {
        return Ok(());
    }
    let period = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('pe', \
           to_char(\"currentPeriodEnd\" AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS')) \
         FROM \"Tenant\" WHERE id::text = $1::text LIMIT 1",
        &[some(&tenant_id)],
    )
    .await?;
    let expires = compute_expires(settings, period.as_ref().and_then(|p| p["pe"].as_str()));
    let lot_id = new_id();
    let lot_sql = format!(
        "INSERT INTO \"{}\" (\"id\", \"tenantId\", \"source\", \"{}\", \"{}\", \
         \"expiresAt\", \"topUpId\", \"createdAt\") VALUES \
         ($1, $2::uuid, 'TOPUP'::\"{}\", $3::int, $3::int, $4::timestamp, $5, $6::timestamp)",
        kind.lot_table(),
        kind.total_col(),
        kind.remaining_col(),
        kind.lot_source_type()
    );
    sqlx::query(sqlx::AssertSqlSafe(lot_sql))
        .bind(&lot_id)
        .bind(&tenant_id)
        .bind(granted.to_string())
        .bind(expires.as_deref())
        .bind(&topup_id)
        .bind(wall_now())
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    let after = sync_cache(conn, kind, &tenant_id, settings.low_balance_threshold).await?;
    let ledger_label = enum_label(conn, kind.ledger_kind_type(), &["GRANT"]).await?;
    insert_ledger(
        conn,
        kind,
        &tenant_id,
        Some(&lot_id),
        &ledger_label,
        granted,
        after,
        Some(number),
        None,
    )
    .await?;
    Ok(())
}

fn group_thousands(n: i64) -> String {
    let digits = n.abs().to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    if n < 0 { format!("-{out}") } else { out }
}

/// POST top-up (operator): invoice + open credit + settle +
/// immediate lot credit when PAID at creation. Amount in poisha.
pub async fn create_topup(
    conn: &mut PgConnection,
    kind: Kind,
    tenant_id: &str,
    amount_poisha: i128,
) -> Result<Value, ApiError> {
    let tenant = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('status', status::text, \
           'pe', to_char(\"currentPeriodEnd\" AT TIME ZONE 'UTC', \
             'YYYY-MM-DD\"T\"HH24:MI:SS.MS')) \
         FROM \"Tenant\" WHERE id::text = $1::text LIMIT 1",
        &[some(tenant_id)],
    )
    .await?
    .ok_or_else(|| ApiError::not_found("Tenant"))?;
    let status = tenant["status"].as_str().unwrap_or_default();
    if status == "DELETED" || status == "CANCELLED" {
        return Err(bad(
            "Cannot create a top-up for a deleted or cancelled tenant",
        ));
    }
    let settings = load_settings(conn, kind).await?;
    if !settings.rate_configured() {
        return Err(bad(format!(
            "SaaS {} rate is not configured — set the rate before creating a top-up",
            if kind == Kind::Email { "SMTP" } else { "SMS" }
        )));
    }
    if amount_poisha <= 0 {
        return Err(bad("amountBDT must be a positive number"));
    }
    let granted = settings.units_for_amount(amount_poisha);
    if granted < 1 {
        return Err(bad(format!(
            "Minimum top-up is ৳{} (the price of 1 {})",
            settings.minimum_text(),
            kind.unit_word()
        )));
    }
    let preview_expires = compute_expires(&settings, tenant["pe"].as_str());
    let number = next_invoice_number(conn).await?;
    let invoice_id = new_id();
    let due = wall_after_days(7);
    let amount_text = fmt_poisha(amount_poisha);
    let notes = match kind {
        Kind::Email => "Non-refundable — unused emails are not refunded.",
        Kind::Sms => "Non-refundable — unused SMS are not refunded.",
    };
    sqlx::query(
        "INSERT INTO \"Invoice\" (\"id\", \"tenantId\", \"subscriptionId\", \"number\", \
         \"status\", \"subtotal\", \"discount\", \"tax\", \"total\", \"currency\", \"dueAt\", \
         \"paidAt\", \"periodStart\", \"periodEnd\", \"notes\", \"kind\", \"metadata\", \
         \"createdAt\", \"updatedAt\") VALUES ($1, $2::uuid, NULL, $3, \
         'OPEN'::\"InvoiceStatus\", $4::numeric, 0, 0, $4::numeric, 'BDT', \
         $5::timestamp, NULL, NULL, NULL, $6, 'TOPUP'::\"InvoiceKind\", '{}'::jsonb, \
         $7::timestamp, $7::timestamp)",
    )
    .bind(&invoice_id)
    .bind(tenant_id)
    .bind(&number)
    .bind(&amount_text)
    .bind(&due)
    .bind(notes)
    .bind(wall_now())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    let description = match kind {
        Kind::Email => format!("Email top-up — {} emails", group_thousands(granted)),
        Kind::Sms => format!("Sms top-up — {} SMS", group_thousands(granted)),
    };
    sqlx::query(
        "INSERT INTO \"InvoiceLine\" (\"id\", \"invoiceId\", \"description\", \"quantity\", \
         \"unitPrice\", \"amount\") VALUES ($1, $2, $3, 1, $4::numeric, $4::numeric)",
    )
    .bind(new_id())
    .bind(&invoice_id)
    .bind(&description)
    .bind(&amount_text)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    apply_open_credit(conn, tenant_id, &invoice_id, &number).await?;
    let mut invoice_status = "OPEN";
    if invoice_remaining(conn, &invoice_id).await? <= 0 {
        let settled = fetch_json_one(
            conn,
            "UPDATE \"Invoice\" SET status = 'PAID'::\"InvoiceStatus\", \
             \"paidAt\" = $1::timestamp, \"updatedAt\" = $1::timestamp \
             WHERE id = $2 AND status = 'OPEN'::\"InvoiceStatus\" RETURNING to_jsonb(id)",
            &[some(&wall_now()), some(&invoice_id)],
        )
        .await?;
        if settled.is_some() {
            invoice_status = "PAID";
        }
    }
    let topup_id = new_id();
    let snapshot = json!({"unit": settings.unit, "pricePerUnit": settings.price_per_unit});
    let topup_sql = format!(
        "INSERT INTO \"{}\" (\"id\", \"tenantId\", \"invoiceId\", \"amountBDT\", \"{}\", \
         \"rateSnapshot\", \"status\", \"createdAt\", \"paidAt\") VALUES \
         ($1, $2::uuid, $3, $4::numeric, $5::int, $6::jsonb, 'PENDING'::\"{}\", \
         $7::timestamp, NULL)",
        kind.topup_table(),
        kind.granted_col(),
        kind.topup_status_type()
    );
    sqlx::query(sqlx::AssertSqlSafe(topup_sql))
        .bind(&topup_id)
        .bind(tenant_id)
        .bind(&invoice_id)
        .bind(&amount_text)
        .bind(granted.to_string())
        .bind(snapshot.to_string())
        .bind(wall_now())
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    if invoice_status == "PAID" {
        credit_topup(conn, kind, &invoice_id, &number, &settings).await?;
    }
    let granted_key = kind.granted_col();
    Ok(json!({
        "topUpId": topup_id,
        "invoiceId": invoice_id,
        "invoiceNumber": number,
        "invoiceStatus": invoice_status,
        granted_key: granted,
        "expiresAt": preview_expires.map(|w| format!("{w}Z")),
    }))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod paged_tests {
    use super::paged;
    use serde_json::json;

    #[test]
    fn paged_shape() {
        let out = paged(vec![json!({"id": "a"})], 2, 5, 12);
        assert_eq!(out["data"].as_array().unwrap().len(), 1);
        assert_eq!(out["meta"]["page"], 2);
        assert_eq!(out["meta"]["limit"], 5);
        assert_eq!(out["meta"]["total"], 12);
        assert_eq!(out["meta"]["totalPages"], 3);
        let empty = paged(vec![], 1, 20, 0);
        assert_eq!(empty["data"].as_array().unwrap().len(), 0);
        assert_eq!(empty["meta"]["totalPages"], 0);
    }
}
