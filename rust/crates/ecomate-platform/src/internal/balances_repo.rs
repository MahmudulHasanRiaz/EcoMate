//! Email/SMS balance SQL (wave 22): internal balance read,
//! top-up whole-op (invoice + open credit + settle + immediate
//! credit), relay guards, gateway/SMTP configured determination.
//! Node: email-balance/sms-balance .service + .money.drizzle +
//! .drizzle (main). Money integer poisha; lot/ledger writes are
//! conditional-claim exactly-once. Secret setting values are
//! never selected — presence booleans only.

use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use time::OffsetDateTime;

use super::paid::{fetch_row, s};
use super::validate::{BalanceSettings, balance_settings};
use super::writes::{setting_exists, setting_row};
use crate::error::ApiError;
use crate::rowjson::{db_err, wall_now};
use ecomate_core::error::HttpError;

/// Which balance system (table/column names are constants).
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Email,
    Sms,
}

impl Kind {
    pub(super) fn setting_key(self) -> &'static str {
        match self {
            Kind::Email => "saas_smtp",
            Kind::Sms => "saas_sms",
        }
    }
    pub(super) fn per_unit(self) -> &'static str {
        match self {
            Kind::Email => "PER_EMAIL",
            Kind::Sms => "PER_SMS",
        }
    }
    pub(super) fn lot_table(self) -> &'static str {
        match self {
            Kind::Email => "EmailBalanceLot",
            Kind::Sms => "SmsBalanceLot",
        }
    }
    pub(super) fn remaining_col(self) -> &'static str {
        match self {
            Kind::Email => "emailsRemaining",
            Kind::Sms => "smsRemaining",
        }
    }
    pub(super) fn total_col(self) -> &'static str {
        match self {
            Kind::Email => "emailsTotal",
            Kind::Sms => "smsTotal",
        }
    }
    pub(super) fn account_table(self) -> &'static str {
        match self {
            Kind::Email => "TenantEmailAccount",
            Kind::Sms => "TenantSmsAccount",
        }
    }
    pub(super) fn ledger_table(self) -> &'static str {
        match self {
            Kind::Email => "EmailBalanceLedger",
            Kind::Sms => "SmsBalanceLedger",
        }
    }
    pub(super) fn ledger_kind(self) -> &'static str {
        match self {
            Kind::Email => "EmailLedgerKind",
            Kind::Sms => "SmsLedgerKind",
        }
    }
    pub(super) fn lot_source(self) -> &'static str {
        match self {
            Kind::Email => "EmailLotSource",
            Kind::Sms => "SmsLotSource",
        }
    }
    pub(super) fn topup_table(self) -> &'static str {
        match self {
            Kind::Email => "EmailTopUp",
            Kind::Sms => "SmsTopUp",
        }
    }
    pub(super) fn granted_col(self) -> &'static str {
        match self {
            Kind::Email => "emailsGranted",
            Kind::Sms => "smsGranted",
        }
    }
    pub(super) fn topup_status(self) -> &'static str {
        match self {
            Kind::Email => "EmailTopUpStatus",
            Kind::Sms => "SmsTopUpStatus",
        }
    }
    pub(super) fn unit_word(self) -> &'static str {
        match self {
            Kind::Email => "email",
            Kind::Sms => "sms",
        }
    }
}

pub(super) fn bad(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(m))
}
pub(super) fn not_found(m: &str) -> ApiError {
    ApiError(HttpError::not_found(m.to_string()))
}

pub async fn settings(conn: &mut PgConnection, kind: Kind) -> Result<BalanceSettings, ApiError> {
    let stored = setting_row(conn, kind.setting_key())
        .await?
        .unwrap_or(Value::Null);
    Ok(balance_settings(&stored, kind.per_unit()))
}

async fn tenant_exists(conn: &mut PgConnection, tenant_id: &str) -> Result<bool, ApiError> {
    Ok(fetch_row(
        conn,
        "SELECT id FROM \"Tenant\" WHERE id::text = $1::text LIMIT 1",
        &vec![s(tenant_id)],
    )
    .await?
    .is_some())
}

/// Spendable: Σ remaining over unexpired lots.
pub async fn spendable(
    conn: &mut PgConnection,
    kind: Kind,
    tenant_id: &str,
) -> Result<i64, ApiError> {
    let sql = format!(
        "SELECT COALESCE(SUM(\"{}\"), 0)::text AS total FROM \"{}\" \
         WHERE \"tenantId\"::text = $1::text AND \"{}\" > 0 \
         AND (\"expiresAt\" IS NULL OR \"expiresAt\" > $2::timestamp)",
        kind.remaining_col(),
        kind.lot_table(),
        kind.remaining_col()
    );
    let row = fetch_row(conn, &sql, &vec![s(tenant_id), s(&wall_now())])
        .await?
        .ok_or_else(|| ApiError(HttpError::internal()))?;
    Ok(row.get::<String, _>("total").parse().unwrap_or(0))
}

/// GET email/sms-balance wire (counts only + public rate info).
pub async fn internal_balance(
    conn: &mut PgConnection,
    kind: Kind,
    tenant_id: &str,
) -> Result<Value, ApiError> {
    if !tenant_exists(conn, tenant_id).await? {
        return Err(not_found("Tenant not found"));
    }
    let settings = settings(conn, kind).await?;
    let balance = spendable(conn, kind, tenant_id).await?;
    let now = OffsetDateTime::now_utc();
    let horizon = super::paid::wall_text(now + time::Duration::days(settings.expiry_warn_days));
    let sql = format!(
        "SELECT id, \"{}\"::bigint AS remaining, \
         to_char(\"expiresAt\" AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS expires \
         FROM \"{}\" WHERE \"tenantId\"::text = $1::text AND \"{}\" > 0 \
         AND \"expiresAt\" > $2::timestamp AND \"expiresAt\" <= $3::timestamp \
         ORDER BY \"expiresAt\" ASC, id ASC",
        kind.remaining_col(),
        kind.lot_table(),
        kind.remaining_col()
    );
    let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(tenant_id)
        .bind(wall_now())
        .bind(horizon)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    let remaining_key = kind.remaining_col();
    let expiring: Vec<Value> = rows
        .iter()
        .map(|r| {
            json!({
                "lotId": r.get::<String, _>("id"),
                remaining_key: r.get::<i64, _>("remaining"),
                "expiresAt": r.get::<Option<String>, _>("expires"),
            })
        })
        .collect();
    let rate = settings.rate_configured();
    Ok(json!({
        "balance": balance,
        "lowBalance": balance < settings.low_balance_threshold,
        "threshold": settings.low_balance_threshold,
        "expiringSoon": expiring,
        "topUp": {
            "rateConfigured": rate,
            "unit": settings.unit,
            "pricePerUnit": if rate { json!(settings.price_per_unit) } else { Value::Null },
            "minimumBDT": if rate { settings.minimum_bdt() } else { Value::Null },
            "expiryMode": settings.expiry_mode,
            "expiryDays": if settings.expiry_mode == "FIXED_DAYS" {
                json!(settings.expiry_days)
            } else { Value::Null },
        },
    }))
}

/// Relay guard: tenant (id/name/status) + kill-switch existence.
pub struct Guard {
    pub tenant_status: Option<String>,
    pub setting_exists: bool,
    pub balance: i64,
}

pub async fn relay_guard(
    conn: &mut PgConnection,
    kind: Kind,
    tenant_id: &str,
) -> Result<Guard, ApiError> {
    let tenant = fetch_row(
        conn,
        "SELECT status::text AS status FROM \"Tenant\" WHERE id::text = $1::text LIMIT 1",
        &vec![s(tenant_id)],
    )
    .await?;
    let exists = setting_exists(conn, kind.setting_key()).await?;
    let balance = if tenant.is_some() {
        spendable(conn, kind, tenant_id).await?
    } else {
        0
    };
    Ok(Guard {
        tenant_status: tenant.map(|r| r.get::<String, _>("status")),
        setting_exists: exists,
        balance,
    })
}

/// Duplicate SEND ledger anchor exists for reference.
pub async fn duplicate_send(
    conn: &mut PgConnection,
    kind: Kind,
    tenant_id: &str,
    reference: &str,
) -> Result<bool, ApiError> {
    let sql = format!(
        "SELECT id FROM \"{}\" WHERE \"tenantId\"::text = $1::text \
         AND kind = 'SEND'::\"{}\" AND reference = $2 LIMIT 1",
        kind.ledger_table(),
        kind.ledger_kind()
    );
    Ok(fetch_row(conn, &sql, &vec![s(tenant_id), s(reference)])
        .await?
        .is_some())
}

/// Platform SMTP configured (Node loadSmtp: env host, else stored
/// `smtp` row with host). Presence only — pass never selected.
pub async fn smtp_configured(conn: &mut PgConnection) -> Result<bool, ApiError> {
    if std::env::var("SMTP_HOST").is_ok_and(|v| !v.trim().is_empty()) {
        return Ok(true);
    }
    let row: Option<(bool,)> = sqlx::query_as(
        "SELECT COALESCE(NULLIF(btrim(value->>'host'), ''), '') <> '' \
         FROM \"PlatformSetting\" WHERE key = 'smtp' LIMIT 1",
    )
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.is_some_and(|r| r.0))
}

fn env_override(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// SMS gateway configured (Node getEffectiveConfig/isConfigured;
/// env overrides win, stored presence booleans only).
pub async fn sms_gateway_configured(conn: &mut PgConnection) -> Result<bool, ApiError> {
    type GatewayRow = (Option<String>, bool, bool, Option<String>, Option<String>);
    let row: Option<GatewayRow> = sqlx::query_as(
        "SELECT value->>'provider', \
             COALESCE(NULLIF(btrim(value->>'apiKey'), ''), '') <> '', \
             COALESCE(NULLIF(btrim(value->>'username'), ''), '') <> '', \
             NULLIF(btrim(value->>'senderId'), ''), \
             NULLIF(btrim(value->>'endpoint'), '') \
             FROM \"PlatformSetting\" WHERE key = 'sms_gateway' LIMIT 1",
    )
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let (provider, has_key, has_user, sender, endpoint) =
        row.unwrap_or((None, false, false, None, None));
    let provider = env_override("SMS_PROVIDER").or(provider);
    let has_key = env_override("SMS_API_KEY").is_some() || has_key;
    let has_user = env_override("SMS_USERNAME").is_some() || has_user;
    let sender = env_override("SMS_SENDER_ID").or(sender);
    let endpoint = env_override("SMS_ENDPOINT").or(endpoint);
    Ok(match provider.as_deref() {
        Some("mimsms") => has_key && has_user && sender.is_some(),
        Some("bulksmsbd") => has_key && sender.is_some(),
        Some("automas") => {
            has_key
                && sender.is_some()
                && endpoint
                    .as_deref()
                    .is_some_and(|e| e.starts_with("https://") && e.len() > 8)
        }
        _ => false,
    })
}

/// sms-availability wire.
pub async fn sms_availability(conn: &mut PgConnection, tenant_id: &str) -> Result<Value, ApiError> {
    if !tenant_exists(conn, tenant_id).await? {
        return Err(not_found("Tenant not found"));
    }
    let balance = spendable(conn, Kind::Sms, tenant_id).await?;
    let setting = setting_exists(conn, "saas_sms").await?;
    let gateway = sms_gateway_configured(conn).await?;
    Ok(json!({
        "gatewayConfigured": gateway,
        "balance": balance,
        "available": gateway && balance > 0 && setting,
    }))
}

/// Metered-send consume outcome (Node meteredSend charge leg).
pub enum ConsumeResult {
    /// Charged: spendable remaining after, per-lot allocations
    /// (kept by the caller so a provider failure refunds the
    /// exact lots).
    Consumed {
        remaining: i64,
        allocations: Vec<(String, i64)>,
    },
    /// A SEND ledger row already anchors this reference.
    Duplicate { remaining: i64 },
    /// Spendable balance below the charge at lock time.
    Exhausted { remaining: i64 },
}

fn relay_lock_key(kind: Kind, tenant_id: &str, reference: &str) -> String {
    format!("ecomate:relay:{}:{tenant_id}:{reference}", kind.unit_word())
}

async fn advisory_lock(conn: &mut PgConnection, key: &str) -> Result<(), ApiError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1))")
        .bind(key)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(())
}

/// Ensure + lock the account cache row; returns balanceCached.
async fn locked_cache(
    conn: &mut PgConnection,
    kind: Kind,
    tenant_id: &str,
) -> Result<i64, ApiError> {
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "INSERT INTO \"{}\" (\"tenantId\", \"balanceCached\", \"freeGrantClaimed\", \
         \"lowBalanceNotifiedAt\", \"updatedAt\") VALUES ($1::uuid, 0, false, NULL, $2::timestamp) \
         ON CONFLICT (\"tenantId\") DO NOTHING",
        kind.account_table()
    )))
    .bind(tenant_id)
    .bind(wall_now())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    let row = fetch_row(
        conn,
        &format!(
            "SELECT \"balanceCached\"::bigint AS balance FROM \"{}\" \
             WHERE \"tenantId\"::text = $1::text FOR UPDATE",
            kind.account_table()
        ),
        &vec![s(tenant_id)],
    )
    .await?
    .ok_or_else(|| ApiError(HttpError::internal()))?;
    Ok(row.get::<i64, _>("balance"))
}

#[allow(clippy::too_many_arguments)]
async fn insert_ledger(
    conn: &mut PgConnection,
    kind: Kind,
    tenant_id: &str,
    ledger_kind: &str,
    allocations: &[(String, i64)],
    sign: i64,
    cache_before: i64,
    reference: &str,
    note: Option<&str>,
) -> Result<(), ApiError> {
    let mut running = cache_before;
    for (lot_id, units) in allocations {
        running += sign * units;
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "INSERT INTO \"{}\" (\"id\", \"tenantId\", \"lotId\", \"kind\", \"delta\", \
             \"balanceAfter\", \"reference\", \"note\", \"createdAt\") VALUES \
             ($1, $2::uuid, $3, $4::\"{}\", $5::int, $6::int, $7, $8, $9::timestamp)",
            kind.ledger_table(),
            kind.ledger_kind()
        )))
        .bind(crate::rowjson::new_id())
        .bind(tenant_id)
        .bind(lot_id)
        .bind(ledger_kind)
        .bind((sign * units).to_string())
        .bind(running.to_string())
        .bind(reference)
        .bind(note)
        .bind(wall_now())
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    Ok(())
}

/// Charge `units` for one relay send, exactly once per
/// reference: advisory lock on (kind, tenant, reference),
/// duplicate SEND anchor re-checked under it, spendable lots
/// locked FIFO (soonest expiry first) and decremented, account
/// cache + per-lot SEND ledger rows in the same tx. The caller
/// sends via the provider AFTER this commits and refunds on
/// failure — a crash between charge and send leaves the SEND
/// anchor, so a same-reference retry reads duplicate_reference
/// instead of double-sending (Node reference rules).
pub async fn consume(
    conn: &mut PgConnection,
    kind: Kind,
    tenant_id: &str,
    units: i64,
    reference: &str,
) -> Result<ConsumeResult, ApiError> {
    advisory_lock(conn, &relay_lock_key(kind, tenant_id, reference)).await?;
    if duplicate_send(conn, kind, tenant_id, reference).await? {
        return Ok(ConsumeResult::Duplicate {
            remaining: spendable(conn, kind, tenant_id).await?,
        });
    }
    let cache = locked_cache(conn, kind, tenant_id).await?;
    let lots_sql = format!(
        "SELECT id, \"{}\"::bigint AS remaining FROM \"{}\" \
         WHERE \"tenantId\"::text = $1::text AND \"{}\" > 0 \
         AND (\"expiresAt\" IS NULL OR \"expiresAt\" > $2::timestamp) \
         ORDER BY \"expiresAt\" ASC NULLS LAST, \"createdAt\" ASC, id ASC \
         FOR UPDATE",
        kind.remaining_col(),
        kind.lot_table(),
        kind.remaining_col()
    );
    let lots = sqlx::query(sqlx::AssertSqlSafe(lots_sql))
        .bind(tenant_id)
        .bind(wall_now())
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    let total: i64 = lots.iter().map(|r| r.get::<i64, _>("remaining")).sum();
    if total < units {
        return Ok(ConsumeResult::Exhausted { remaining: total });
    }
    let mut allocations: Vec<(String, i64)> = Vec::new();
    let mut left = units;
    for lot in &lots {
        if left <= 0 {
            break;
        }
        let lot_id: String = lot.get("id");
        let take = lot.get::<i64, _>("remaining").min(left);
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE \"{}\" SET \"{}\" = \"{}\" - $1::int WHERE id = $2",
            kind.lot_table(),
            kind.remaining_col(),
            kind.remaining_col()
        )))
        .bind(take.to_string())
        .bind(&lot_id)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        allocations.push((lot_id, take));
        left -= take;
    }
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "UPDATE \"{}\" SET \"balanceCached\" = \"balanceCached\" - $1::int, \
         \"updatedAt\" = $2::timestamp WHERE \"tenantId\"::text = $3::text",
        kind.account_table()
    )))
    .bind(units.to_string())
    .bind(wall_now())
    .bind(tenant_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    insert_ledger(
        conn,
        kind,
        tenant_id,
        "SEND",
        &allocations,
        -1,
        cache,
        reference,
        None,
    )
    .await?;
    Ok(ConsumeResult::Consumed {
        remaining: total - units,
        allocations,
    })
}

/// Refund a charged send whose provider leg failed: restore the
/// exact lots, cache, and a positive ledger row; the SEND anchor
/// stays (same-reference retry = duplicate_reference, Node
/// rule — callers retry under a fresh reference). Ledger kind
/// `REFUND` is not evidenced in this repo (only GRANT/SEND are),
/// so the insert runs under a savepoint and falls back to GRANT
/// with a `refund:<reference>` note if the enum lacks REFUND —
/// the balance restore itself never depends on that guess.
/// Returns spendable remaining after the refund.
pub async fn refund(
    conn: &mut PgConnection,
    kind: Kind,
    tenant_id: &str,
    reference: &str,
    allocations: &[(String, i64)],
) -> Result<i64, ApiError> {
    advisory_lock(conn, &relay_lock_key(kind, tenant_id, reference)).await?;
    // Idempotent: a refund ledger row for this reference means
    // the reversal already landed — never restore twice.
    let already = fetch_row(
        conn,
        &format!(
            "SELECT id FROM \"{}\" WHERE \"tenantId\"::text = $1::text \
             AND note = $2 LIMIT 1",
            kind.ledger_table()
        ),
        &vec![s(tenant_id), s(&format!("refund:{reference}"))],
    )
    .await?;
    if already.is_some() {
        return spendable(conn, kind, tenant_id).await;
    }
    let cache = locked_cache(conn, kind, tenant_id).await?;
    // Reversal order = exact reverse of consumption (last lot
    // consumed restored first); restore capped at lot total so
    // remaining can never exceed the lot's granted units.
    let reversal = crate::lots::plan_reversal(allocations, None);
    let units: i64 = reversal.iter().map(|(_, u)| u).sum();
    for (lot_id, take) in &reversal {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE \"{}\" SET \"{rem}\" = LEAST(\"{tot}\", \"{rem}\" + $1::int) \
             WHERE id = $2",
            kind.lot_table(),
            rem = kind.remaining_col(),
            tot = kind.total_col()
        )))
        .bind(take.to_string())
        .bind(lot_id)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "UPDATE \"{}\" SET \"balanceCached\" = \"balanceCached\" + $1::int, \
         \"updatedAt\" = $2::timestamp WHERE \"tenantId\"::text = $3::text",
        kind.account_table()
    )))
    .bind(units.to_string())
    .bind(wall_now())
    .bind(tenant_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    let note = format!("refund:{reference}");
    sqlx::query("SAVEPOINT relay_refund_ledger")
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    let refund_rows = insert_ledger(
        conn,
        kind,
        tenant_id,
        "REFUND",
        &reversal,
        1,
        cache,
        reference,
        Some(&note),
    )
    .await;
    match refund_rows {
        Ok(()) => {
            sqlx::query("RELEASE SAVEPOINT relay_refund_ledger")
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
        }
        Err(_) => {
            sqlx::query("ROLLBACK TO SAVEPOINT relay_refund_ledger")
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
            insert_ledger(
                conn,
                kind,
                tenant_id,
                "GRANT",
                &reversal,
                1,
                cache,
                reference,
                Some(&note),
            )
            .await?;
        }
    }
    spendable(conn, kind, tenant_id).await
}
