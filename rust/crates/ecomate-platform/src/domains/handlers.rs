//! Domains handlers (Node domains-admin, internal-domains,
//! domain-probe, edge-redirect, tls-ask controllers +
//! DomainsService). Role gates preserved from the stub mod.rs:
//! config GET/list READ_ROLES, config PATCH SUPERADMIN, console
//! recheck SUPERADMIN/SUPPORT/BILLING, internal tenant domains
//! service-token. Probe/redirect/tls-ask carry their Node edge
//! auth instead (probe: pending-custom host + nonce signature;
//! redirect/tls: TLS_ASK_TOKEN || INTERNAL_SERVICE_SECRET) —
//! the stub's service-token gate would break Caddy, which
//! cannot send that header on those routes.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{Value, json};

use super::config::{
    self, dns_instructions, hmac_sha256_hex, hostname_re_ok, is_internal_host, normalise_host,
    resolve_kind,
};
use super::dns;
use super::dto::{
    bad, parse_uuid, sanitise_path, to_view, validate_add_domain, validate_config_update,
    validate_set_redirect,
};
use super::repo;
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, READ_ROLES, SUPERADMIN_ONLY, require_roles};
use crate::state::{PlatformState, token_matches};
use ecomate_core::error::HttpError;

/// Who acts: console operator or internal service identity.
#[derive(Clone)]
enum Actor {
    Op(OperatorContext),
    System,
}

impl Actor {
    async fn read<T, F>(&self, state: &PlatformState, purpose: &str, f: F) -> Result<T, ApiError>
    where
        F: for<'c> FnOnce(&'c mut sqlx::PgConnection) -> ecomate_db::TxFuture<'c, T, ApiError>,
    {
        match self {
            Actor::Op(op) => state.read(op, purpose, f).await,
            Actor::System => state.system_read(purpose, f).await,
        }
    }

    async fn write<T, F>(&self, state: &PlatformState, purpose: &str, f: F) -> Result<T, ApiError>
    where
        F: for<'c> FnOnce(&'c mut sqlx::PgConnection) -> ecomate_db::TxFuture<'c, T, ApiError>,
    {
        match self {
            Actor::Op(op) => state.write(op, purpose, f).await,
            Actor::System => state.system_write(purpose, f).await,
        }
    }
}

fn internal_actor(state: &PlatformState, headers: &HeaderMap) -> Result<Actor, ApiError> {
    let provided = headers
        .get("x-platform-service-token")
        .and_then(|v| v.to_str().ok());
    if !token_matches(provided, &state.internal_token) {
        return Err(ApiError(HttpError::unauthorized("Unauthorized")));
    }
    Ok(Actor::System)
}

async fn load_config(state: &PlatformState, actor: &Actor) -> Result<Value, ApiError> {
    let stored = actor
        .read(state, "domains.config.read", |conn| {
            Box::pin(async move { repo::domains_setting(conn).await })
        })
        .await?;
    Ok(config::load(stored.as_ref()))
}

/// GET /api/domains/config (READ_ROLES)
pub async fn get_config(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_roles(&ctx, &READ_ROLES)?;
    let cfg = load_config(&state, &Actor::Op(op)).await?;
    Ok(Json(cfg))
}

/// PATCH /api/domains/config (SUPERADMIN)
pub async fn patch_config(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPERADMIN_ONLY)?;
    let input = validate_config_update(&body)?;
    let actor = Actor::Op(op);
    let current = load_config(&state, &actor).await?;
    let next = config::update(&current, &input).map_err(bad)?;
    let stored = next.clone();
    actor
        .write(&state, "domains.config.update", |conn| {
            Box::pin(async move { repo::upsert_domains_setting(conn, &stored).await })
        })
        .await?;
    Ok(Json(next))
}

/// List query (Node listAll params, all strings).
#[derive(Deserialize)]
pub struct ListQuery {
    status: Option<String>,
    search: Option<String>,
    page: Option<String>,
    limit: Option<String>,
}

/// GET /api/domains/tenants (READ_ROLES)
pub async fn list_tenants(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let op = require_roles(&ctx, &READ_ROLES)?;
    // Node: page = max(1, Number(page) || 1), limit clamped 1..100.
    let page = q
        .page
        .as_deref()
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|n| *n != 0.0)
        .map(|n| (n as i64).max(1))
        .unwrap_or(1);
    let limit = q
        .limit
        .as_deref()
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|n| *n != 0.0)
        .map(|n| (n as i64).clamp(1, 100))
        .unwrap_or(50);
    let status = match q.status.as_deref().filter(|s| !s.is_empty()) {
        None => None,
        Some(raw) => {
            let upper = raw.to_uppercase();
            if ["PENDING", "VERIFIED", "FAILED"].contains(&upper.as_str()) {
                Some(upper)
            } else {
                return Err(bad("Unknown domain status"));
            }
        }
    };
    let search = q
        .search
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let out = Actor::Op(op)
        .read(&state, "domains.list", |conn| {
            Box::pin(async move {
                repo::list_all(conn, status.as_deref(), search.as_deref(), page, limit).await
            })
        })
        .await?;
    Ok(Json(out))
}

/// Shared verify/recheck core (Node DomainsService.verify).
/// Returns the full Node result {verified, domain, checks, dns}
/// with the token-bearing domain row.
async fn verify_domain(
    state: &PlatformState,
    actor: &Actor,
    tenant_id: &str,
    domain_id: &str,
) -> Result<Value, ApiError> {
    let (tid, did) = (tenant_id.to_string(), domain_id.to_string());
    let domain = actor
        .read(state, "domains.verify.guard", |conn| {
            Box::pin(async move { repo::guard_domain(conn, &tid, &did).await })
        })
        .await?
        .ok_or_else(repo::domain_not_found)?;
    let host = domain
        .get("host")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if domain.get("type").and_then(Value::as_str) != Some("CUSTOM") {
        let na = json!({
            "ok": true, "expected": "", "found": [],
            "result": "found", "source": "not-applicable",
        });
        let mut enriched = domain.clone();
        let target = if domain.get("role").and_then(Value::as_str) == Some("REDIRECT") {
            let tid2 = tenant_id.to_string();
            actor
                .read(state, "domains.verify.main", |conn| {
                    Box::pin(async move { repo::main_host(conn, &tid2).await })
                })
                .await?
                .map(Value::String)
                .unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        if let Some(obj) = enriched.as_object_mut() {
            obj.insert("redirectToHost".into(), target);
        }
        return Ok(json!({
            "verified": true,
            "domain": enriched,
            "checks": {
                "txt": na,
                "traffic": {
                    "ok": true, "via": null, "expected": [], "found": [],
                    "result": "found", "source": "not-applicable",
                },
                "cname": na,
            },
            "dns": null,
        }));
    }
    let cfg = load_config(state, actor).await?;
    let stored_apex = domain
        .get("isApex")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let is_apex = dns::is_zone_apex(&host)
        .await
        .unwrap_or(stored_apex || host.split('.').count() <= 2);
    let token = domain
        .get("verificationToken")
        .and_then(Value::as_str)
        .map(str::to_string);
    let instructions = dns_instructions(&cfg, &host, token.as_deref(), is_apex);
    let Some(token) = token else {
        return Err(bad("This domain has no verification token"));
    };
    let txt_name = format!("_ecomate-verify.{host}");
    let (txt_lookup, cname_lookup, a_lookup, aaaa_lookup) = tokio::join!(
        dns::lookup_txt(&txt_name),
        dns::lookup_cname(&host),
        dns::lookup_a(&host),
        dns::lookup_aaaa(&host),
    );
    let txt_ok = txt_lookup.values.iter().any(|v| v.trim() == token);
    let cname_target = cfg
        .get("customDomainCname")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let edge4: Vec<String> = cfg
        .get("customDomainEdgeIpv4")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let edge6: Vec<String> = cfg
        .get("customDomainEdgeIpv6")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let cname_ok = cname_lookup
        .values
        .iter()
        .any(|v| normalise_host(v) == cname_target);
    let a_ok = a_lookup.values.iter().any(|v| edge4.contains(v));
    let aaaa_ok = aaaa_lookup
        .values
        .iter()
        .any(|v| edge6.contains(&v.to_lowercase()));
    let mut via: Option<&str> = if cname_ok {
        Some("cname")
    } else if a_ok {
        Some("a")
    } else if aaaa_ok {
        Some("aaaa")
    } else {
        None
    };
    if txt_ok && via.is_none() && dns::probe(&host).await {
        via = Some("http-probe");
    }
    let traffic_ok = via.is_some();
    // Never log TXT values (they carry the token).
    tracing::info!(
        host,
        txt = txt_lookup.class.as_str(),
        via = via.unwrap_or("none"),
        "custom-domain DNS check"
    );
    let traffic_found: Vec<String> = cname_lookup
        .values
        .iter()
        .chain(a_lookup.values.iter())
        .chain(aaaa_lookup.values.iter())
        .cloned()
        .collect();
    let traffic_expected: Vec<String> = if is_apex {
        edge4.iter().chain(edge6.iter()).cloned().collect()
    } else {
        let mut expected = vec![cname_target.clone()];
        expected.extend(edge4.iter().cloned());
        expected.extend(edge6.iter().cloned());
        expected
    };
    let traffic_result = if traffic_ok {
        "found"
    } else if [&cname_lookup, &a_lookup, &aaaa_lookup]
        .iter()
        .any(|l| l.class == dns::DnsClass::ResolverError)
    {
        "resolver-error"
    } else if !traffic_found.is_empty() {
        "found"
    } else {
        "not-found"
    };
    let traffic_source = match via {
        Some("http-probe") => "http-probe".to_string(),
        Some("cname") => cname_lookup.source.clone(),
        Some("a") => a_lookup.source.clone(),
        Some("aaaa") => aaaa_lookup.source.clone(),
        _ => cname_lookup.source.clone(),
    };
    let checks = json!({
        "txt": {
            "ok": txt_ok, "expected": token, "found": txt_lookup.values,
            "result": txt_lookup.class.as_str(), "source": txt_lookup.source,
        },
        "traffic": {
            "ok": traffic_ok, "via": via, "expected": traffic_expected,
            "found": traffic_found, "result": traffic_result,
            "source": traffic_source,
        },
        "cname": {
            "ok": traffic_ok,
            "expected": if is_apex {
                traffic_expected.join(", ")
            } else {
                cname_target.clone()
            },
            "found": traffic_found, "result": traffic_result,
            "source": traffic_source,
        },
    });
    let verified = txt_ok && traffic_ok;
    let (tid, did) = (tenant_id.to_string(), domain_id.to_string());
    if !verified {
        let pending = actor
            .write(state, "domains.verify.failed", |conn| {
                Box::pin(async move { repo::mark_checked(conn, &tid, &did, is_apex).await })
            })
            .await?;
        return Ok(json!({
            "verified": false, "domain": pending,
            "checks": checks, "dns": instructions,
        }));
    }
    let tid2 = tenant_id.to_string();
    let siblings = actor
        .read(state, "domains.verify.siblings", |conn| {
            Box::pin(async move { repo::siblings(conn, &tid2).await })
        })
        .await?;
    let has_verified_custom_main = siblings.iter().any(|(sid, ty, status, primary)| {
        sid != domain_id
            && *primary
            && ty == "CUSTOM"
            && (status == "VERIFIED" || status == "ACTIVE")
    });
    let promote = domain.get("role").and_then(Value::as_str) != Some("REDIRECT")
        && (domain.get("isPrimary").and_then(Value::as_bool) == Some(true)
            || domain.get("makePrimaryOnVerify").and_then(Value::as_bool) == Some(true)
            || !has_verified_custom_main);
    let updated = actor
        .write(state, "domains.verify", |conn| {
            Box::pin(async move { repo::verify_domain(conn, &tid, &did, is_apex, promote).await })
        })
        .await?;
    clear_redirect_cache();
    Ok(json!({
        "verified": true, "domain": updated,
        "checks": checks, "dns": instructions,
    }))
}

/// POST /api/domains/tenants/{id}/recheck
/// (SUPERADMIN/SUPPORT/BILLING; id is the DOMAIN id in Node)
pub async fn admin_recheck(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &["SUPERADMIN", "SUPPORT", "BILLING"])?;
    let domain_id = parse_uuid(&id)?;
    let actor = Actor::Op(op);
    let did = domain_id.clone();
    let domain = actor
        .read(&state, "domains.recheck.guard", |conn| {
            Box::pin(async move { repo::guard_domain_by_id(conn, &did).await })
        })
        .await?
        .ok_or_else(repo::domain_not_found)?;
    let tenant_id = domain
        .get("tenantId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let result = verify_domain(&state, &actor, &tenant_id, &domain_id).await?;
    Ok(Json(result))
}

/// GET /api/internal/tenants/{tenantId}/domains (service token)
pub async fn internal_list(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path(tenant_id): Path<String>,
) -> HandlerResult {
    let actor = internal_actor(&state, &headers)?;
    let tenant_id = parse_uuid(&tenant_id)?;
    let cfg = load_config(&state, &actor).await?;
    let tid = tenant_id.clone();
    let rows = actor
        .read(&state, "domains.internal.list", |conn| {
            Box::pin(async move {
                if !repo::tenant_exists(conn, &tid).await? {
                    return Err(repo::tenant_not_found());
                }
                repo::list_domains(conn, &tid).await
            })
        })
        .await?;
    Ok(Json(Value::Array(
        rows.iter().map(|r| to_view(&cfg, r)).collect(),
    )))
}

/// GET /api/internal/tenants/{tenantId}/websites (service token)
/// Multiple EcoMate Website Phase 3: website listing for the
/// tenant admin Sales Channels -> EcoMate Website group.
pub async fn internal_websites(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path(tenant_id): Path<String>,
) -> HandlerResult {
    let actor = internal_actor(&state, &headers)?;
    let tenant_id = parse_uuid(&tenant_id)?;
    let tid = tenant_id.clone();
    let rows = actor
        .read(&state, "websites.internal.list", |conn| {
            Box::pin(async move {
                if !repo::tenant_exists(conn, &tid).await? {
                    return Err(repo::tenant_not_found());
                }
                repo::list_websites(conn, &tid).await
            })
        })
        .await?;
    Ok(Json(Value::Array(rows)))
}

/// POST /api/internal/tenants/{tenantId}/domains (service token,
/// type forced CUSTOM; 201 Nest POST default)
pub async fn internal_add(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path(tenant_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    let actor = internal_actor(&state, &headers)?;
    let tenant_id = parse_uuid(&tenant_id)?;
    let dto = validate_add_domain(&body)?;
    let cfg = load_config(&state, &actor).await?;
    let tid = tenant_id.clone();
    let gate = actor
        .read(&state, "domains.internal.add.guard", |conn| {
            Box::pin(async move { repo::feature_gate(conn, &tid).await })
        })
        .await?
        .ok_or_else(repo::tenant_not_found)?;
    let host = normalise_host(&dto.host);
    if !hostname_re_ok(&host) || is_internal_host(&host) {
        return Err(bad("host must be a valid public hostname"));
    }
    if resolve_kind(&cfg, &host) != "custom" {
        return Err(bad(
            "Custom domains must be outside the platform base domains",
        ));
    }
    if host
        == cfg
            .get("customDomainCname")
            .and_then(Value::as_str)
            .unwrap_or_default()
    {
        return Err(bad("This host is reserved for the platform"));
    }
    repo::assert_custom_domain_feature(&gate)?;
    let purpose = dto.purpose.unwrap_or_else(|| "STANDARD".to_string());
    // Node token: randomBytes(24).hex (48 hex chars).
    let token = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        &uuid::Uuid::new_v4().simple().to_string()[..16]
    );
    let is_apex = dns::is_zone_apex(&host)
        .await
        .unwrap_or_else(|| host.split('.').count() <= 2);
    let role = if purpose == "REDIRECT" {
        "REDIRECT"
    } else {
        "STANDARD"
    };
    let make_primary = purpose == "MAIN";
    // Phase 5: optional websiteId attaches the domain to one
    // EcoMate Website (Owner/Admin enforced tenant-api side);
    // quarantine + ownership pre-checked so a blocked host
    // never creates a row.
    let website_id = body
        .get("websiteId")
        .and_then(Value::as_str)
        .map(str::to_string);
    if let Some(wid) = &website_id {
        parse_uuid(wid)?;
        let (tid, wid, host_q) = (tenant_id.clone(), wid.clone(), host.clone());
        actor
            .read(&state, "domains.internal.add.website-guard", |conn| {
                Box::pin(async move {
                    crate::websites::repo::assert_domain_attachable(conn, &tid, &wid, &host_q).await
                })
            })
            .await?;
    }
    let (tid, host2, token2) = (tenant_id.clone(), host.clone(), token.clone());
    let domain = actor
        .write(&state, "domains.internal.add", |conn| {
            Box::pin(async move {
                let domain = repo::insert_domain(
                    conn,
                    &tid,
                    &host2,
                    "CUSTOM",
                    Some(&token2),
                    role,
                    is_apex,
                    make_primary,
                )
                .await?;
                if let Some(wid) = &website_id {
                    let domain_id = domain
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    crate::websites::repo::attach_domain(
                        conn,
                        &tid,
                        wid,
                        &domain_id,
                        &host2,
                        make_primary,
                    )
                    .await?;
                }
                Ok::<_, ApiError>(domain)
            })
        })
        .await?;
    let dns = dns_instructions(&cfg, &host, Some(&token), is_apex);
    Ok((
        StatusCode::CREATED,
        Json(json!({"domain": to_view(&cfg, &domain), "dns": dns})),
    )
        .into_response())
}

/// POST .../domains/{domainId}/recheck (service token, 200)
pub async fn internal_recheck(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path((tenant_id, domain_id)): Path<(String, String)>,
) -> HandlerResult {
    let actor = internal_actor(&state, &headers)?;
    let tenant_id = parse_uuid(&tenant_id)?;
    let domain_id = parse_uuid(&domain_id)?;
    let (tid, did) = (tenant_id.clone(), domain_id.clone());
    let owned = actor
        .read(&state, "domains.internal.recheck.owned", |conn| {
            Box::pin(async move { repo::owned_domain(conn, &tid, &did).await })
        })
        .await?;
    if !owned {
        return Err(repo::domain_not_found());
    }
    let cfg = load_config(&state, &actor).await?;
    let result = verify_domain(&state, &actor, &tenant_id, &domain_id).await?;
    let checks = &result["checks"];
    Ok(Json(json!({
        "verified": result["verified"],
        "domain": to_view(&cfg, &result["domain"]),
        "checks": {
            "txt": {
                "ok": checks["txt"]["ok"],
                "result": checks["txt"]["result"],
                "source": checks["txt"]["source"],
            },
            "traffic": checks["traffic"],
            "cname": {
                "ok": checks["cname"]["ok"],
                "expected": checks["cname"]["expected"],
                "found": checks["cname"]["found"],
                "result": checks["cname"]["result"],
                "source": checks["cname"]["source"],
            },
        },
        "dns": result["dns"],
    })))
}

/// POST .../domains/{domainId}/main (service token, 200)
pub async fn internal_set_main(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path((tenant_id, domain_id)): Path<(String, String)>,
) -> HandlerResult {
    let actor = internal_actor(&state, &headers)?;
    let tenant_id = parse_uuid(&tenant_id)?;
    let domain_id = parse_uuid(&domain_id)?;
    let cfg = load_config(&state, &actor).await?;
    let (tid, did) = (tenant_id.clone(), domain_id.clone());
    let domain = actor
        .read(&state, "domains.internal.main.guard", |conn| {
            Box::pin(async move { repo::guard_domain(conn, &tid, &did).await })
        })
        .await?
        .ok_or_else(repo::domain_not_found)?;
    if domain.get("type").and_then(Value::as_str) == Some("CUSTOM") {
        let status = domain.get("status").and_then(Value::as_str).unwrap_or("");
        if status != "VERIFIED" && status != "ACTIVE" {
            return Err(bad("Only a verified domain can become the main domain"));
        }
        let tid2 = tenant_id.clone();
        let gate = actor
            .read(&state, "domains.internal.main.gate", |conn| {
                Box::pin(async move { repo::feature_gate(conn, &tid2).await })
            })
            .await?
            .ok_or_else(repo::tenant_not_found)?;
        repo::assert_custom_domain_feature(&gate)?;
    }
    let (tid, did) = (tenant_id.clone(), domain_id.clone());
    let updated = actor
        .write(&state, "domains.internal.main", |conn| {
            Box::pin(async move { repo::set_main(conn, &tid, &did).await })
        })
        .await?;
    clear_redirect_cache();
    Ok(Json(to_view(&cfg, &updated)))
}

/// PATCH .../domains/{domainId}/redirect (service token)
pub async fn internal_set_redirect(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path((tenant_id, domain_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let actor = internal_actor(&state, &headers)?;
    let tenant_id = parse_uuid(&tenant_id)?;
    let domain_id = parse_uuid(&domain_id)?;
    let enabled = validate_set_redirect(&body)?;
    let cfg = load_config(&state, &actor).await?;
    let (tid, did) = (tenant_id.clone(), domain_id.clone());
    let domain = actor
        .read(&state, "domains.internal.redirect.guard", |conn| {
            Box::pin(async move { repo::guard_domain(conn, &tid, &did).await })
        })
        .await?
        .ok_or_else(repo::domain_not_found)?;
    if domain.get("type").and_then(Value::as_str) != Some("CUSTOM") {
        return Err(bad("Only a custom domain can redirect to the main domain"));
    }
    if enabled {
        let status = domain.get("status").and_then(Value::as_str).unwrap_or("");
        if status != "VERIFIED" && status != "ACTIVE" {
            return Err(bad(
                "Only a verified domain can redirect to the main domain",
            ));
        }
        if domain.get("isPrimary").and_then(Value::as_bool) == Some(true) {
            return Err(bad(
                "The main domain cannot redirect to itself — make another domain main first",
            ));
        }
        let tid2 = tenant_id.clone();
        let gate = actor
            .read(&state, "domains.internal.redirect.gate", |conn| {
                Box::pin(async move { repo::feature_gate(conn, &tid2).await })
            })
            .await?
            .ok_or_else(repo::tenant_not_found)?;
        repo::assert_custom_domain_feature(&gate)?;
    }
    let (tid, did) = (tenant_id.clone(), domain_id.clone());
    let updated = actor
        .write(&state, "domains.internal.redirect", |conn| {
            Box::pin(async move { repo::set_redirect(conn, &tid, &did, enabled).await })
        })
        .await?;
    clear_redirect_cache();
    Ok(Json(to_view(&cfg, &updated)))
}

/// DELETE .../domains/{domainId} (service token)
pub async fn internal_remove(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path((tenant_id, domain_id)): Path<(String, String)>,
) -> HandlerResult {
    let actor = internal_actor(&state, &headers)?;
    let tenant_id = parse_uuid(&tenant_id)?;
    let domain_id = parse_uuid(&domain_id)?;
    let out = actor
        .write(&state, "domains.internal.remove", |conn| {
            Box::pin(async move { repo::remove_domain(conn, &tenant_id, &domain_id).await })
        })
        .await?;
    clear_redirect_cache();
    Ok(Json(out))
}

/// Edge host normalisation (probe/tls controllers): trim, lower,
/// strip :port and trailing dot.
fn edge_host(raw: &str) -> String {
    let lower = raw.trim().to_lowercase();
    let no_port = match lower.rsplit_once(':') {
        Some((h, port)) if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => {
            h.to_string()
        }
        _ => lower,
    };
    no_port.strip_suffix('.').unwrap_or(&no_port).to_string()
}

/// Probe query.
#[derive(Deserialize)]
pub struct ProbeQuery {
    nonce: Option<String>,
}

/// GET /api/internal/domain-probe (Node: no service token; signs
/// host+nonce only while the host is a pending/failed CUSTOM
/// domain — never an open signing oracle).
pub async fn domain_probe(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Query(q): Query<ProbeQuery>,
) -> HandlerResult {
    let host = edge_host(
        headers
            .get(header::HOST)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default(),
    );
    let nonce = q.nonce.unwrap_or_default();
    let unknown = || ApiError(HttpError::not_found("Unknown host"));
    if host.is_empty() || nonce.is_empty() {
        return Err(unknown());
    }
    let host2 = host.clone();
    let domain = Actor::System
        .read(&state, "domains.probe", |conn| {
            Box::pin(async move { repo::probe_domain(conn, &host2).await })
        })
        .await?;
    match domain {
        Some((ty, status)) if ty == "CUSTOM" && (status == "PENDING" || status == "FAILED") => {}
        _ => return Err(unknown()),
    }
    let secret = std::env::var("INTERNAL_SERVICE_SECRET")
        .ok()
        .filter(|v| !v.is_empty())
        .or_else(|| {
            std::env::var("TLS_ASK_TOKEN")
                .ok()
                .filter(|v| !v.is_empty())
        });
    let Some(secret) = secret else {
        return Err(unknown());
    };
    if !(32..=64).contains(&nonce.len())
        || !nonce
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return Err(unknown());
    }
    let signature = hmac_sha256_hex(&secret, &format!("ecomate-domain-probe:{host}:{nonce}"));
    Ok(Json(json!({
        "host": host, "nonce": nonce, "signature": signature,
    })))
}

/// Edge token: TLS_ASK_TOKEN || INTERNAL_SERVICE_SECRET.
fn edge_token() -> Option<String> {
    std::env::var("TLS_ASK_TOKEN")
        .ok()
        .filter(|v| !v.is_empty())
        .or_else(|| {
            std::env::var("INTERNAL_SERVICE_SECRET")
                .ok()
                .filter(|v| !v.is_empty())
        })
}

/// Redirect cache (Node: 15s, cap 1000).
#[allow(clippy::type_complexity)]
fn redirect_cache() -> &'static Mutex<HashMap<String, (Option<String>, Instant)>> {
    static CACHE: std::sync::OnceLock<Mutex<HashMap<String, (Option<String>, Instant)>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn clear_redirect_cache() {
    if let Ok(mut cache) = redirect_cache().lock() {
        cache.clear();
    }
}

/// Node resolveRedirectTarget.
async fn resolve_redirect_target(
    state: &PlatformState,
    cfg: &Value,
    raw_host: &str,
) -> Result<Option<String>, ApiError> {
    let host = normalise_host(raw_host);
    if host.is_empty() {
        return Ok(None);
    }
    let primary = normalise_host(
        cfg.get("primaryDomain")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    );
    if !primary.is_empty() && host == primary {
        return Ok(Some(format!("www.{primary}")));
    }
    if let Ok(cache) = redirect_cache().lock()
        && let Some((target, expires)) = cache.get(&host)
        && *expires > Instant::now()
    {
        return Ok(target.clone());
    }
    let host2 = host.clone();
    let domain = Actor::System
        .read(state, "domains.edge-redirect", |conn| {
            Box::pin(async move { repo::redirect_domain(conn, &host2).await })
        })
        .await?;
    let mut target: Option<String> = None;
    if let Some(d) = domain
        && d.get("type").and_then(Value::as_str) == Some("CUSTOM")
        && d.get("role").and_then(Value::as_str) == Some("REDIRECT")
        && d.get("isPrimary").and_then(Value::as_bool) != Some(true)
        && matches!(
            d.get("status").and_then(Value::as_str),
            Some("VERIFIED" | "ACTIVE")
        )
        && d.get("tenantStatus").and_then(Value::as_str) != Some("DELETED")
    {
        let tid = d
            .get("tenantId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let main = Actor::System
            .read(state, "domains.edge-redirect.main", |conn| {
                Box::pin(async move { repo::main_host(conn, &tid).await })
            })
            .await?;
        if let Some(main) = main
            && main != host
        {
            target = Some(main);
        }
    }
    if let Ok(mut cache) = redirect_cache().lock() {
        if !cache.contains_key(&host) && cache.len() >= 1000 {
            let now = Instant::now();
            cache.retain(|_, (_, expires)| *expires > now);
            if cache.len() >= 1000
                && let Some(oldest) = cache.keys().next().cloned()
            {
                cache.remove(&oldest);
            }
        }
        cache.insert(
            host,
            (
                target.clone(),
                Instant::now() + Duration::from_millis(15_000),
            ),
        );
    }
    Ok(target)
}

/// GET /api/internal/domain-redirect (Caddy forward_auth;
/// x-edge-token, 200 serve / 308 to main host).
pub async fn domain_redirect(
    State(state): State<PlatformState>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let provided = headers.get("x-edge-token").and_then(|v| v.to_str().ok());
    let expected = edge_token().unwrap_or_default();
    if !token_matches(provided, &expected) {
        return Err(ApiError(HttpError::unauthorized("Invalid edge token")));
    }
    let host = headers
        .get("x-forwarded-host")
        .and_then(|v| v.to_str().ok())
        .or_else(|| headers.get(header::HOST).and_then(|v| v.to_str().ok()))
        .unwrap_or_default()
        .to_string();
    let cfg = load_config(&state, &Actor::System).await?;
    let target = resolve_redirect_target(&state, &cfg, &host).await?;
    let Some(target) = target else {
        return Ok(Json(json!({"redirect": false})).into_response());
    };
    let path = sanitise_path(headers.get("x-forwarded-uri").and_then(|v| v.to_str().ok()));
    Ok((
        StatusCode::PERMANENT_REDIRECT,
        [(header::LOCATION, format!("https://{target}{path}"))],
        Json(json!({"redirect": true})),
    )
        .into_response())
}

/// TLS ask query.
#[derive(Deserialize)]
pub struct TlsQuery {
    domain: Option<String>,
    token: Option<String>,
}

/// Node isTlsHostAllowed.
async fn tls_host_allowed(
    state: &PlatformState,
    cfg: &Value,
    raw_host: &str,
) -> Result<bool, ApiError> {
    let host = normalise_host(raw_host);
    if host.is_empty() {
        return Ok(false);
    }
    let primary = normalise_host(
        cfg.get("primaryDomain")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    );
    if !primary.is_empty() && host == primary {
        return Ok(true);
    }
    let host2 = host.clone();
    let domain = Actor::System
        .read(state, "domains.tls-ask", |conn| {
            Box::pin(async move { repo::tls_domain(conn, &host2).await })
        })
        .await?;
    if let Some((ty, status, tenant_status)) = domain {
        if tenant_status == "DELETED" {
            return Ok(false);
        }
        if ty == "SUBDOMAIN" {
            return Ok(true);
        }
        return Ok(status == "VERIFIED" || status == "ACTIVE");
    }
    let resolution = resolve_kind(cfg, &host);
    let Some(slug) = resolution.strip_prefix("tenant:") else {
        return Ok(false);
    };
    let slug = slug.to_string();
    let status = Actor::System
        .read(state, "domains.tls-ask.slug", |conn| {
            Box::pin(async move { repo::tenant_status_by_slug(conn, &slug).await })
        })
        .await?;
    Ok(status.is_some_and(|s| s != "DELETED"))
}

/// Production staging delegate (Node delegateAsk): fail closed.
async fn delegate_ask(host: &str) -> bool {
    if std::env::var("DEPLOYMENT_ENV").as_deref() != Ok("production") {
        return false;
    }
    let url = std::env::var("EDGE_TLS_ASK_DELEGATE_URL")
        .unwrap_or_else(|_| "http://staging-saas-api:4100/api/internal/tls/allow".to_string());
    let Some(token) = std::env::var("EDGE_STAGING_TLS_ASK_TOKEN")
        .ok()
        .filter(|v| !v.is_empty())
    else {
        return false;
    };
    let suffixes = std::env::var("EDGE_TLS_ASK_DELEGATE_SUFFIXES")
        .unwrap_or_else(|_| ".staging.faah.net".to_string());
    let suffix_match = suffixes
        .split(',')
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .any(|s| host.ends_with(&s));
    if url.is_empty() || !suffix_match {
        return false;
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(3000))
        .build();
    let Ok(client) = client else {
        return false;
    };
    let sep = if url.contains('?') { '&' } else { '?' };
    let full = format!("{url}{sep}domain={host}&token={}", token.as_str());
    match client.get(&full).send().await {
        Ok(resp) => {
            if !resp.status().is_success() {
                tracing::warn!(
                    host,
                    status = resp.status().as_u16(),
                    "tls-ask staging delegate denied"
                );
            }
            resp.status().is_success()
        }
        Err(e) => {
            tracing::warn!(host, error = %e, "tls-ask staging delegate unreachable");
            false
        }
    }
}

/// GET /api/internal/tls/allow (Caddy on-demand TLS ask; secret
/// rides the query because Caddy cannot send headers).
pub async fn tls_allow(
    State(state): State<PlatformState>,
    Query(q): Query<TlsQuery>,
) -> HandlerResult {
    let Some(expected) = edge_token() else {
        return Err(ApiError(HttpError::new(
            503,
            "TLS ask endpoint is not configured",
        )));
    };
    if !token_matches(q.token.as_deref(), &expected) {
        return Err(ApiError(HttpError::unauthorized("Unauthorized")));
    }
    let host = edge_host(q.domain.as_deref().unwrap_or_default());
    if host.is_empty() {
        return Err(ApiError(HttpError::not_found("Host is not allowed")));
    }
    let exact_allow: Vec<String> = [
        std::env::var("EDGE_TLS_ASK_ALLOW_HOSTS").unwrap_or_default(),
        std::env::var("EDGE_STAGING_LANDING_HOST").unwrap_or_default(),
        std::env::var("EDGE_STAGING_APEX_HOST").unwrap_or_default(),
    ]
    .join(",")
    .split(',')
    .map(edge_host)
    .filter(|e| !e.is_empty() && !e.ends_with(".localhost") && !e.starts_with("*."))
    .collect();
    if exact_allow.contains(&host) {
        tracing::info!(host, "tls-ask allow reason=exact-allowlist");
        return Ok(Json(json!({"allow": true, "domain": host})));
    }
    // Local lookup failure must not block delegation (Node catch).
    let cfg = load_config(&state, &Actor::System).await;
    if let Ok(cfg) = cfg
        && tls_host_allowed(&state, &cfg, &host).await.unwrap_or(false)
    {
        tracing::info!(host, "tls-ask allow reason=tenant-domain");
        return Ok(Json(json!({"allow": true, "domain": host})));
    }
    if delegate_ask(&host).await {
        tracing::info!(host, "tls-ask allow reason=staging-delegate");
        return Ok(Json(json!({"allow": true, "domain": host})));
    }
    tracing::warn!(
        host,
        allowlist = ?exact_allow,
        env = std::env::var("DEPLOYMENT_ENV").unwrap_or_else(|_| "unset".into()),
        "tls-ask deny reason=no-match"
    );
    Err(ApiError(HttpError::not_found("Host is not allowed")))
}
