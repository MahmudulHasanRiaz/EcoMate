//! Tenant domain handlers (Node DomainsService via
//! tenants.controller). DNS verification is real (dns.rs cascade
//! plus probe); domain rows carry verificationToken in the exact
//! Node console shapes, never logged.

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Extension, Path, State};
use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use uuid::Uuid;

use super::config::{
    DomainConfig, dns_instructions, hostname_re_ok, is_internal_host, normalise_host,
};
use super::dns;
use super::handlers::parse_id;
use super::pure::{now_ms, parse_body, validate_add_domain, validate_redirect};
use super::repo::setting_value;
use super::repo_domains;
use super::repo_lifecycle::tenant_not_found;
use crate::audit::record::AuditEvent;
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, READ_ROLES, WRITE_ROLES, require_read, require_roles};
use crate::state::PlatformState;

fn bad(msg: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(msg))
}

async fn load_config(
    state: &PlatformState,
    op: &OperatorContext,
) -> Result<DomainConfig, ApiError> {
    let stored = state
        .read(op, "tenants.domains.config", |conn| {
            Box::pin(async move { setting_value(conn, "domains").await })
        })
        .await?;
    Ok(DomainConfig::load(Some(&stored)))
}

/// GET /api/tenants/{id}/domains (READ_ROLES)
pub async fn list_domains(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let id = parse_id(&id)?;
    let domains = state
        .read(&op, "tenants.domains.list", |conn| {
            Box::pin(async move { repo_domains::list_domains(conn, id).await })
        })
        .await?;
    Ok(Json(domains))
}

/// POST /api/tenants/{id}/domains (SUPERADMIN/BILLING/SUPPORT)
pub async fn add_domain(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    body: Bytes,
) -> HandlerResult {
    let op = require_roles(&ctx, &READ_ROLES)?;
    let id = parse_id(&id)?;
    let dto = validate_add_domain(&parse_body(&body).map_err(bad)?).map_err(bad)?;
    let config = load_config(&state, &op).await?;
    let now = now_ms();
    let gate = state
        .read(&op, "tenants.domains.add.guard", |conn| {
            Box::pin(async move { repo_domains::feature_gate(conn, id, now).await })
        })
        .await?
        .ok_or_else(tenant_not_found)?;
    let host = normalise_host(&dto.host);
    if !hostname_re_ok(&host) || is_internal_host(&host) {
        return Err(bad("host must be a valid public hostname"));
    }
    let resolution = config.resolve_kind(&host);
    let domain_type = dto.domain_type.clone().unwrap_or_else(|| {
        if resolution.starts_with("tenant:") {
            "SUBDOMAIN".to_string()
        } else {
            "CUSTOM".to_string()
        }
    });
    if domain_type == "CUSTOM" {
        if resolution != "custom" {
            return Err(bad(
                "Custom domains must be outside the platform base domains",
            ));
        }
        if host == config.custom_domain_cname {
            return Err(bad("This host is reserved for the platform"));
        }
        repo_domains::assert_custom_domain_feature(&gate)?;
    } else if resolution != format!("tenant:{}", gate.slug) {
        return Err(bad("Subdomain must be {tenant-slug}.<base domain>"));
    }
    let purpose = if domain_type == "CUSTOM" {
        dto.purpose
            .clone()
            .unwrap_or_else(|| "STANDARD".to_string())
    } else {
        "STANDARD".to_string()
    };
    // Node token: randomBytes(24).hex (48 hex chars). Two v4 UUIDs
    // (CSPRNG) truncated to the same shape; never logged.
    let token = if domain_type == "CUSTOM" {
        Some(format!(
            "{}{}",
            Uuid::new_v4().simple(),
            &Uuid::new_v4().simple().to_string()[..16]
        ))
    } else {
        None
    };
    let is_apex = if domain_type == "CUSTOM" {
        dns::is_zone_apex(&host)
            .await
            .unwrap_or_else(|| host.split('.').count() <= 2)
    } else {
        false
    };
    let role = if purpose == "REDIRECT" {
        "REDIRECT"
    } else {
        "STANDARD"
    };
    let make_primary = purpose == "MAIN";
    let token_for_tx = token.clone();
    let host_for_tx = host.clone();
    let type_for_tx = domain_type.clone();
    let domain = state
        .write_audited(
            &op,
            "tenants.domain.add",
            AuditEvent::tenant(id.to_string(), "Tenant", id.to_string()),
            |conn| {
                Box::pin(async move {
                    repo_domains::insert_domain(
                        conn,
                        id,
                        &host_for_tx,
                        &type_for_tx,
                        token_for_tx.as_deref(),
                        role,
                        is_apex,
                        make_primary,
                        now,
                    )
                    .await
                })
            },
        )
        .await?;
    let dns = token
        .as_deref()
        .map(|t| dns_instructions(&config, &host, Some(t), is_apex));
    Ok(Json(json!({"domain": domain, "dns": dns})))
}

/// POST /api/tenants/{id}/domains/{domainId}/verify
/// (SUPERADMIN/BILLING/SUPPORT)
pub async fn verify_domain(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path((id, domain_id)): Path<(String, String)>,
) -> HandlerResult {
    let op = require_roles(&ctx, &READ_ROLES)?;
    let id = parse_id(&id)?;
    let domain_id = parse_id(&domain_id)?;
    let domain = state
        .read(&op, "tenants.domain.verify.guard", |conn| {
            Box::pin(async move { repo_domains::guard_domain(conn, id, domain_id).await })
        })
        .await?
        .ok_or_else(|| ApiError::not_found("Domain"))?;
    let host = domain
        .get("host")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if domain.get("type").and_then(Value::as_str) != Some("CUSTOM") {
        // Platform subdomain: probe + persist TLS truth instead
        // of the old no-op success that left tlsStatus /
        // lastCheckedAt NULL ("Not issued / Never") on hosts
        // whose HTTPS already loads.
        let na = json!({
            "ok": true, "expected": "", "found": [],
            "result": "found", "source": "not-applicable",
        });
        let probe = crate::jobs::repo::probe_host_default(&host).await;
        let probe_ok = probe["ok"].as_bool().unwrap_or(false);
        let tls_status = crate::jobs::repo::tls_status_after_probe(
            domain.get("tlsStatus").and_then(Value::as_str),
            false,
            probe_ok,
        );
        let now = now_ms();
        let mut enriched = state
            .write_audited(
                &op,
                "tenants.domain.verify.tls",
                AuditEvent::tenant(id.to_string(), "TenantDomain", domain_id.to_string()),
                |conn| {
                    Box::pin(async move {
                        repo_domains::stamp_tls(conn, id, domain_id, tls_status, now).await
                    })
                },
            )
            .await?;
        if let Some(obj) = enriched.as_object_mut() {
            let target = if domain.get("role").and_then(Value::as_str) == Some("REDIRECT") {
                state
                    .read(&op, "tenants.domain.verify.main", |conn| {
                        Box::pin(async move { repo_domains::main_host(conn, id).await })
                    })
                    .await?
                    .map(Value::String)
                    .unwrap_or(Value::Null)
            } else {
                Value::Null
            };
            obj.insert("redirectToHost".into(), target);
        }
        return Ok(Json(json!({
            "verified": probe_ok,
            "domain": enriched,
            "checks": {
                "txt": na,
                "traffic": {
                    "ok": true, "via": null, "expected": [], "found": [],
                    "result": "found", "source": "not-applicable",
                },
                "cname": na,
                "tls": {
                    "ok": probe_ok, "status": tls_status,
                    "error": probe["error"], "notAfter": probe["notAfter"],
                    "daysRemaining": probe["daysRemaining"],
                },
            },
            "dns": null,
        })));
    }
    let config = load_config(&state, &op).await?;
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
    let instructions = dns_instructions(&config, &host, token.as_deref(), is_apex);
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
    let cname_ok = cname_lookup
        .values
        .iter()
        .any(|v| normalise_host(v) == config.custom_domain_cname);
    let a_ok = a_lookup.values.iter().any(|v| config.edge_ipv4.contains(v));
    let aaaa_ok = aaaa_lookup
        .values
        .iter()
        .any(|v| config.edge_ipv6.contains(&v.to_lowercase()));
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
        config
            .edge_ipv4
            .iter()
            .chain(config.edge_ipv6.iter())
            .cloned()
            .collect()
    } else {
        let mut expected = vec![config.custom_domain_cname.clone()];
        expected.extend(config.edge_ipv4.iter().cloned());
        expected.extend(config.edge_ipv6.iter().cloned());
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
                config.custom_domain_cname.clone()
            },
            "found": traffic_found, "result": traffic_result,
            "source": traffic_source,
        },
    });
    let verified = txt_ok && traffic_ok;
    let now = now_ms();
    if !verified {
        let pending = state
            .write_audited(
                &op,
                "tenants.domain.verify.failed",
                AuditEvent::tenant(id.to_string(), "TenantDomain", domain_id.to_string()),
                |conn| {
                    Box::pin(async move {
                        repo_domains::mark_checked(conn, id, domain_id, is_apex, now).await
                    })
                },
            )
            .await?;
        return Ok(Json(json!({
            "verified": false, "domain": pending,
            "checks": checks, "dns": instructions,
        })));
    }
    let siblings = state
        .read(&op, "tenants.domain.verify.siblings", |conn| {
            Box::pin(async move { repo_domains::siblings(conn, id).await })
        })
        .await?;
    let has_verified_custom_main = siblings.iter().any(|(sid, ty, status, primary)| {
        *sid != domain_id
            && *primary
            && ty == "CUSTOM"
            && (status == "VERIFIED" || status == "ACTIVE")
    });
    let promote = domain.get("role").and_then(Value::as_str) != Some("REDIRECT")
        && (domain.get("isPrimary").and_then(Value::as_bool) == Some(true)
            || domain.get("makePrimaryOnVerify").and_then(Value::as_bool) == Some(true)
            || !has_verified_custom_main);
    let probe = crate::jobs::repo::probe_host_default(&host).await;
    let probe_ok = probe["ok"].as_bool().unwrap_or(false);
    let tls_status = crate::jobs::repo::tls_status_after_probe(
        domain.get("tlsStatus").and_then(Value::as_str),
        true,
        probe_ok,
    );
    let updated = state
        .write_audited(
            &op,
            "tenants.domain.verify",
            AuditEvent::tenant(id.to_string(), "TenantDomain", domain_id.to_string()),
            |conn| {
                Box::pin(async move {
                    repo_domains::verify_domain(
                        conn, id, domain_id, is_apex, promote, now, tls_status,
                    )
                    .await
                })
            },
        )
        .await?;
    let mut checks = checks;
    if let Some(obj) = checks.as_object_mut() {
        obj.insert(
            "tls".into(),
            json!({
                "ok": probe_ok, "status": tls_status,
                "error": probe["error"], "notAfter": probe["notAfter"],
                "daysRemaining": probe["daysRemaining"],
            }),
        );
    }
    Ok(Json(json!({
        "verified": true, "domain": updated,
        "checks": checks, "dns": instructions,
    })))
}

/// POST /api/tenants/{id}/domains/{domainId}/main
/// (SUPERADMIN/BILLING/SUPPORT)
pub async fn set_main(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path((id, domain_id)): Path<(String, String)>,
) -> HandlerResult {
    let op = require_roles(&ctx, &READ_ROLES)?;
    let id = parse_id(&id)?;
    let domain_id = parse_id(&domain_id)?;
    let now = now_ms();
    let domain = state
        .read(&op, "tenants.domain.set_main.guard", |conn| {
            Box::pin(async move { repo_domains::guard_domain(conn, id, domain_id).await })
        })
        .await?
        .ok_or_else(|| ApiError::not_found("Domain"))?;
    if domain.get("type").and_then(Value::as_str) == Some("CUSTOM") {
        let status = domain.get("status").and_then(Value::as_str).unwrap_or("");
        if status != "VERIFIED" && status != "ACTIVE" {
            return Err(bad("Only a verified domain can become the main domain"));
        }
        let gate = state
            .read(&op, "tenants.domain.set_main.gate", |conn| {
                Box::pin(async move { repo_domains::feature_gate(conn, id, now).await })
            })
            .await?
            .ok_or_else(tenant_not_found)?;
        repo_domains::assert_custom_domain_feature(&gate)?;
    }
    let updated = state
        .write_audited(
            &op,
            "tenants.domain.set_main",
            AuditEvent::tenant(id.to_string(), "TenantDomain", domain_id.to_string()),
            |conn| Box::pin(async move { repo_domains::set_main(conn, id, domain_id, now).await }),
        )
        .await?;
    Ok(Json(updated))
}

/// PATCH /api/tenants/{id}/domains/{domainId}/redirect
/// (SUPERADMIN/BILLING/SUPPORT)
pub async fn set_redirect(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path((id, domain_id)): Path<(String, String)>,
    body: Bytes,
) -> HandlerResult {
    let op = require_roles(&ctx, &READ_ROLES)?;
    let id = parse_id(&id)?;
    let domain_id = parse_id(&domain_id)?;
    let enabled = validate_redirect(&parse_body(&body).map_err(bad)?).map_err(bad)?;
    let now = now_ms();
    let domain = state
        .read(&op, "tenants.domain.redirect.guard", |conn| {
            Box::pin(async move { repo_domains::guard_domain(conn, id, domain_id).await })
        })
        .await?
        .ok_or_else(|| ApiError::not_found("Domain"))?;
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
        let gate = state
            .read(&op, "tenants.domain.redirect.gate", |conn| {
                Box::pin(async move { repo_domains::feature_gate(conn, id, now).await })
            })
            .await?
            .ok_or_else(tenant_not_found)?;
        repo_domains::assert_custom_domain_feature(&gate)?;
    }
    let updated = state
        .write_audited(
            &op,
            "tenants.domain.redirect",
            AuditEvent::tenant(id.to_string(), "TenantDomain", domain_id.to_string()),
            |conn| {
                Box::pin(async move {
                    repo_domains::set_redirect(conn, id, domain_id, enabled, now).await
                })
            },
        )
        .await?;
    Ok(Json(updated))
}

/// DELETE /api/tenants/{id}/domains/{domainId} (SUPERADMIN/BILLING)
pub async fn remove_domain(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path((id, domain_id)): Path<(String, String)>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let id = parse_id(&id)?;
    let domain_id = parse_id(&domain_id)?;
    let out = state
        .write_audited(
            &op,
            "tenants.domain.remove",
            AuditEvent::tenant(id.to_string(), "TenantDomain", domain_id.to_string()),
            |conn| {
                Box::pin(
                    async move { repo_domains::remove_domain(conn, id, domain_id, now_ms()).await },
                )
            },
        )
        .await?;
    Ok(Json(out))
}
