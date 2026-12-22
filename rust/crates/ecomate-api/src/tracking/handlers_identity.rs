//! Wave 24: GET /tracking/identity (Node
//! identity-resolution). fbLoginId central-auth seam absent
//! -> omitted (Node no-client null), never fabricated.
use super::dto::*;
use super::handlers::{TrackingState, tenant_pub};
use super::handlers_shared::{ro, rw, setting, settings_map};
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, State};
use ecomate_db::with_tenant;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

// ---- identity ----
fn sha256_hex(v: &str) -> String {
    Sha256::digest(v.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
fn hash_email(email: &str) -> Option<String> {
    let normalized = email.trim().to_lowercase();
    if normalized.is_empty() {
        return None;
    }
    let at = normalized.rfind('@')?;
    let local = &normalized[..at];
    if local.starts_with("cust_")
        || local.chars().all(|c| c.is_ascii_digit())
        || local.contains('+')
    {
        return None;
    }
    Some(sha256_hex(&normalized))
}
fn hash_phone(phone: &str) -> Option<String> {
    let digits: String = phone.chars().filter(char::is_ascii_digit).collect();
    if digits.is_empty() {
        return None;
    }
    let without = digits.strip_prefix('0').unwrap_or(&digits);
    if without.len() == 10 {
        return Some(sha256_hex(&format!("880{without}")));
    }
    if (11..=15).contains(&without.len()) {
        return Some(sha256_hex(without));
    }
    None
}
fn hash_name(name: &str) -> Option<String> {
    let normalized: String = name
        .to_lowercase()
        .chars()
        .filter(|c| c.is_alphanumeric() || c.is_whitespace())
        .collect();
    let normalized = normalized.trim();
    if normalized.is_empty() {
        None
    } else {
        Some(sha256_hex(normalized))
    }
}
async fn flag(s: &TrackingState, t: Uuid, key: &str, env: &str) -> bool {
    let map = settings_map(s, t, &[key]).await;
    match setting(&map, key, Some(env)) {
        None => false,
        Some(v) => v == "true",
    }
}
pub async fn identity(
    State(s): State<TrackingState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
) -> HandlerResult {
    let Some(ba_id) = user
        .as_ref()
        .map(|Extension(u)| u.central_user_id.clone())
        .filter(|x| !x.is_empty())
    else {
        return Ok(Json(json!({"externalId": Value::Null})));
    };
    let t = tenant_pub(&ctx)?;
    // externalId (flag-gated, lazily assigned)
    let mut external_id: Option<String> = None;
    if flag(
        &s,
        t,
        "tracking_customer_external_id",
        "TRACKING_CUSTOMER_EXTERNAL_ID",
    )
    .await
    {
        let ba_q = ba_id.clone();
        let profile: Option<(String, Option<String>)> = with_tenant(&s.db, t, ro(), |conn| {
            Box::pin(async move {
                let r = sqlx::query_as(
                    r#"SELECT id, "externalId" FROM "CustomerProfile"
                       WHERE tenant_id = $1::uuid AND "betterAuthUserId" = $2 LIMIT 1"#,
                )
                .bind(t)
                .bind(&ba_q)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                Ok::<_, ApiError>(r)
            })
        })
        .await?;
        if let Some((profile_id, existing)) = profile {
            external_id = match existing.filter(|x| !x.is_empty()) {
                Some(v) => Some(v),
                None => {
                    let new_id = Uuid::new_v4().to_string();
                    let profile_q = profile_id.clone();
                    let updated: Option<(Option<String>,)> = with_tenant(&s.db, t, rw(), |conn| {
                        Box::pin(async move {
                            let r = sqlx::query_as(
                                r#"UPDATE "CustomerProfile" SET "externalId" = $3
                                       WHERE tenant_id = $1::uuid AND id = $2
                                         AND "externalId" IS NULL
                                       RETURNING "externalId""#,
                            )
                            .bind(t)
                            .bind(&profile_q)
                            .bind(&new_id)
                            .fetch_optional(&mut *conn)
                            .await
                            .map_err(repo::db_err)?;
                            Ok::<_, ApiError>(r)
                        })
                    })
                    .await?;
                    match updated {
                        Some((v,)) => v,
                        None => {
                            // concurrent ensure won; re-read
                            let reread: Option<(Option<String>,)> =
                                with_tenant(&s.db, t, ro(), |conn| {
                                    Box::pin(async move {
                                        let r = sqlx::query_as(
                                            r#"SELECT "externalId" FROM "CustomerProfile"
                                               WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1"#,
                                        )
                                        .bind(t)
                                        .bind(&profile_id)
                                        .fetch_optional(&mut *conn)
                                        .await
                                        .map_err(repo::db_err)?;
                                        Ok::<_, ApiError>(r)
                                    })
                                })
                                .await?;
                            reread.and_then(|r| r.0)
                        }
                    }
                }
            };
        }
    }
    let mut out = Map::new();
    out.insert(
        "externalId".into(),
        external_id.map_or(Value::Null, |v| json!(v)),
    );
    // Advanced matching hashes (flag-gated)
    if flag(
        &s,
        t,
        "tracking_advanced_matching",
        "TRACKING_ADVANCED_MATCHING",
    )
    .await
    {
        let profile: Option<(Option<String>, Option<String>, Option<String>)> =
            with_tenant(&s.db, t, ro(), |conn| {
                Box::pin(async move {
                    let r = sqlx::query_as(
                        r#"SELECT email, phone, name FROM "CustomerProfile"
                           WHERE tenant_id = $1::uuid AND "betterAuthUserId" = $2 LIMIT 1"#,
                    )
                    .bind(t)
                    .bind(ba_id.clone())
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    Ok::<_, ApiError>(r)
                })
            })
            .await?;
        if let Some((email, phone, name)) = profile {
            if let Some(em) = email.as_deref().and_then(hash_email) {
                out.insert("em".into(), json!(em));
            }
            if let Some(ph) = phone.as_deref().and_then(hash_phone) {
                out.insert("ph".into(), json!(ph));
            }
            let parts: Vec<&str> = name.as_deref().unwrap_or("").split_whitespace().collect();
            let (first, last) = match parts.len() {
                0 => (None, None),
                1 => (Some(parts[0].to_string()), None),
                n => (
                    Some(parts[..n - 1].join(" ")),
                    Some(parts[n - 1].to_string()),
                ),
            };
            if let Some(fn_hash) = first.as_deref().and_then(hash_name) {
                out.insert("fn".into(), json!(fn_hash));
            }
            if let Some(ln_hash) = last.as_deref().and_then(hash_name) {
                out.insert("ln".into(), json!(ln_hash));
            }
        }
    }
    // fbLoginId: central-auth seam absent -> omitted (Node null).
    Ok(Json(Value::Object(out)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tracking::handlers_shared::{merge_context, sanitize_url};
    #[test]
    fn sanitize_strips_query() {
        assert_eq!(
            sanitize_url(Some("https://shop.example/orders?t=secret#x")).as_deref(),
            Some("https://shop.example/orders")
        );
        assert_eq!(
            sanitize_url(Some("/orders?t=1")).as_deref(),
            Some("/orders")
        );
        assert_eq!(sanitize_url(Some("")), None);
    }
    #[test]
    fn hashes() {
        assert!(hash_email(" A@B.co ").is_some());
        assert!(hash_email("cust_1@x.co").is_none());
        assert_eq!(hash_phone("01700000000"), hash_phone("+8801700000000"));
        assert!(hash_name("Md. Rahim").is_some());
    }
    #[test]
    fn merge_rotating() {
        let existing = json!({"identifiers": {"meta": {
            "fbp": {"value": "old", "firstSeenAt": "t0", "lastSeenAt": "t0"}}}});
        let merged = merge_context(
            Some(&existing),
            &json!({"identifiers": {"meta": {"fbp": "new"}}}),
        );
        assert_eq!(merged["identifiers"]["meta"]["fbp"]["value"], "new");
        assert_eq!(merged["identifiers"]["meta"]["fbp"]["firstSeenAt"], "t0");
    }
}
