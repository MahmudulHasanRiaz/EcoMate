//! Axum tenant-resolution middleware skeleton (Batch 1 lane C).
//! Mirrors Node TenantMiddleware + TenantGuard + subscription gate
//! decision mapping. Registry poller / quota IO / session guard land
//! in later lanes; snapshot swap here is the shared surface.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, RwLock};

use axum::Json;
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use ecomate_domain::tenancy::{
    GateDecision, HostResolution, TenantDomainConfig, TenantRecord, is_private_ip, normalise_host,
    resolve_tenant_host,
};
use serde_json::json;

/// In-memory registry snapshot; replaced atomically on each poll
/// (Node: TenantRegistryService.replace). Lookup = hashmap, zero IO.
#[derive(Default)]
pub struct RegistrySnapshot {
    pub by_slug: HashMap<String, Arc<TenantRecord>>,
    pub by_host: HashMap<String, Arc<TenantRecord>>,
    pub by_id: HashMap<String, Arc<TenantRecord>>,
    pub domain_config: Option<TenantDomainConfig>,
}

impl RegistrySnapshot {
    pub fn from_records(
        records: Vec<TenantRecord>,
        domain_config: Option<TenantDomainConfig>,
    ) -> Self {
        let mut snap = Self {
            domain_config,
            ..Default::default()
        };
        for mut record in records {
            record.slug = record.slug.trim().to_lowercase();
            record.hosts = record
                .hosts
                .iter()
                .map(|h| normalise_host(h))
                .filter(|h| !h.is_empty())
                .collect();
            record.redirect_hosts = record
                .redirect_hosts
                .iter()
                .map(|h| normalise_host(h))
                .filter(|h| !h.is_empty())
                .collect();
            let record = Arc::new(record);
            for host in &record.hosts {
                snap.by_host.insert(host.clone(), Arc::clone(&record));
            }
            snap.by_id.insert(record.id.clone(), Arc::clone(&record));
            snap.by_slug.insert(record.slug.clone(), record);
        }
        snap
    }
}

#[derive(Clone, Default)]
pub struct TenantRegistry {
    inner: Arc<RwLock<Arc<RegistrySnapshot>>>,
}

impl TenantRegistry {
    pub fn replace(&self, snapshot: RegistrySnapshot) {
        if let Ok(mut guard) = self.inner.write() {
            *guard = Arc::new(snapshot);
        }
    }

    pub fn snapshot(&self) -> Arc<RegistrySnapshot> {
        self.inner
            .read()
            .map(|g| Arc::clone(&g))
            .unwrap_or_else(|_| Arc::new(RegistrySnapshot::default()))
    }
}

/// Request-scoped tenant context (Node TenantContext / ALS equivalent:
/// axum extension, never a global).
#[derive(Debug, Clone)]
pub struct TenantContext {
    pub tenant_id: String,
    pub slug: String,
    pub status: String,
    pub base_domain: Option<String>,
    pub canonical_host: Option<String>,
    pub is_alias: bool,
    pub is_system: bool,
    pub record: Arc<TenantRecord>,
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

/// Timing-safe equality for the internal secret (length leak matches Node).
fn secret_matches(provided: &str, expected: &str) -> bool {
    let (a, b) = (provided.as_bytes(), expected.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Node isInternalRequest: secret header AND private TCP peer.
pub fn is_internal_request(
    headers: &HeaderMap,
    peer: Option<SocketAddr>,
    internal_secret: Option<&str>,
) -> bool {
    let Some(secret) = internal_secret.filter(|s| !s.is_empty()) else {
        return false;
    };
    let Some(provided) = header_str(headers, "x-internal-secret") else {
        return false;
    };
    if !secret_matches(provided, secret) {
        return false;
    }
    peer.map(|addr| is_private_ip(&addr.ip().to_string()))
        .unwrap_or(false)
}

#[derive(Clone)]
pub struct TenantMiddlewareState {
    pub registry: TenantRegistry,
    pub env_domain_config: TenantDomainConfig,
    pub internal_secret: Option<String>,
    /// DEFAULT_TENANT_ID bridge, non-production only (Node parity).
    pub default_tenant: Option<(String, String)>,
}

/// Resolve host -> TenantContext extension. Unknown/platform host passes
/// through with NO context (TenantGuard decides per route), exactly as Node.
pub async fn tenant_middleware(
    State(state): State<TenantMiddlewareState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    mut request: Request,
    next: Next,
) -> Response {
    let internal = is_internal_request(
        request.headers(),
        Some(peer),
        state.internal_secret.as_deref(),
    );
    let host_header = if internal {
        header_str(request.headers(), "x-tenant-host")
            .or_else(|| header_str(request.headers(), "host"))
    } else {
        header_str(request.headers(), "host")
    }
    .map(str::to_string);

    let mut noindex = false;
    if let Some(host) = host_header.as_deref() {
        let snapshot = state.registry.snapshot();
        let config = snapshot
            .domain_config
            .clone()
            .unwrap_or_else(|| state.env_domain_config.clone());
        match resolve_tenant_host(host, &config) {
            HostResolution::Tenant {
                slug,
                base_domain,
                canonical_host,
                is_alias,
            } => {
                if let Some(record) = snapshot.by_slug.get(&slug) {
                    noindex = is_alias;
                    request.extensions_mut().insert(TenantContext {
                        tenant_id: record.id.clone(),
                        slug: record.slug.clone(),
                        status: record.status.clone(),
                        base_domain: Some(base_domain),
                        canonical_host: Some(canonical_host),
                        is_alias,
                        is_system: record.is_system,
                        record: Arc::clone(record),
                    });
                }
            }
            HostResolution::Custom { .. } => {
                if let Some(record) = snapshot.by_host.get(&normalise_host(host)) {
                    let normalised = normalise_host(host);
                    let is_redirect = record.redirect_hosts.contains(&normalised);
                    noindex = is_redirect;
                    request.extensions_mut().insert(TenantContext {
                        tenant_id: record.id.clone(),
                        slug: record.slug.clone(),
                        status: record.status.clone(),
                        base_domain: None,
                        canonical_host: Some(if is_redirect {
                            record.main_host.clone().unwrap_or(normalised)
                        } else {
                            normalised
                        }),
                        is_alias: is_redirect,
                        is_system: record.is_system,
                        record: Arc::clone(record),
                    });
                }
            }
            HostResolution::Platform { .. } | HostResolution::Unknown { .. } => {}
        }
    }

    if request.extensions().get::<TenantContext>().is_none()
        && let Some((id, slug)) = &state.default_tenant
    {
        let record = Arc::new(TenantRecord {
            id: id.clone(),
            slug: slug.clone(),
            status: "active".to_string(),
            ..Default::default()
        });
        request.extensions_mut().insert(TenantContext {
            tenant_id: id.clone(),
            slug: slug.clone(),
            status: "active".to_string(),
            base_domain: None,
            canonical_host: None,
            is_alias: false,
            is_system: false,
            record,
        });
    }

    // Handlers split: most extract Extension<TenantContext>, orders/
    // inbox/realtime extract Extension<Arc<TenantContext>>. Insert
    // both or those modules never see a tenant (wave-15 PG proof).
    if let Some(c) = request.extensions().get::<TenantContext>().cloned() {
        request.extensions_mut().insert(Arc::new(c));
    }

    let mut response = next.run(request).await;
    if noindex {
        response
            .headers_mut()
            .insert("x-robots-tag", HeaderValue::from_static("noindex"));
    }
    response
}

/// Node forbidden() contract: 403 {statusCode, code, message}.
pub fn forbidden_response(code: &str, message: &str) -> Response {
    (
        StatusCode::FORBIDDEN,
        Json(json!({"statusCode": 403, "code": code, "message": message})),
    )
        .into_response()
}

/// TenantGuard equivalent for routes without @SkipTenant.
pub fn require_tenant_context(request: &Request) -> Result<&TenantContext, Response> {
    request
        .extensions()
        .get::<TenantContext>()
        .ok_or_else(|| forbidden_response("TENANT_CONTEXT_REQUIRED", "Tenant context is required"))
}

/// Map a pure gate decision to the HTTP contract (None = allow).
pub fn gate_response(decision: GateDecision) -> Option<Response> {
    match decision {
        GateDecision::Allow => None,
        GateDecision::Deny { code, message } => Some(forbidden_response(code, &message)),
    }
}

#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use axum::Router;
    use axum::body::Body;
    use axum::http::Request as HttpRequest;
    use axum::routing::get;
    use tower::ServiceExt;

    fn state() -> TenantMiddlewareState {
        let registry = TenantRegistry::default();
        registry.replace(RegistrySnapshot::from_records(
            vec![TenantRecord {
                id: "t-zammam".into(),
                slug: "zammam".into(),
                status: "ACTIVE".into(),
                hosts: vec!["zammam.example.com".into(), "www.zammam.example.com".into()],
                main_host: Some("zammam.example.com".into()),
                redirect_hosts: vec!["www.zammam.example.com".into()],
                ..Default::default()
            }],
            None,
        ));
        let mut config = TenantDomainConfig::from_primary("faah.net");
        config.base_domains = vec!["faah.net".into(), "staging.faah.net".into()];
        TenantMiddlewareState {
            registry,
            env_domain_config: config,
            internal_secret: Some("test-secret".into()),
            default_tenant: None,
        }
    }

    async fn probe(headers: &[(&str, &str)], peer: &str) -> (StatusCode, HeaderMap, String) {
        let app = Router::new()
            .route(
                "/api/products",
                get(|req: Request| async move {
                    match req.extensions().get::<TenantContext>() {
                        Some(ctx) => format!("tenant:{}", ctx.tenant_id),
                        None => "none".to_string(),
                    }
                }),
            )
            .layer(axum::middleware::from_fn_with_state(
                state(),
                tenant_middleware,
            ));
        let mut builder = HttpRequest::builder().uri("/api/products");
        for (k, v) in headers {
            builder = builder.header(*k, *v);
        }
        let mut req = builder.body(Body::empty()).expect("request");
        req.extensions_mut()
            .insert(ConnectInfo(peer.parse::<SocketAddr>().expect("peer")));
        let res = app.oneshot(req).await.expect("response");
        let status = res.status();
        let headers = res.headers().clone();
        let body = axum::body::to_bytes(res.into_body(), 4096)
            .await
            .expect("body");
        (status, headers, String::from_utf8_lossy(&body).to_string())
    }

    #[tokio::test]
    async fn slug_host_resolves() {
        let (_, headers, body) = probe(&[("host", "zammam.faah.net")], "203.0.113.9:1234").await;
        assert_eq!(body, "tenant:t-zammam");
        assert!(headers.get("x-robots-tag").is_none());
    }

    #[tokio::test]
    async fn alias_host_noindex() {
        let (_, headers, body) =
            probe(&[("host", "zammam.staging.faah.net")], "203.0.113.9:1234").await;
        assert_eq!(body, "tenant:t-zammam");
        assert_eq!(headers.get("x-robots-tag").expect("noindex"), "noindex");
    }

    #[tokio::test]
    async fn custom_redirect_host_noindex() {
        let (_, headers, body) =
            probe(&[("host", "www.zammam.example.com")], "203.0.113.9:1234").await;
        assert_eq!(body, "tenant:t-zammam");
        assert_eq!(headers.get("x-robots-tag").expect("noindex"), "noindex");
    }

    #[tokio::test]
    async fn unknown_host_no_context() {
        let (_, _, body) = probe(&[("host", "nope.faah.net")], "203.0.113.9:1234").await;
        assert_eq!(body, "none");
    }

    #[tokio::test]
    async fn x_tenant_host_only_internal() {
        // Public peer cannot pick a tenant with the override header.
        let (_, _, body) = probe(
            &[
                ("host", "api.faah.net"),
                ("x-tenant-host", "zammam.faah.net"),
                ("x-internal-secret", "test-secret"),
            ],
            "203.0.113.9:1234",
        )
        .await;
        assert_eq!(body, "none");
        // Private peer + secret can (SSR server-to-server).
        let (_, _, body) = probe(
            &[
                ("host", "api.faah.net"),
                ("x-tenant-host", "zammam.faah.net"),
                ("x-internal-secret", "test-secret"),
            ],
            "172.20.0.5:1234",
        )
        .await;
        assert_eq!(body, "tenant:t-zammam");
    }

    #[tokio::test]
    async fn x_tenant_host_wrong_or_missing_secret_never_overrides() {
        // Private peer alone is not enough: wrong secret and missing
        // secret both fall back to the real Host (no tenant here).
        for headers in [
            vec![
                ("host", "api.faah.net"),
                ("x-tenant-host", "zammam.faah.net"),
                ("x-internal-secret", "wrong-secret"),
            ],
            vec![
                ("host", "api.faah.net"),
                ("x-tenant-host", "zammam.faah.net"),
            ],
        ] {
            let (_, _, body) = probe(&headers, "172.20.0.5:1234").await;
            assert_eq!(body, "none");
        }
        // Override cannot move a request off its real tenant host
        // without the secret either.
        let (_, _, body) = probe(
            &[
                ("host", "zammam.faah.net"),
                ("x-tenant-host", "nope.faah.net"),
            ],
            "203.0.113.9:1234",
        )
        .await;
        assert_eq!(body, "tenant:t-zammam");
    }
}
