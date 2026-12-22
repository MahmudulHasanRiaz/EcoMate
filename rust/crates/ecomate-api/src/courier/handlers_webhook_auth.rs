//! Courier webhook authentication (Node courier-webhook.
//! controller authenticate* + secretCandidates F-2): account
//! candidates (booking account first) then legacy row, constant-
//! time compare per candidate, fail closed when unconfigured.
//! Secrets never logged. Encrypted candidates with no cipher
//! seam = conditional honest 501 (verdict unknown), never a
//! guessed 401/accept.

use axum::http::HeaderMap;
use ecomate_db::with_tenant;
use ecomate_integrations::webhook::{timing_safe_equal_text, verify_hmac_sha256_hex};
use uuid::Uuid;

use super::dto::ApiError;
use super::handlers::{CourierState, ro};
use super::repo;

pub(super) const PATHAO_INTEGRATION_SECRET: &str = "f3992ecc-59da-4cbe-a049-a13da2018d51";

pub(super) enum Auth {
    Matched {
        echo: Option<String>,
    },
    Missing(String),
    Mismatch(String),
    Unconfigured(String),
    /// Encrypted secret exists but cipher seam absent.
    SeamMissing,
}

#[derive(Clone)]
struct Candidate {
    account_id: Option<String>,
    secret: Option<String>,
    integration: Option<String>,
}

struct Candidates {
    list: Vec<Candidate>,
    seam_missing: bool,
    any_encrypted: bool,
}

fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

async fn preferred_account(
    s: &CourierState,
    t: Uuid,
    courier: &str,
    consignment: Option<&str>,
) -> Option<String> {
    let consignment = consignment.filter(|c| !c.is_empty())?.to_string();
    let courier = courier.to_string();
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            // Steadfast findSetForConsignment: consignment only.
            let row: Option<(Option<String>,)> = if courier == "steadfast" {
                sqlx::query_as(
                    r#"SELECT "credentialSetId" FROM "Dispatch"
                       WHERE tenant_id=$1::uuid AND "consignmentId"=$2
                       ORDER BY id ASC LIMIT 1"#,
                )
                .bind(t)
                .bind(&consignment)
                .fetch_optional(&mut *conn)
                .await
            } else {
                sqlx::query_as(
                    r#"SELECT "credentialSetId" FROM "Dispatch"
                       WHERE tenant_id=$1::uuid
                         AND courier=$2::"CourierService"
                         AND "consignmentId"=$3
                       ORDER BY id ASC LIMIT 1"#,
                )
                .bind(t)
                .bind(&courier)
                .bind(&consignment)
                .fetch_optional(&mut *conn)
                .await
            }
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.and_then(|r| r.0))
        })
    })
    .await
    .ok()
    .flatten()
}

/// Account candidates + legacy row (Node secretCandidates /
/// steadfast verifyWebhook candidate order).
async fn candidates(
    s: &CourierState,
    t: Uuid,
    courier: &str,
    consignment: Option<&str>,
) -> Result<Candidates, ApiError> {
    let preferred = preferred_account(s, t, courier, consignment).await;
    let courier_owned = courier.to_string();
    type AccountRow = (String, Option<String>, Option<String>);
    let (accounts, legacy) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let accounts: Vec<AccountRow> = sqlx::query_as(
                r#"SELECT id, "credentialsEnc", "webhookSecretEnc"
                   FROM "CourierCredentialSet"
                   WHERE tenant_id=$1::uuid AND courier=$2
                   ORDER BY "isDefault" DESC, "createdAt" ASC"#,
            )
            .bind(t)
            .bind(&courier_owned)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let legacy: Option<(Option<String>, Option<String>)> = sqlx::query_as(
                r#"SELECT "webhookSecret", "pathaoIntegrationSecret"
                   FROM "CourierCredentials"
                   WHERE tenant_id=$1::uuid AND courier=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&courier_owned)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>((accounts, legacy))
        })
    })
    .await?;
    let mut seam_missing = false;
    let mut any_encrypted = false;
    let mut list: Vec<Candidate> = Vec::new();
    for (id, bag_enc, field_enc) in accounts {
        let mut secret: Option<String> = None;
        let mut integration: Option<String> = None;
        for enc in [&bag_enc, &field_enc] {
            if enc.as_deref().is_some_and(|v| !v.is_empty()) {
                any_encrypted = true;
            }
        }
        match &s.cipher {
            None => {
                if bag_enc.as_deref().is_some_and(|v| !v.is_empty())
                    || field_enc.as_deref().is_some_and(|v| !v.is_empty())
                {
                    seam_missing = true;
                }
            }
            Some(cipher) => {
                if let Some(enc) = bag_enc.as_deref().filter(|v| !v.is_empty()) {
                    // Node decryptCredentials: failure logs + skips.
                    if let Ok(bag) = cipher.decrypt(enc) {
                        secret = bag
                            .get("webhookSecret")
                            .and_then(|v| v.as_str())
                            .map(|v| v.trim().to_string())
                            .filter(|v| !v.is_empty());
                        integration = bag
                            .get("pathaoIntegrationSecret")
                            .and_then(|v| v.as_str())
                            .map(|v| v.trim().to_string())
                            .filter(|v| !v.is_empty());
                    }
                }
                if secret.is_none()
                    && let Some(enc) = field_enc.as_deref().filter(|v| !v.is_empty())
                    && let Ok(plain) = cipher.decrypt_text(enc)
                {
                    secret = Some(plain.trim().to_string()).filter(|v| !v.is_empty());
                }
            }
        }
        if secret.is_some() || integration.is_some() {
            list.push(Candidate {
                account_id: Some(id),
                secret,
                integration,
            });
        }
    }
    if let Some(preferred) = &preferred {
        list.sort_by_key(|c| c.account_id.as_deref() != Some(preferred.as_str()));
    }
    if let Some((secret, integration)) = legacy {
        let secret = secret
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());
        let integration = integration
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());
        if secret.is_some() || integration.is_some() {
            list.push(Candidate {
                account_id: None,
                secret,
                integration,
            });
        }
    }
    Ok(Candidates {
        list,
        seam_missing,
        any_encrypted,
    })
}

fn unconfigured(courier: &str, hint: &str) -> String {
    format!("{courier} webhook token not configured — rejected (fail closed). {hint}")
}

/// Authenticate one delivery. DB failure propagates (Node 500,
/// no attempt row — auth runs before processWebhook).
pub(super) async fn authenticate(
    s: &CourierState,
    t: Uuid,
    courier: &str,
    headers: &HeaderMap,
    raw_body: &[u8],
    consignment: Option<&str>,
    query_token: Option<&str>,
) -> Result<Auth, ApiError> {
    let cands = candidates(s, t, courier, consignment).await?;
    let with_secret: Vec<&Candidate> = cands.list.iter().filter(|c| c.secret.is_some()).collect();
    let any_integration = cands.list.iter().find_map(|c| c.integration.clone());
    // Env fallback (RedX only, no stored secret): Node precedence.
    let env_secret = if courier == "redx" && with_secret.is_empty() {
        std::env::var("REDX_WEBHOOK_SECRET")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    } else {
        None
    };
    if with_secret.is_empty() && env_secret.is_none() {
        if cands.seam_missing {
            return Ok(Auth::SeamMissing);
        }
        let _ = cands.any_encrypted;
        return Ok(Auth::Unconfigured(match courier {
            "steadfast" => unconfigured(
                "Steadfast",
                "Set the webhook token in courier settings (Steadfast panel → webhook URL) to enable HMAC verification.",
            ),
            "pathao" => unconfigured(
                "Pathao",
                "Put the exact Secret from Pathao Webhook Integration page into the Webhook Secret box to enable verification.",
            ),
            "carrybee" => unconfigured(
                "Carrybee",
                "Set the webhook secret from the Carrybee Webhook Integration page to enable verification.",
            ),
            _ => unconfigured(
                "RedX",
                "Set the webhook secret (courier settings, or REDX_WEBHOOK_SECRET) matching the token in your RedX callback URL to enable verification.",
            ),
        }));
    }
    let secrets: Vec<(Option<&Candidate>, &str)> = if let Some(env) = &env_secret {
        vec![(None, env.as_str())]
    } else {
        with_secret
            .iter()
            .map(|c| (Some(*c), c.secret.as_deref().unwrap_or_default()))
            .collect()
    };
    // Try EVERY candidate (no early exit on match position).
    let mut matched: Option<Option<&Candidate>> = None;
    match courier {
        "steadfast" => {
            let sig = header(headers, "x-signature");
            for (cand, secret) in &secrets {
                if verify_hmac_sha256_hex(secret, &[raw_body], sig).is_ok() && matched.is_none() {
                    matched = Some(*cand);
                }
            }
            match matched {
                Some(_) => Ok(Auth::Matched { echo: None }),
                None if cands.seam_missing => Ok(Auth::SeamMissing),
                None => Ok(Auth::Mismatch("HMAC signature verification failed".into())),
            }
        }
        "pathao" => {
            let presented = header(headers, "x-pathao-signature");
            for (cand, secret) in &secrets {
                let ok =
                    presented.is_some_and(|p| !p.is_empty() && timing_safe_equal_text(p, secret));
                if ok && matched.is_none() {
                    matched = Some(*cand);
                }
            }
            match matched {
                Some(cand) => Ok(Auth::Matched {
                    echo: Some(
                        cand.and_then(|c| c.integration.clone())
                            .or(any_integration)
                            .unwrap_or_else(|| PATHAO_INTEGRATION_SECRET.into()),
                    ),
                }),
                None if cands.seam_missing => Ok(Auth::SeamMissing),
                None => Ok(Auth::Mismatch(
                    "Signature does not match the registered webhook secret".into(),
                )),
            }
        }
        "carrybee" => {
            let presented: Vec<&str> = [
                header(headers, "x-carrybee-webhook-signature"),
                header(headers, "x-cb-webhook-integration-header"),
            ]
            .into_iter()
            .flatten()
            .filter(|h| !h.is_empty())
            .collect();
            if presented.is_empty() {
                return Ok(Auth::Missing(
                    "Carrybee signature header not provided".into(),
                ));
            }
            for (cand, secret) in &secrets {
                // Both headers must match the SAME account.
                if presented.iter().all(|h| timing_safe_equal_text(h, secret)) && matched.is_none()
                {
                    matched = Some(*cand);
                }
            }
            match matched {
                Some(cand) => Ok(Auth::Matched {
                    echo: Some(cand.and_then(|c| c.secret.clone()).unwrap_or_default()),
                }),
                None if cands.seam_missing => Ok(Auth::SeamMissing),
                None => Ok(Auth::Mismatch(
                    "Signature does not match stored secret".into(),
                )),
            }
        }
        _ => {
            // redx: HMAC header when present, else ?token=.
            let hmac_header = header(headers, "x-redx-signature").filter(|h| !h.is_empty());
            if let Some(sig) = hmac_header {
                for (cand, secret) in &secrets {
                    if verify_hmac_sha256_hex(secret, &[raw_body], Some(sig)).is_ok()
                        && matched.is_none()
                    {
                        matched = Some(*cand);
                    }
                }
                return Ok(match matched {
                    Some(_) => Auth::Matched { echo: None },
                    None if cands.seam_missing => Auth::SeamMissing,
                    None => Auth::Mismatch("HMAC signature verification failed".into()),
                });
            }
            if let Some(token) = query_token.filter(|v| !v.is_empty()) {
                for (cand, secret) in &secrets {
                    if timing_safe_equal_text(token, secret) && matched.is_none() {
                        matched = Some(*cand);
                    }
                }
                return Ok(match matched {
                    Some(_) => Auth::Matched { echo: None },
                    None if cands.seam_missing => Auth::SeamMissing,
                    None => Auth::Mismatch("Callback token verification failed".into()),
                });
            }
            Ok(Auth::Missing(
                "RedX signature header and callback token both missing".into(),
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use ecomate_integrations::webhook::{hex_encode, hmac_sha256, verify_hmac_sha256_hex};

    #[test]
    fn hmac_raw_body_contract() {
        let raw = br#"{"consignment_id":"123","status":"delivered"}"#;
        let sig = hex_encode(&hmac_sha256("tok", &[raw]));
        assert!(verify_hmac_sha256_hex("tok", &[raw], Some(&sig)).is_ok());
        assert!(verify_hmac_sha256_hex("tok", &[b"{}"], Some(&sig)).is_err());
        assert!(verify_hmac_sha256_hex("tok", &[raw], Some("zz")).is_err());
        assert!(verify_hmac_sha256_hex("", &[raw], Some(&sig)).is_err());
    }
}
