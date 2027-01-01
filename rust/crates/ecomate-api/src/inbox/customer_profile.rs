//! Customer identity for Unified Inbox avatars.
//!
//! Boss rule (2026-12-27): use the real provider/Live Chat photo
//! wherever the platform gives one; otherwise clients render a
//! deterministic, varied, self-hosted generated avatar. This module
//! owns the server half of that contract:
//!
//! * `customerProfilePictureUrl` — real photo URL or null;
//! * `customerAvatarSeed` — opaque stable seed shared by web and
//!   Flutter so the same customer gets the same generated avatar;
//! * Messenger/Instagram `profile_pic` enrichment with the tenant's
//!   own decrypted connection token, bounded and fail-soft.
//!
//! The picture columns are added by
//! `20261227223000_inbox_customer_profile_picture`. Reads/writes are
//! schema-guarded so this code is safe before that DDL lands: the
//! generated fallback works immediately, real pictures persist once
//! the columns exist. Tokens are never logged or returned.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ecomate_core::error::HttpError;
use ecomate_db::{TxOptions, with_tenant};
use ecomate_integrations::seams::AppCipher;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::PgConnection;
use uuid::Uuid;

use super::handlers::{ApiErr, InboxState};

// Provider profile_pic URLs expire (fbcdn `oe`); a 7-day check
// left dead URLs rendering initials for days (Boss 2027-01-01:
// existing name/photo disappeared). Refresh daily, and sooner
// when the URL's own expiry is near/past.
const PROFILE_REFRESH_AFTER_MS: i64 = 24 * 60 * 60 * 1000;
const ATTEMPT_COOLDOWN: Duration = Duration::from_secs(60 * 60);
const MAX_BACKFILL_PER_REQUEST: usize = 20;

/// In-process attempt cache: dedupes concurrent list/detail/webhook
/// enrichment and negative-caches permission/API failures for an
/// hour. Positive state lives in the DB (`...UpdatedAt`).
static ATTEMPTS: Mutex<Option<HashMap<String, Instant>>> = Mutex::new(None);

fn non_empty<'a>(row: &'a Value, key: &str) -> Option<&'a str> {
    row[key]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

fn generic_name(name: Option<&str>) -> bool {
    match name {
        None => true,
        Some(value) => matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "" | "customer" | "unknown" | "unknown customer" | "visitor" | "guest"
        ),
    }
}

/// Opaque deterministic seed. Preference order keeps the same person
/// stable across conversations where identity is actually known:
/// linked customer, then phone, then the provider thread identity.
/// The raw identity is hashed so the seed itself carries no phone or
/// provider id beyond what the staff payload already contains.
pub(crate) fn customer_avatar_seed(row: &Value) -> String {
    let identity = if let Some(customer_id) = non_empty(row, "customerId") {
        format!("customer:{customer_id}")
    } else if let Some(phone) = non_empty(row, "customerPhone") {
        let normalized: String = ecomate_core::phone::fold_bangla_digits(phone)
            .chars()
            .filter(|c| c.is_ascii_digit() || *c == '+')
            .collect();
        format!("phone:{normalized}")
    } else {
        format!(
            "thread:{}:{}:{}",
            non_empty(row, "channel").unwrap_or_default(),
            non_empty(row, "connectionId").unwrap_or_default(),
            non_empty(row, "externalThreadId")
                .or_else(|| non_empty(row, "id"))
                .unwrap_or_default()
        )
    };
    let digest = Sha256::digest(identity.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Accept only renderable photo URLs: HTTPS provider/Live Chat URLs
/// or a same-origin absolute path (uploaded Live Chat media). No
/// credentials-in-URL, no protocol-relative or control-char tricks.
pub(crate) fn valid_profile_picture_url(raw: Option<&str>) -> Option<String> {
    let value = raw?.trim();
    if value.is_empty() || value.len() > 2048 || value.chars().any(char::is_control) {
        return None;
    }
    if value.starts_with('/') && !value.starts_with("//") && !value.contains('\\') {
        return Some(value.to_string());
    }
    let url = reqwest::Url::parse(value).ok()?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    Some(value.to_string())
}

fn profile_picture_from(body: &Value) -> Option<String> {
    [
        "customerProfilePictureUrl",
        "profilePictureUrl",
        "profile_picture_url",
        "photoUrl",
        "avatarUrl",
        "avatar_url",
    ]
    .into_iter()
    .find_map(|key| valid_profile_picture_url(body[key].as_str()))
}

/// Live Chat start/profile payload photo, when the visitor surface
/// supplies one. Absent/invalid is not an error: generated fallback.
pub(crate) fn visitor_profile_picture(body: &Value) -> Option<String> {
    profile_picture_from(body)
}

fn iso_to_ms(iso: &str) -> Option<i64> {
    if let Ok(parsed) =
        time::OffsetDateTime::parse(iso, &time::format_description::well_known::Rfc3339)
    {
        return Some(parsed.unix_timestamp() * 1000);
    }
    // to_jsonb(timestamp) renders without a zone designator; the
    // column stores UTC wall time (now() AT TIME ZONE 'UTC').
    let format = time::macros::format_description!(
        "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond]"
    );
    time::PrimitiveDateTime::parse(iso, &format)
        .ok()
        .map(|t| t.assume_utc().unix_timestamp() * 1000)
}

fn profile_checked_recently(row: &Value) -> bool {
    let Some(checked) = non_empty(row, "customerProfilePictureUpdatedAt").and_then(iso_to_ms)
    else {
        return false;
    };
    let now = time::OffsetDateTime::now_utc().unix_timestamp() * 1000;
    now.saturating_sub(checked) < PROFILE_REFRESH_AFTER_MS
}

/// Expiry epoch seconds embedded in a provider picture URL
/// (fbcdn `oe` is hex epoch; some CDNs use decimal `expires`).
fn picture_url_expiry(url: &str) -> Option<i64> {
    let query = url.split('?').nth(1)?;
    for pair in query.split('&') {
        let (key, value) = pair.split_once('=')?;
        match key {
            "oe" => return i64::from_str_radix(value, 16).ok(),
            "expires" | "exp" => return value.parse::<i64>().ok(),
            _ => {}
        }
    }
    None
}

fn picture_expired_or_expiring(row: &Value) -> bool {
    let Some(url) = non_empty(row, "customerProfilePictureUrl") else {
        return false;
    };
    let Some(expiry) = picture_url_expiry(url) else {
        return false;
    };
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    expiry <= now + 24 * 60 * 60
}

/// Whether a Messenger/Instagram row should be enriched now. A row
/// checked recently with a real name but no picture (permission
/// pending / platform gives none) is left alone until the refresh
/// window; the generated avatar covers it meanwhile.
pub(crate) fn meta_profile_needs_enrichment(row: &Value) -> bool {
    let channel = non_empty(row, "channel").unwrap_or_default();
    if !matches!(channel, "MESSENGER" | "INSTAGRAM") {
        return false;
    }
    if non_empty(row, "connectionId").is_none() || non_empty(row, "externalThreadId").is_none() {
        return false;
    }
    if generic_name(non_empty(row, "customerName")) {
        return true;
    }
    if picture_expired_or_expiring(row) {
        return true;
    }
    if valid_profile_picture_url(non_empty(row, "customerProfilePictureUrl")).is_none() {
        return !profile_checked_recently(row);
    }
    !profile_checked_recently(row)
}

fn claim_attempt(key: &str, cooldown: Duration) -> bool {
    let Ok(mut guard) = ATTEMPTS.lock() else {
        return false;
    };
    let map = guard.get_or_insert_with(HashMap::new);
    if map.len() > 4096 {
        map.retain(|_, at| at.elapsed() < ATTEMPT_COOLDOWN);
    }
    if map.get(key).is_some_and(|at| at.elapsed() < cooldown) {
        return false;
    }
    map.insert(key.to_string(), Instant::now());
    true
}

async fn picture_columns_exist(conn: &mut PgConnection) -> Result<bool, HttpError> {
    sqlx::query_scalar(
        r#"SELECT EXISTS (
             SELECT 1 FROM pg_attribute
             WHERE attrelid = '"InboxConversation"'::regclass
               AND attname = 'customerProfilePictureUrl'
               AND NOT attisdropped
           ) AND EXISTS (
             SELECT 1 FROM pg_attribute
             WHERE attrelid = '"InboxConversation"'::regclass
               AND attname = 'customerProfilePictureUpdatedAt'
               AND NOT attisdropped
           )"#,
    )
    .fetch_one(conn)
    .await
    .map_err(|e| {
        tracing::error!(error = %e, "customer profile column check failed");
        HttpError::internal()
    })
}

/// Persist customer name/photo when supplied. Schema-guarded: before
/// the DDL lands the name still updates and the photo is dropped
/// (clients show the generated avatar) instead of erroring ingest.
/// `mark_checked` records a completed provider check even when the
/// platform returned no picture, bounding repeat Graph calls.
pub(crate) async fn store_customer_profile(
    conn: &mut PgConnection,
    tenant_id: &str,
    conversation_id: &str,
    customer_name: Option<&str>,
    profile_picture_url: Option<&str>,
    mark_checked: bool,
) -> Result<bool, HttpError> {
    // A generic placeholder ("Unknown customer", "Visitor", ...)
    // must never overwrite a real stored name (Boss 2027-01-01:
    // existing name disappeared). Generic = no name supplied.
    let name = customer_name
        .map(str::trim)
        .filter(|v| !v.is_empty() && !generic_name(Some(v)));
    let picture = valid_profile_picture_url(profile_picture_url);
    if name.is_none() && picture.is_none() && !mark_checked {
        return Ok(false);
    }
    let has_columns = picture_columns_exist(&mut *conn).await?;
    let result = if has_columns {
        sqlx::query(
            r#"UPDATE "InboxConversation"
               SET "customerName" = COALESCE($3, "customerName"),
                   "customerProfilePictureUrl" =
                     COALESCE($4, "customerProfilePictureUrl"),
                   "customerProfilePictureUpdatedAt" = CASE
                     WHEN $4 IS NOT NULL OR $5
                     THEN (now() AT TIME ZONE 'UTC')
                     ELSE "customerProfilePictureUpdatedAt" END,
                   "updatedAt" = (now() AT TIME ZONE 'UTC')
               WHERE tenant_id = $1::uuid AND id = $2"#,
        )
        .bind(tenant_id)
        .bind(conversation_id)
        .bind(name)
        .bind(picture.as_deref())
        .bind(mark_checked)
        .execute(conn)
        .await
    } else if name.is_some() {
        sqlx::query(
            r#"UPDATE "InboxConversation"
               SET "customerName" = $3,
                   "updatedAt" = (now() AT TIME ZONE 'UTC')
               WHERE tenant_id = $1::uuid AND id = $2"#,
        )
        .bind(tenant_id)
        .bind(conversation_id)
        .bind(name)
        .execute(conn)
        .await
    } else {
        return Ok(false);
    };
    let done = result.map_err(|e| {
        tracing::error!(error = %e, "customer profile update failed");
        HttpError::internal()
    })?;
    Ok(done.rows_affected() > 0)
}

/// Decrypt a channel connection's stored token (`accessTokenEnc`
/// or legacy `accessToken`; `enc:`-prefixed, bare Node
/// `iv:tag:cipher`, `xchacha:` and plaintext shapes, plus the
/// JSON `{"accessToken":...}` wrapper). Shared by profile
/// enrichment and the provider reaction send so both use the
/// exact token the worker message send uses. Never logged.
pub(crate) fn decrypt_connection_token(connection: &Value) -> Option<String> {
    let stored = connection
        .get("accessTokenEnc")
        .or_else(|| connection.get("accessToken"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())?;
    let plain = if stored.starts_with("enc:")
        || stored.starts_with("xchacha:")
        || stored.matches(':').count() == 2
    {
        let cipher = AppCipher::from_env().ok()?;
        cipher.decrypt(stored.trim_start_matches("enc:")).ok()?
    } else {
        stored.to_string()
    };
    if let Ok(parsed) = serde_json::from_str::<Value>(&plain)
        && let Some(token) = parsed.get("accessToken").and_then(Value::as_str)
    {
        return Some(token.to_string());
    }
    Some(plain)
}

/// Parse a Meta user-profile response. Messenger: name/first+last +
/// `profile_pic`; Instagram: name/username + `profile_pic`.
pub(crate) fn parse_meta_profile(channel: &str, body: &Value) -> (Option<String>, Option<String>) {
    let name = body["name"]
        .as_str()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
        .or_else(|| {
            let first = body["first_name"].as_str().unwrap_or_default().trim();
            let last = body["last_name"].as_str().unwrap_or_default().trim();
            let joined = format!("{first} {last}").trim().to_string();
            (!joined.is_empty()).then_some(joined)
        })
        .or_else(|| {
            if channel == "INSTAGRAM" {
                body["username"]
                    .as_str()
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                    .map(|v| {
                        if v.starts_with('@') {
                            v.to_string()
                        } else {
                            format!("@{v}")
                        }
                    })
            } else {
                None
            }
        });
    let picture = valid_profile_picture_url(body["profile_pic"].as_str());
    (name, picture)
}

/// Parse a Page/IG conversations response
/// (`/{account}/conversations?user_id={psid}&fields=participants`).
/// The User Profile API needs Advanced Access + the Business
/// Asset User Profile Access feature (App Review not yet
/// submitted), so it refuses ordinary customers and they stayed
/// "Unknown customer" forever (Boss 2027-01-01). The
/// conversation participants edge names the same person with the
/// page token we already send with — heal from there when the
/// profile API refuses/empties. Messenger: name; Instagram:
/// username (name when present). Picture when the edge gives one.
pub(crate) fn parse_conversation_participant(
    channel: &str,
    body: &Value,
    external_id: &str,
    account_id: &str,
) -> (Option<String>, Option<String>) {
    let Some(conversations) = body["data"].as_array() else {
        return (None, None);
    };
    for conversation in conversations {
        let Some(participants) = conversation["participants"]["data"].as_array() else {
            continue;
        };
        for participant in participants {
            let id = participant["id"].as_str().unwrap_or_default();
            if id.is_empty() || id == account_id {
                continue;
            }
            if !external_id.is_empty() && id != external_id {
                continue;
            }
            let name = participant["name"]
                .as_str()
                .map(str::trim)
                .filter(|v| !v.is_empty() && !generic_name(Some(v)))
                .map(str::to_string)
                .or_else(|| {
                    if channel == "INSTAGRAM" {
                        participant["username"]
                            .as_str()
                            .map(str::trim)
                            .filter(|v| !v.is_empty())
                            .map(|v| {
                                if v.starts_with('@') {
                                    v.to_string()
                                } else {
                                    format!("@{v}")
                                }
                            })
                    } else {
                        None
                    }
                });
            let picture = valid_profile_picture_url(
                participant["picture"]["data"]["url"]
                    .as_str()
                    .or_else(|| participant["profile_pic"].as_str())
                    .or_else(|| participant["picture"].as_str()),
            );
            if name.is_some() || picture.is_some() {
                return (name, picture);
            }
        }
    }
    (None, None)
}

fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

async fn enrich_one(state: &Arc<InboxState>, tenant_id: Uuid, conversation_id: &str) {
    let tid = tenant_id.to_string();
    let cid = conversation_id.to_string();
    // Re-read inside the tenant transaction: identity and token come
    // from the DB row, never from the request/list payload, so one
    // tenant's token can never enrich another tenant's conversation.
    let loaded = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            let row: Option<(Value, Value)> = sqlx::query_as(
                r#"SELECT to_jsonb(c), to_jsonb(conn)
                   FROM "InboxConversation" c
                   JOIN "InboxChannelConnection" conn
                     ON conn.tenant_id = c.tenant_id
                    AND conn.id = c."connectionId"
                   WHERE c.tenant_id = $1::uuid AND c.id = $2
                   LIMIT 1"#,
            )
            .bind(&tid)
            .bind(&cid)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|_| ApiErr(HttpError::internal()))?;
            Ok::<_, ApiErr>(row)
        })
    })
    .await;
    let Ok(Some((conversation, connection))) = loaded else {
        return;
    };
    // to_jsonb uses column names; normalise the two fields the
    // needs-check reads under API names.
    let mut probe = conversation.clone();
    probe["channel"] = conversation["channel"].clone();
    probe["connectionId"] = conversation["connectionId"].clone();
    probe["externalThreadId"] = conversation["externalThreadId"].clone();
    probe["customerName"] = conversation["customerName"].clone();
    probe["customerProfilePictureUrl"] = conversation["customerProfilePictureUrl"].clone();
    probe["customerProfilePictureUpdatedAt"] =
        conversation["customerProfilePictureUpdatedAt"].clone();
    if !meta_profile_needs_enrichment(&probe) {
        return;
    }
    let channel = non_empty(&probe, "channel").unwrap_or_default().to_string();
    let external_id = non_empty(&probe, "externalThreadId")
        .unwrap_or_default()
        .to_string();
    let account_id = non_empty(&connection, "externalAccountId")
        .unwrap_or_default()
        .to_string();
    let Some(token) = decrypt_connection_token(&connection) else {
        tracing::warn!(
            channel,
            "customer profile enrichment skipped: token unavailable"
        );
        return;
    };
    let fields = if channel == "INSTAGRAM" {
        "name,username,profile_pic"
    } else {
        "first_name,last_name,profile_pic"
    };
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
    {
        Ok(client) => client,
        Err(_) => return,
    };
    // A brand-new PSID can return an empty/error profile for a
    // few seconds after the first message; retry briefly in the
    // background instead of leaving "Unknown customer" for an
    // hour (Boss 2027-01-01).
    let mut parsed = (None, None);
    for attempt in 0..3 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_secs(if attempt == 1 { 3 } else { 12 })).await;
        }
        let response = client
            .get(format!(
                "https://graph.facebook.com/v21.0/{}?fields={fields}",
                percent_encode(&external_id)
            ))
            .bearer_auth(&token)
            .send()
            .await;
        match response {
            Ok(res) if res.status().is_success() => {
                let body = res.json::<Value>().await.unwrap_or(Value::Null);
                parsed = parse_meta_profile(&channel, &body);
                if parsed.0.is_some() || parsed.1.is_some() {
                    break;
                }
                tracing::warn!(channel, attempt, "customer profile enrichment empty");
            }
            Ok(res) => {
                let status = res.status().as_u16();
                let body = res.json::<Value>().await.unwrap_or(Value::Null);
                tracing::warn!(
                    channel,
                    status,
                    attempt,
                    code = ?body["error"]["code"].as_i64(),
                    subcode = ?body["error"]["error_subcode"].as_i64(),
                    message = body["error"]["message"].as_str().unwrap_or_default(),
                    "customer profile enrichment refused by provider"
                );
                // A refusal (permission/feature gate) will not
                // heal by retrying the same call — fall through
                // to the participants edge immediately.
                break;
            }
            Err(_) => {
                tracing::warn!(channel, attempt, "customer profile enrichment unreachable");
            }
        }
    }
    if (parsed.0.is_none() || parsed.1.is_none()) && !account_id.is_empty() {
        let platform = if channel == "INSTAGRAM" {
            "instagram"
        } else {
            "messenger"
        };
        let response = client
            .get(format!(
                "https://graph.facebook.com/v21.0/{}/conversations?platform={platform}&user_id={}&fields=participants{{id,name,username,picture}}",
                percent_encode(&account_id),
                percent_encode(&external_id)
            ))
            .bearer_auth(&token)
            .send()
            .await;
        match response {
            Ok(res) if res.status().is_success() => {
                let body = res.json::<Value>().await.unwrap_or(Value::Null);
                let (name, picture) =
                    parse_conversation_participant(&channel, &body, &external_id, &account_id);
                if parsed.0.is_none() {
                    parsed.0 = name;
                }
                if parsed.1.is_none() {
                    parsed.1 = picture;
                }
            }
            Ok(res) => {
                let status = res.status().as_u16();
                let body = res.json::<Value>().await.unwrap_or(Value::Null);
                tracing::warn!(
                    channel,
                    status,
                    code = ?body["error"]["code"].as_i64(),
                    subcode = ?body["error"]["error_subcode"].as_i64(),
                    message = body["error"]["message"].as_str().unwrap_or_default(),
                    "customer profile participants fallback refused by provider"
                );
            }
            Err(_) => {
                tracing::warn!(
                    channel,
                    "customer profile participants fallback unreachable"
                );
            }
        }
    }
    let (name, picture) = parsed;
    if name.is_none() && picture.is_none() {
        // Do not mark checked: list/detail re-open retries after
        // the short unknown-name cooldown.
        return;
    }
    let has_name = name.is_some();
    let has_picture = picture.is_some();
    let tid2 = tenant_id.to_string();
    let cid2 = conversation_id.to_string();
    let updated = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            store_customer_profile(
                conn,
                &tid2,
                &cid2,
                name.as_deref(),
                picture.as_deref(),
                true,
            )
            .await
            .map_err(ApiErr::from)
        })
    })
    .await;
    if matches!(updated, Ok(true)) {
        tracing::info!(
            channel,
            has_name,
            has_picture,
            "customer profile enrichment healed"
        );
    }
    if matches!(updated, Ok(true))
        && let Some(publish) = &state.publish
    {
        publish(json!({
            "type": "inbox.updated",
            "tenantId": tenant_id.to_string(),
            "conversationId": conversation_id,
            "channel": channel,
        }));
    }
}

/// Bounded background backfill for list/detail/webhook callers.
/// Returns immediately; the response already carries the generated
/// fallback seed, and `inbox.updated` refreshes clients when a real
/// picture lands. Sequential per request: no unbounded Graph fanout.
pub(crate) fn spawn_meta_profile_enrichment(
    state: Arc<InboxState>,
    tenant_id: Uuid,
    rows: Vec<Value>,
) {
    let candidates: Vec<String> = rows
        .into_iter()
        .filter(meta_profile_needs_enrichment)
        .filter_map(|row| {
            let key = format!(
                "{}|{}|{}",
                tenant_id,
                non_empty(&row, "connectionId").unwrap_or_default(),
                non_empty(&row, "externalThreadId").unwrap_or_default()
            );
            // Unknown-name rows heal fast (Boss 2027-01-01: a new
            // Messenger customer stayed Unknown); picture-only
            // refresh keeps the hour cooldown.
            let cooldown = if generic_name(non_empty(&row, "customerName")) {
                Duration::from_secs(120)
            } else {
                ATTEMPT_COOLDOWN
            };
            if claim_attempt(&key, cooldown) {
                non_empty(&row, "id").map(str::to_string)
            } else {
                None
            }
        })
        .take(MAX_BACKFILL_PER_REQUEST)
        .collect();
    if candidates.is_empty() {
        return;
    }
    tokio::spawn(async move {
        for conversation_id in candidates {
            enrich_one(&state, tenant_id, &conversation_id).await;
        }
    });
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn avatar_seed_is_stable_and_customer_first() {
        let a = json!({
            "id": "conv-1", "customerId": "cust-1",
            "customerPhone": "+8801712345678",
            "channel": "WHATSAPP", "connectionId": "conn-1",
            "externalThreadId": "8801712345678"
        });
        let b = json!({
            "id": "conv-2", "customerId": "cust-1",
            "customerPhone": "+8801999999999",
            "channel": "MESSENGER", "connectionId": "conn-2",
            "externalThreadId": "psid-9"
        });
        assert_eq!(customer_avatar_seed(&a), customer_avatar_seed(&b));
        assert_eq!(customer_avatar_seed(&a).len(), 64);
        let phone_only = json!({
            "id": "conv-3", "customerPhone": "+880 1712-345678",
            "channel": "WEBSITE", "connectionId": "conn-3",
            "externalThreadId": "visitor-1"
        });
        let phone_again = json!({
            "id": "conv-4", "customerPhone": "+8801712345678",
            "channel": "WHATSAPP", "connectionId": "conn-4",
            "externalThreadId": "8801712345678"
        });
        assert_eq!(
            customer_avatar_seed(&phone_only),
            customer_avatar_seed(&phone_again)
        );
    }

    #[test]
    fn profile_picture_url_validation() {
        assert!(
            valid_profile_picture_url(Some("https://scontent.xx.fbcdn.net/v/pic.jpg?oh=abc"))
                .is_some()
        );
        assert!(valid_profile_picture_url(Some("/media/avatar.jpg")).is_some());
        assert!(valid_profile_picture_url(Some("http://example.com/a.jpg")).is_none());
        assert!(valid_profile_picture_url(Some("//example.com/a.jpg")).is_none());
        assert!(valid_profile_picture_url(Some("https://user:pass@example.com/a.jpg")).is_none());
        assert!(valid_profile_picture_url(Some("javascript:alert(1)")).is_none());
        assert!(valid_profile_picture_url(None).is_none());
    }

    #[test]
    fn meta_profile_parse_messenger_and_instagram() {
        let (name, pic) = parse_meta_profile(
            "MESSENGER",
            &json!({
                "first_name": "Rahim", "last_name": "Uddin",
                "profile_pic": "https://scontent.xx.fbcdn.net/rahim.jpg"
            }),
        );
        assert_eq!(name.as_deref(), Some("Rahim Uddin"));
        assert_eq!(
            pic.as_deref(),
            Some("https://scontent.xx.fbcdn.net/rahim.jpg")
        );
        let (name, pic) = parse_meta_profile("INSTAGRAM", &json!({ "username": "rahim.shop" }));
        assert_eq!(name.as_deref(), Some("@rahim.shop"));
        assert_eq!(pic, None);
    }

    #[test]
    fn enrichment_need_rules() {
        let missing = json!({
            "channel": "MESSENGER", "connectionId": "c1",
            "externalThreadId": "psid-1", "customerName": null,
            "customerProfilePictureUrl": null
        });
        assert!(meta_profile_needs_enrichment(&missing));
        let whatsapp = json!({
            "channel": "WHATSAPP", "connectionId": "c1",
            "externalThreadId": "8801", "customerName": "Rahim",
            "customerProfilePictureUrl": null
        });
        assert!(!meta_profile_needs_enrichment(&whatsapp));
        let checked_no_pic = json!({
            "channel": "INSTAGRAM", "connectionId": "c1",
            "externalThreadId": "igsid-1", "customerName": "Rahim",
            "customerProfilePictureUrl": null,
            "customerProfilePictureUpdatedAt":
                time::OffsetDateTime::now_utc()
                    .format(&time::format_description::well_known::Rfc3339)
                    .unwrap()
        });
        assert!(!meta_profile_needs_enrichment(&checked_no_pic));
    }

    #[test]
    fn participants_fallback_names_the_customer() {
        let body = json!({
            "data": [{
                "id": "t_1",
                "participants": {"data": [
                    {"id": "page-1", "name": "ZAMMAM"},
                    {"id": "psid-9", "name": "Rahim Uddin",
                     "picture": {"data": {"url": "https://scontent.xx.fbcdn.net/r.jpg?oe=7FFFFFFF"}}}
                ]}
            }]
        });
        let (name, pic) = parse_conversation_participant("MESSENGER", &body, "psid-9", "page-1");
        assert_eq!(name.as_deref(), Some("Rahim Uddin"));
        assert!(pic.is_some());
        // Another person's row never heals this conversation.
        let (name, _) = parse_conversation_participant("MESSENGER", &body, "psid-other", "page-1");
        assert_eq!(name, None);
        let ig = json!({
            "data": [{"participants": {"data": [
                {"id": "igsid-1", "username": "rahim.shop"}
            ]}}]
        });
        let (name, _) = parse_conversation_participant("INSTAGRAM", &ig, "igsid-1", "ig-1");
        assert_eq!(name.as_deref(), Some("@rahim.shop"));
    }

    #[test]
    fn expired_picture_url_needs_enrichment() {
        // oe=1 (1970) is long expired even though checked recently.
        let row = json!({
            "channel": "MESSENGER", "connectionId": "c1",
            "externalThreadId": "psid-1", "customerName": "Rahim",
            "customerProfilePictureUrl":
                "https://scontent.xx.fbcdn.net/r.jpg?oe=00000001",
            "customerProfilePictureUpdatedAt":
                time::OffsetDateTime::now_utc()
                    .format(&time::format_description::well_known::Rfc3339)
                    .unwrap()
        });
        assert!(meta_profile_needs_enrichment(&row));
        assert_eq!(
            picture_url_expiry("https://x.fbcdn.net/a.jpg?oe=65F00000"),
            Some(0x65F00000)
        );
    }
}
