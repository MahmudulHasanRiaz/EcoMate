//! Wave-22 internal handlers A: impersonation, inbox bindings,
//! payment methods, secret settings proxies, tenant invoices/
//! coupon/proof/PDF, media retention, entitlements. Service-token
//! guard first on every route (Node InternalServiceGuard).

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, header};
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;

use super::billing_repo;
use super::handlers::guard;
use super::validate::{bad, req_str, req_uuid, shape_secret_section, uuid};
use super::writes;
use crate::error::{ApiError, HandlerResult};
use crate::state::PlatformState;

fn not_found(m: &str) -> ApiError {
    ApiError(HttpError::not_found(m.to_string()))
}

/// POST impersonations/consumed (200).
pub async fn impersonation_consumed(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> HandlerResult {
    guard(&state, &headers)?;
    let handoff_id = req_uuid(&body, "handoffId")?;
    let organization_id = req_uuid(&body, "organizationId")?;
    let target = req_str(&body, "targetUserId", 0, usize::MAX)?;
    let admin = req_str(&body, "adminUserId", 0, usize::MAX)?;
    let consumed_at = req_str(&body, "consumedAt", 0, usize::MAX)?;
    if time::OffsetDateTime::parse(&consumed_at, &time::format_description::well_known::Rfc3339)
        .is_err()
    {
        return Err(bad("consumedAt must be a valid ISO 8601 date string"));
    }
    let recorded = state
        .system_write("internal.write", |conn| {
            Box::pin(async move {
                writes::record_impersonation(
                    conn,
                    &organization_id,
                    &handoff_id,
                    &target,
                    &admin,
                    &consumed_at,
                )
                .await
            })
        })
        .await?;
    Ok(Json(if recorded {
        json!({"ok": true, "recorded": true})
    } else {
        json!({"ok": true, "recorded": false, "duplicate": true})
    }))
}

/// POST inbox-bindings/claim (200).
pub async fn claim_binding(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> HandlerResult {
    guard(&state, &headers)?;
    let channel = req_str(&body, "channel", 1, 64)?.trim().to_lowercase();
    let external = req_str(&body, "externalAccountId", 1, 512)?
        .trim()
        .to_string();
    let tenant_id = req_str(&body, "tenantId", 1, 128)?;
    let connection_id = req_str(&body, "connectionId", 1, 128)?;
    let binding = state
        .system_write("internal.write", |conn| {
            Box::pin(async move {
                writes::claim_binding(conn, &channel, &external, &tenant_id, &connection_id).await
            })
        })
        .await?;
    Ok(Json(binding))
}

/// POST inbox-bindings/release (200).
pub async fn release_binding(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> HandlerResult {
    guard(&state, &headers)?;
    let channel = req_str(&body, "channel", 1, 64)?.trim().to_lowercase();
    let external = req_str(&body, "externalAccountId", 1, 512)?
        .trim()
        .to_string();
    let tenant_id = req_str(&body, "tenantId", 1, 128)?;
    let (ch, ex) = (channel.clone(), external.clone());
    state
        .system_write("internal.write", |conn| {
            Box::pin(async move { writes::release_binding(conn, &ch, &ex, &tenant_id).await })
        })
        .await?;
    Ok(Json(json!({
        "released": true, "channel": channel, "externalAccountId": external,
    })))
}

/// Resolve query.
#[derive(Debug, Deserialize)]
pub struct ResolveBindingQuery {
    pub channel: Option<String>,
    #[serde(rename = "externalAccountId")]
    pub external_account_id: Option<String>,
}

/// GET inbox-bindings/resolve.
pub async fn resolve_binding(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Query(q): Query<ResolveBindingQuery>,
) -> HandlerResult {
    guard(&state, &headers)?;
    let channel = q
        .channel
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let external = q
        .external_account_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let (Some(channel), Some(external)) = (channel, external) else {
        return Err(bad("channel and externalAccountId are required"));
    };
    let channel = channel.to_lowercase();
    let external = external.to_string();
    let binding = state
        .system_read("internal.read", |conn| {
            Box::pin(async move { writes::resolve_binding(conn, &channel, &external).await })
        })
        .await?;
    binding
        .map(Json)
        .ok_or_else(|| not_found("Inbox binding not found"))
}

/// GET payment-methods.
pub async fn payment_methods(
    State(state): State<PlatformState>,
    headers: HeaderMap,
) -> HandlerResult {
    guard(&state, &headers)?;
    let methods = state
        .system_read("internal.read", |conn| {
            Box::pin(async move { writes::payment_methods(conn).await })
        })
        .await?;
    Ok(Json(methods))
}

/// One secret-settings section spec: (stored key, sections).
/// Sections: (name, fields[(field, is_secret)]); empty name =
/// flat section (shopify).
struct SecretSpec {
    key: &'static str,
    label: &'static str,
    sections: &'static [(&'static str, &'static [(&'static str, bool)])],
    stored_flag: bool,
}

async fn secret_settings(
    state: &PlatformState,
    headers: &HeaderMap,
    spec: SecretSpec,
) -> HandlerResult {
    guard(state, headers)?;
    let key = spec.key;
    let stored = state
        .system_read("internal.read", |conn| {
            Box::pin(async move { writes::setting_row(conn, key).await })
        })
        .await?;
    let is_record = stored.as_ref().is_some_and(Value::is_object);
    // Decrypt enc:v1: secret fields in memory (Node internal
    // settings proxy returns plaintext to the service-token
    // caller only). Without this the auth service's OAuth
    // settings fetch 501s on every encrypted row and social
    // login stays disabled. Undecryptable = section disabled
    // by decrypt_row, never ciphertext exposed.
    let mut root = stored.clone().unwrap_or(Value::Null);
    crate::settings::secret::decrypt_row(
        key,
        &mut root,
        crate::settings::secret::cipher().as_ref(),
    );
    let mut out = serde_json::Map::new();
    for (name, fields) in spec.sections {
        let section = if name.is_empty() {
            root.clone()
        } else {
            root.get(*name).cloned().unwrap_or(Value::Null)
        };
        let shaped = shape_secret_section(&section, fields).map_err(|()| {
            ApiError::not_ported(&format!(
                "{} secret decryption (APP_ENCRYPTION_KEY cipher seam in ecomate-platform)",
                spec.label
            ))
        })?;
        if name.is_empty() {
            if let Value::Object(map) = shaped {
                out.extend(map);
            }
        } else {
            out.insert((*name).into(), shaped);
        }
    }
    if spec.stored_flag {
        out.insert("stored".into(), json!(is_record));
    }
    Ok(Json(Value::Object(out)))
}

/// GET settings/oauth (full config incl. decrypted secrets to
/// the service-token caller; ciphertext -> conditional 501).
pub async fn oauth_settings(
    State(state): State<PlatformState>,
    headers: HeaderMap,
) -> HandlerResult {
    const F: &[(&str, bool)] = &[("clientId", false), ("clientSecret", true)];
    secret_settings(
        &state,
        &headers,
        SecretSpec {
            key: "oauth",
            label: "OAuth settings",
            sections: &[("google", F), ("github", F), ("facebook", F)],
            stored_flag: false,
        },
    )
    .await
}

/// GET settings/shopify-oauth.
pub async fn shopify_oauth_settings(
    State(state): State<PlatformState>,
    headers: HeaderMap,
) -> HandlerResult {
    secret_settings(
        &state,
        &headers,
        SecretSpec {
            key: "shopify_oauth",
            label: "Shopify OAuth settings",
            sections: &[("", &[("clientId", false), ("clientSecret", true)])],
            stored_flag: true,
        },
    )
    .await
}

/// GET settings/inbox-channel-apps.
pub async fn inbox_channel_apps(
    State(state): State<PlatformState>,
    headers: HeaderMap,
) -> HandlerResult {
    secret_settings(
        &state,
        &headers,
        SecretSpec {
            key: "inbox_channel_apps",
            label: "Inbox channel apps settings",
            sections: &[
                (
                    "meta",
                    &[
                        ("appId", false),
                        ("appSecret", true),
                        ("configId", false),
                        ("verifyToken", true),
                        ("graphVersion", false),
                    ],
                ),
                ("whatsapp", &[("configId", false)]),
                (
                    "tiktok",
                    &[
                        ("clientId", false),
                        ("clientSecret", true),
                        ("authUrl", false),
                    ],
                ),
            ],
            stored_flag: true,
        },
    )
    .await
}

/// GET settings/marketing-attribution-apps.
pub async fn marketing_attribution_apps(
    State(state): State<PlatformState>,
    headers: HeaderMap,
) -> HandlerResult {
    secret_settings(
        &state,
        &headers,
        SecretSpec {
            key: "marketing_attribution_apps",
            label: "Marketing attribution apps settings",
            sections: &[
                ("meta", &[("appId", false), ("appSecret", true)]),
                (
                    "google",
                    &[
                        ("clientId", false),
                        ("clientSecret", true),
                        ("developerToken", true),
                        ("loginCustomerId", false),
                    ],
                ),
                ("tiktok", &[("appId", false), ("appSecret", true)]),
            ],
            stored_flag: true,
        },
    )
    .await
}

/// GET tenants/{id}/invoices (bare array, limit+1 probe).
pub async fn tenant_invoices(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> HandlerResult {
    guard(&state, &headers)?;
    let tenant_id = uuid(&id)?;
    let invoice_id = query
        .get("invoiceId")
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    let status_raw = query
        .get("status")
        .map(|v| v.trim().to_uppercase())
        .filter(|v| !v.is_empty());
    const STATUSES: [&str; 5] = ["DRAFT", "OPEN", "PAID", "VOID", "UNCOLLECTIBLE"];
    if let Some(status) = &status_raw
        && !STATUSES.contains(&status.as_str())
    {
        return Err(bad(format!(
            "Unknown invoice status \"{status}\" — expected one of {}",
            STATUSES.join(", ")
        )));
    }
    let bound = |name: &str, fallback: i64| -> Result<i64, ApiError> {
        match query.get(name) {
            None => Ok(fallback),
            Some(raw) if raw.trim().is_empty() => Ok(fallback),
            Some(raw) => {
                let value: f64 = raw.trim().parse().map_err(|_| {
                    bad(format!(
                        "Invoice list {name} must be a non-negative integer"
                    ))
                })?;
                if !value.is_finite() || value.fract() != 0.0 || value < 0.0 {
                    return Err(bad(format!(
                        "Invoice list {name} must be a non-negative integer"
                    )));
                }
                Ok(value as i64)
            }
        }
    };
    let limit = bound("limit", 200)?.clamp(1, 500);
    let offset = bound("offset", 0)?;
    let mut invoices = state
        .system_read("internal.read", |conn| {
            Box::pin(async move {
                writes::tenant_invoices(
                    conn,
                    &tenant_id,
                    invoice_id.as_deref(),
                    status_raw.as_deref(),
                    limit + 1,
                    offset,
                )
                .await
            })
        })
        .await?;
    if invoices.len() as i64 > limit {
        tracing::warn!(
            "tenantInvoices truncated: more than {limit} invoices match; returning newest {limit}"
        );
        invoices.truncate(limit as usize);
    }
    Ok(Json(Value::Array(invoices)))
}

/// POST tenants/{id}/invoices/{invoiceId}/coupon (200).
pub async fn apply_coupon(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path((id, invoice_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> HandlerResult {
    guard(&state, &headers)?;
    let tenant_id = uuid(&id)?;
    let invoice_id = uuid(&invoice_id)?;
    let code_raw = req_str(&body, "code", 1, 30)?;
    let code = code_raw.trim().to_uppercase();
    if code.is_empty() {
        return Err(bad("Coupon code is required"));
    }
    let out = state
        .system_write("internal.write", |conn| {
            Box::pin(async move {
                billing_repo::apply_coupon(conn, &tenant_id, &invoice_id, &code).await
            })
        })
        .await?;
    Ok(Json(out))
}

/// POST tenants/{id}/proofs (201, Nest POST default).
pub async fn submit_proof(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    guard(&state, &headers)?;
    let tenant_id = uuid(&id)?;
    let invoice_id = req_uuid(&body, "invoiceId")?;
    let method_id = req_uuid(&body, "methodId")?;
    let amount = body
        .get("amount")
        .and_then(Value::as_f64)
        .ok_or_else(|| bad("amount must be a number conforming to the specified constraints"))?;
    // @IsNumber maxDecimalPlaces 2, @Min 0.01, @Max 999_999_999.
    let amount_text = crate::rowjson::money_text(amount).map_err(bad)?;
    let amount_poisha = super::paid::parse_poisha(&amount_text);
    if (amount * 100.0).fract().abs() > 1e-9 && amount_text.parse::<f64>().unwrap_or(0.0) != amount
    {
        return Err(bad(
            "amount must be a number conforming to the specified constraints",
        ));
    }
    if !(0.01..=999_999_999.0).contains(&amount) {
        return Err(bad(if amount < 0.01 {
            "amount must not be less than 0.01"
        } else {
            "amount must not be greater than 999999999"
        }));
    }
    let transaction_id = req_str(&body, "transactionId", 3, 100)?;
    let sender = super::validate::opt_str(&body, "senderNumber", 30)?;
    let note = super::validate::opt_str(&body, "note", 500)?;
    let proof = state
        .system_write("internal.write", |conn| {
            Box::pin(async move {
                billing_repo::submit_proof(
                    conn,
                    &tenant_id,
                    &invoice_id,
                    &method_id,
                    amount_poisha,
                    &transaction_id,
                    sender.as_deref(),
                    note.as_deref(),
                )
                .await
            })
        })
        .await?;
    Ok((axum::http::StatusCode::CREATED, Json(proof)).into_response())
}

/// GET tenants/{id}/invoices/{invoiceId}/pdf.
pub async fn invoice_pdf(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path((id, invoice_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    guard(&state, &headers)?;
    let tenant_id = uuid(&id)?;
    let invoice_id = uuid(&invoice_id)?;
    let out = state
        .system_read("internal.read", |conn| {
            Box::pin(async move { billing_repo::invoice_pdf(conn, &tenant_id, &invoice_id).await })
        })
        .await?;
    let Some((filename, bytes)) = out else {
        return Err(not_found("Invoice not found"));
    };
    Ok((
        [
            (header::CONTENT_TYPE, "application/pdf".to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{filename}\""),
            ),
        ],
        Bytes::from(bytes),
    )
        .into_response())
}

/// GET tenants/{id}/media-retention.
pub async fn media_retention(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> HandlerResult {
    guard(&state, &headers)?;
    let tenant_id = uuid(&id)?;
    let out = state
        .system_read("internal.read", |conn| {
            Box::pin(async move { writes::media_retention(conn, &tenant_id).await })
        })
        .await?;
    Ok(Json(out))
}

/// GET tenants/{id}/entitlements.
pub async fn entitlements(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> HandlerResult {
    guard(&state, &headers)?;
    let tenant_id = uuid(&id)?;
    let out = state
        .system_read("internal.read", |conn| {
            Box::pin(async move { writes::entitlements(conn, &tenant_id).await })
        })
        .await?;
    Ok(Json(out))
}
