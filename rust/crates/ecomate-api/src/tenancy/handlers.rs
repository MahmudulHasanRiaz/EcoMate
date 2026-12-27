//! Thin tenancy handlers (Node tenant-resolve.controller.ts +
//! internal-registry.controller.ts).
use super::dto::*;
use crate::tenant_middleware::{RegistrySnapshot, TenantRegistry};
use axum::Json;
use axum::extract::{Query, State};
use ecomate_db::DbPool;
use ecomate_domain::tenancy::{
    HostResolution, TenantDomainConfig, TenantRecord, WebsiteRecord, normalise_host,
    resolve_tenant_host,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

#[derive(Clone)]
pub struct TenancyState {
    pub db: Arc<DbPool>,
    /// Same registry snapshot the tenant middleware resolves from.
    pub registry: TenantRegistry,
}

#[derive(Debug, Default, Deserialize)]
pub struct ResolveQuery {
    pub host: Option<String>,
}

fn storefront_enabled(features: &Option<Vec<String>>) -> bool {
    match features {
        None => false,
        Some(f) => f.iter().any(|x| x == "*" || x == "storefront"),
    }
}

/// Verdict for one host from a registry snapshot, or None for
/// platform/unknown hosts. Pure so routing identity (tenant +
/// website + role + canonical) is unit-testable without HTTP.
///
/// Identity rules (Phase 2):
/// - An exact registry host row binds host -> (tenant, website,
///   role) and wins over slug classification.
/// - A base-domain slug host with no row is the tenant's
///   default website; its canonical stays `{slug}.{primary}`
///   (legacy single-website behaviour unchanged).
/// - Alias/redirect hosts canonicalise to THEIR website's main
///   host, never to another website of the same tenant.
/// - A disabled/deleted/pending-payment website reports
///   `storefrontEnabled: false` + `websiteStatus`, so the edge
///   serves the branded 503 for that website only.
/// - No configured domain config (registry payload without
///   `domains`, poller down): fail-closed empty config — exact
///   host rows still resolve, slug hosts classify only via
///   their published subdomain row, and no literal domain is
///   ever invented as a fallback base.
pub fn resolve_verdict(snap: &RegistrySnapshot, host: &str) -> Option<Value> {
    let config = snap
        .domain_config
        .clone()
        .unwrap_or_else(|| TenantDomainConfig::from_primary(""));
    let normalised = normalise_host(host);
    let resolution = resolve_tenant_host(host, &config);

    let verdict = |tenant: &TenantRecord,
                   website: Option<&WebsiteRecord>,
                   kind: &str,
                   canonical_host: String,
                   is_alias: bool,
                   is_redirect: bool,
                   website_role: Option<String>| {
        let website_active = website.is_none_or(|w| w.is_active());
        json!({
            "kind": kind,
            "tenantId": tenant.id,
            "slug": tenant.slug,
            "tenantName": tenant.name,
            "websiteId": website.map(|w| w.id.clone()),
            "websiteSlug": website.map(|w| w.slug.clone()),
            "websiteName": website.and_then(|w| w.name.clone()),
            "websiteStatus": website.map(|w| w.status.clone()),
            "websiteRole": website_role,
            "isDefaultWebsite": website.is_none_or(|w| w.is_default),
            "templateId": website.map(|w| w.template_id.clone()),
            "templateVersion": website.and_then(|w| w.template_version.clone()),
            "websiteCanonicalHost": website
                .and_then(|w| w.main_host.clone())
                .or_else(|| tenant.main_host.clone()),
            "canonicalHost": canonical_host,
            "effectiveCanonicalHost": canonical_host,
            "isAlias": is_alias,
            "isRedirect": is_redirect,
            "redirectHost": if is_redirect { json!(canonical_host) } else { Value::Null },
            "redirectStatus": if is_redirect { json!(308) } else { Value::Null },
            "mainHost": tenant.main_host,
            "storefrontEnabled": storefront_enabled(&tenant.features) && website_active,
        })
    };

    if !matches!(resolution, HostResolution::Platform { .. })
        && let Some(binding) = snap.by_host_binding.get(&normalised)
    {
        let tenant = &binding.record;
        let website = binding
            .website_id
            .as_deref()
            .and_then(|id| tenant.website(id))
            .or_else(|| tenant.default_website());
        let website_main = website
            .and_then(|w| w.main_host.clone())
            .or_else(|| tenant.main_host.clone());
        let base_alias = match &resolution {
            HostResolution::Tenant { is_alias, .. } => *is_alias,
            _ => false,
        };
        let role_alias = binding.website_role.as_deref() == Some("ALIAS");
        let fallback_of_non_default = binding.website_role.as_deref() == Some("SUBDOMAIN_FALLBACK")
            && website.is_some_and(|w| !w.is_default)
            && website_main.as_deref() != Some(normalised.as_str());
        let is_alias = binding.is_redirect || role_alias || base_alias || fallback_of_non_default;
        let canonical_host = if is_alias {
            match &resolution {
                HostResolution::Tenant { canonical_host, .. }
                    if website.is_none_or(|w| w.is_default)
                        && !binding.is_redirect
                        && !role_alias =>
                {
                    canonical_host.clone()
                }
                _ => website_main.unwrap_or_else(|| normalised.clone()),
            }
        } else {
            normalised.clone()
        };
        let kind = match &resolution {
            HostResolution::Tenant { .. } => "tenant",
            _ => "custom",
        };
        return Some(verdict(
            tenant,
            website,
            kind,
            canonical_host,
            is_alias,
            binding.is_redirect,
            binding.website_role.clone(),
        ));
    }

    match resolution {
        HostResolution::Tenant {
            slug,
            canonical_host,
            is_alias,
            ..
        } => {
            let tenant = snap.by_slug.get(&slug)?;
            Some(verdict(
                tenant,
                tenant.default_website(),
                "tenant",
                canonical_host,
                is_alias,
                false,
                None,
            ))
        }
        HostResolution::Custom { .. }
        | HostResolution::Platform { .. }
        | HostResolution::Unknown { .. } => None,
    }
}

/// Node resolve: host -> tenant + website verdict / 404
/// 'Unknown host' (platform + malformed + unpublished).
/// Gap: domain TenantDomainConfig has no primaryHealthy/
/// fallbackDomain yet, so effectiveCanonicalHost = canonicalHost
/// (Node only diverges during a primary-domain outage).
pub async fn resolve(
    State(s): State<TenancyState>,
    Query(q): Query<ResolveQuery>,
) -> HandlerResult {
    let host = q.host.as_deref().unwrap_or("").trim().to_string();
    if host.is_empty() {
        return Err(ApiError::bad("host is required"));
    }
    let snap = s.registry.snapshot();
    match resolve_verdict(&snap, &host) {
        Some(verdict) => Ok(Json(verdict)),
        None => Err(ApiError::not_found("Unknown host")),
    }
}

/// Node refresh: TenantRegistrySyncService.refreshNow().
/// Triggers the bin poller immediately (Notify); snapshot swaps
/// when the poll lands, last-known-good kept on failure.
pub async fn refresh(State(s): State<TenancyState>) -> HandlerResult {
    s.registry.request_refresh();
    Ok(Json(json!({
        "refreshed": true,
        "triggered": true,
        "tenants": s.registry.tenant_count(),
    })))
}

#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use ecomate_domain::tenancy::{WebsiteHost, WebsiteRecord};

    fn snapshot() -> RegistrySnapshot {
        let mut config = TenantDomainConfig::from_primary("primary.example");
        config.base_domains = vec!["primary.example".into(), "secondary.example".into()];
        RegistrySnapshot::from_records(
            vec![TenantRecord {
                id: "t-1".into(),
                slug: "shop".into(),
                name: Some("Shop".into()),
                status: "ACTIVE".into(),
                hosts: vec![
                    "a.example.com".into(),
                    "www.a.example.com".into(),
                    "b.example.com".into(),
                    "shop.primary.example".into(),
                ],
                main_host: Some("a.example.com".into()),
                redirect_hosts: vec!["www.a.example.com".into()],
                features: Some(vec!["storefront".into()]),
                websites: vec![
                    WebsiteRecord {
                        id: "w-a".into(),
                        slug: "shop".into(),
                        name: Some("Shop A".into()),
                        status: "ACTIVE".into(),
                        is_default: true,
                        template_id: "classic".into(),
                        main_host: Some("a.example.com".into()),
                        hosts: vec![
                            WebsiteHost {
                                host: "a.example.com".into(),
                                role: Some("PRIMARY".into()),
                                is_redirect: false,
                            },
                            WebsiteHost {
                                host: "www.a.example.com".into(),
                                role: Some("ALIAS".into()),
                                is_redirect: true,
                            },
                            WebsiteHost {
                                host: "shop.primary.example".into(),
                                role: Some("SUBDOMAIN_FALLBACK".into()),
                                is_redirect: false,
                            },
                        ],
                        ..Default::default()
                    },
                    WebsiteRecord {
                        id: "w-b".into(),
                        slug: "shop-b".into(),
                        name: Some("Shop B".into()),
                        status: "DISABLED".into(),
                        template_id: "essential".into(),
                        template_version: Some("2".into()),
                        main_host: Some("b.example.com".into()),
                        hosts: vec![WebsiteHost {
                            host: "b.example.com".into(),
                            role: Some("PRIMARY".into()),
                            is_redirect: false,
                        }],
                        ..Default::default()
                    },
                ],
                ..Default::default()
            }],
            Some(config),
        )
    }

    #[test]
    fn website_b_resolves_to_itself_disabled() {
        let v = resolve_verdict(&snapshot(), "b.example.com").expect("verdict");
        assert_eq!(v["tenantId"], "t-1");
        assert_eq!(v["websiteId"], "w-b");
        assert_eq!(v["websiteStatus"], "DISABLED");
        assert_eq!(v["canonicalHost"], "b.example.com");
        assert_eq!(v["storefrontEnabled"], false);
        assert_eq!(v["templateId"], "essential");
        assert_eq!(v["templateVersion"], "2");
    }

    #[test]
    fn alias_canonicalises_to_its_own_website() {
        let v = resolve_verdict(&snapshot(), "www.a.example.com").expect("verdict");
        assert_eq!(v["websiteId"], "w-a");
        assert_eq!(v["canonicalHost"], "a.example.com");
        assert_eq!(v["isRedirect"], true);
        assert_eq!(v["redirectStatus"], 308);
        assert_eq!(v["storefrontEnabled"], true);
    }

    #[test]
    fn slug_and_secondary_alias_resolve_to_default_website() {
        let snap = snapshot();
        let v = resolve_verdict(&snap, "shop.primary.example").expect("verdict");
        assert_eq!(v["websiteId"], "w-a");
        assert_eq!(v["canonicalHost"], "shop.primary.example");
        assert_eq!(v["isAlias"], false);
        // Secondary-base slug host: alias to primary canonical,
        // still the default website — never website B.
        let v = resolve_verdict(&snap, "shop.secondary.example").expect("verdict");
        assert_eq!(v["websiteId"], "w-a");
        assert_eq!(v["canonicalHost"], "shop.primary.example");
        assert_eq!(v["isAlias"], true);
    }

    #[test]
    fn unknown_and_platform_hosts_have_no_verdict() {
        let snap = snapshot();
        assert!(resolve_verdict(&snap, "unknown.example.com").is_none());
        assert!(resolve_verdict(&snap, "www.primary.example").is_none());
        assert!(resolve_verdict(&snap, "other.primary.example").is_none());
    }

    #[test]
    fn missing_domain_config_fails_closed_but_exact_rows_resolve() {
        // Registry payload without `domains` (poller/config
        // outage): no literal base is invented. Published host
        // rows (custom + subdomain fallback) still resolve;
        // an unpublished slug host does not.
        let mut snap = snapshot();
        snap.domain_config = None;
        let v = resolve_verdict(&snap, "b.example.com").expect("custom row");
        assert_eq!(v["websiteId"], "w-b");
        let v = resolve_verdict(&snap, "shop.primary.example").expect("subdomain row");
        assert_eq!(v["websiteId"], "w-a");
        assert!(resolve_verdict(&snap, "shop.secondary.example").is_none());
        assert!(resolve_verdict(&snap, "ghost.primary.example").is_none());
    }
}
