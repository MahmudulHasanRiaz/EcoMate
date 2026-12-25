//! CUSTOM bridge adapter (Node `custom-bridge.provider.ts`, Bridge
//! v1): manifest probe, SKU lookup, product upsert, stock publish,
//! order pull, webhook registration. Bearer bridgeKey; when a
//! webhookSecret is configured every call also carries the
//! x-ecomate HMAC signature (hex over `deliveryId.timestamp.raw`).
//! Missing baseUrl/bridgeKey fails before any HTTP call — never an
//! unauthed call, never a faked success. Quantities are never
//! written unless the manifest enables stockQuantity (BR-06).

use hmac::{Hmac, KeyInit, Mac};
use serde_json::{Value, json};
use sha2::Sha256;

use super::provider::{ProviderError, redact_secrets, urlenc};
use super::store::{
    FetchOrders, Http, ListProducts, SResult, StoreProvider, StoreSecrets, bad,
    connection_from_probe,
};
use super::store_write::{UpsertProduct, WebhookEnsure};

pub const BRIDGE_MANIFEST_PATH: &str = "/.well-known/ecomate-bridge";
pub const BRIDGE_WEBHOOK_TOPICS: [&str; 3] = ["order.created", "order.updated", "product.updated"];
pub const BRIDGE_EXTENSION_WEBHOOK_TOPICS: [&str; 2] = ["checkout.lead", "review.created"];
const STATUS_TARGETS: [&str; 9] = [
    "cancelled",
    "completed",
    "on-hold",
    "confirmed",
    "processing",
    "shipped",
    "delivered",
    "returned",
    "refunded",
];

/// Node declaredCapabilities (safe defaults).
pub fn declared_capabilities() -> Value {
    json!({
        "products": true, "variations": true, "variantDelete": true,
        "categories": true, "media": true, "mediaReuse": true,
        "delete": true, "seo": true, "costPrice": false,
        "weight": true, "dimensions": true, "slug": true,
        "orders": true, "webhooks": true, "orderStatusUpdate": true,
        "orderStatusUpdateTargets": ["cancelled", "completed"],
        "stockStatusFidelity": "faithful", "stockQuantity": false,
        "contactCheckExposure": true, "categoryModel": "custom",
        "seoModel": "native", "mediaModel": "url-fetch",
        "combos": false, "externalEditsDetectable": "inferred",
    })
}

/// Node bridgeManifestToCapabilities: manifest may only NARROW,
/// except costPrice/stockQuantity which it may enable; combos
/// forced false (BR-22).
pub fn manifest_capabilities(manifest: &Value) -> Value {
    let mut caps = declared_capabilities();
    let mc = manifest
        .get("capabilities")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let narrow = [
        "products",
        "variations",
        "variantDelete",
        "categories",
        "media",
        "mediaReuse",
        "delete",
        "seo",
        "weight",
        "dimensions",
        "slug",
        "orders",
        "webhooks",
        "orderStatusUpdate",
        "contactCheckExposure",
    ];
    for k in narrow {
        if mc.get(k).and_then(Value::as_bool) == Some(false) {
            caps[k] = json!(false);
        }
    }
    if mc.get("costPrice").and_then(Value::as_bool) == Some(true) {
        caps["costPrice"] = json!(true);
    }
    if mc.get("stockQuantity").and_then(Value::as_bool) == Some(true) {
        caps["stockQuantity"] = json!(true);
    }
    if let Some(targets) = mc.get("orderStatusUpdateTargets").and_then(Value::as_array) {
        caps["orderStatusUpdateTargets"] = json!(
            targets
                .iter()
                .filter_map(Value::as_str)
                .filter(|t| STATUS_TARGETS.contains(t))
                .collect::<Vec<_>>()
        );
    }
    if let Some(f) = mc.get("stockStatusFidelity").and_then(Value::as_str)
        && ["faithful", "quantized-capped", "unsupported"].contains(&f)
    {
        caps["stockStatusFidelity"] = json!(f);
    }
    let category = mc
        .get("categoryModel")
        .or_else(|| manifest.get("categoryModel"))
        .and_then(Value::as_str);
    if let Some(c) = category.filter(|c| ["custom", "unsupported"].contains(c)) {
        caps["categoryModel"] = json!(c);
    }
    if let Some(s) = manifest
        .get("seoModel")
        .and_then(Value::as_str)
        .filter(|s| ["native", "unsupported"].contains(s))
    {
        caps["seoModel"] = json!(s);
    }
    if let Some(m) = manifest
        .get("mediaModel")
        .and_then(Value::as_str)
        .filter(|m| ["url-fetch", "binary-upload", "unsupported"].contains(m))
    {
        caps["mediaModel"] = json!(m);
    }
    caps["combos"] = json!(false);
    caps
}

fn cap_on(caps: &Value, key: &str) -> bool {
    caps.get(key).and_then(Value::as_bool) == Some(true)
}

/// Canonical EcoMate fields -> bridge product payload (protocol
/// §3 subset the Rust callers carry). No quantity, no cost.
pub fn bridge_payload(fields: &Value, caps: &Value) -> Value {
    let mut out = json!({});
    let get = |keys: &[&str]| {
        keys.iter()
            .find_map(|k| fields.get(k).filter(|v| !v.is_null()))
            .cloned()
    };
    if let Some(v) = get(&["name", "title"]) {
        out["name"] = v;
    }
    if let Some(v) = get(&["shortDescription"]) {
        out["short_description"] = v;
    }
    if let Some(v) = get(&["description", "fullDescription"]) {
        out["description"] = v;
    }
    if let Some(v) = get(&["sku"]) {
        out["sku"] = v;
    }
    if let Some(v) = get(&["price", "regularPrice", "effectivePrice", "basePrice"]) {
        out["price"] = v;
    }
    if let Some(v) = get(&["salePrice"]) {
        out["sale_price"] = v;
    }
    if cap_on(caps, "slug")
        && let Some(v) = get(&["slug"])
    {
        out["slug"] = v;
    }
    if cap_on(caps, "weight")
        && let Some(v) = get(&["weight"])
    {
        out["weight"] = v;
    }
    // Publication: explicit status wins, else isActive.
    let status = match fields.get("status").and_then(Value::as_str) {
        Some("published") | Some("publish") | Some("active") => Some("published"),
        Some(_) => Some("draft"),
        None => fields
            .get("isActive")
            .and_then(Value::as_bool)
            .map(|a| if a { "published" } else { "draft" }),
    };
    if let Some(s) = status {
        out["status"] = json!(s);
    }
    out
}

fn sign(secret: &str, delivery_id: &str, timestamp: &str, raw: &str) -> String {
    let mut mac = match Hmac::<Sha256>::new_from_slice(secret.as_bytes()) {
        Ok(m) => m,
        Err(_) => return String::new(),
    };
    mac.update(format!("{delivery_id}.{timestamp}.{raw}").as_bytes());
    mac.finalize()
        .into_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

pub struct CustomBridgeStore {
    http: Http,
}
impl Default for CustomBridgeStore {
    fn default() -> Self {
        Self::new()
    }
}
impl CustomBridgeStore {
    pub fn new() -> Self {
        Self { http: Http::new() }
    }

    fn ctx(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
    ) -> Result<(String, String), ProviderError> {
        let base = secrets
            .get("baseUrl")
            .map(str::to_string)
            .or_else(|| {
                settings
                    .get("baseUrl")
                    .and_then(Value::as_str)
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or_default()
            .trim_end_matches('/')
            .to_string();
        let key = secrets.get("bridgeKey").unwrap_or_default().to_string();
        if base.is_empty() || key.is_empty() {
            return Err(bad(
                "[custom] missing connection settings (baseUrl/bridgeKey)",
            ));
        }
        Ok((base, key))
    }

    fn headers(&self, secrets: &StoreSecrets, key: &str, raw: &str) -> Vec<(&'static str, String)> {
        let mut h = vec![
            ("Authorization", format!("Bearer {key}")),
            ("Content-Type", "application/json".to_string()),
        ];
        if let Some(secret) = secrets.get("webhookSecret") {
            let delivery_id = format!(
                "dlv-{}",
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0)
            );
            let timestamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0)
                .to_string();
            h.push((
                "x-ecomate-signature",
                sign(secret, &delivery_id, &timestamp, raw),
            ));
            h.push(("x-ecomate-delivery-id", delivery_id));
            h.push(("x-ecomate-timestamp", timestamp));
        }
        h
    }

    async fn bridge(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
    ) -> SResult {
        let (base, key) = self.ctx(secrets, settings)?;
        let raw = body
            .as_ref()
            .map(|b| serde_json::to_string(b).unwrap_or_default())
            .unwrap_or_default();
        let label = format!("{} {path}", method.as_str());
        let (status, _h, text) = self
            .http
            .call(
                method,
                &format!("{base}{path}"),
                &self.headers(secrets, &key, &raw),
                body,
                None,
            )
            .await?;
        let parsed: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        if !(200..300).contains(&status) {
            return Err(bad(format!(
                "[custom] {label} → http-{status}: {}",
                redact_secrets(&parsed.to_string())
                    .chars()
                    .take(300)
                    .collect::<String>()
            )));
        }
        Ok(parsed)
    }

    /// Fetch + validate manifest (protocol §1). Throws on failure.
    async fn fetch_manifest(&self, secrets: &StoreSecrets, settings: &Value) -> SResult {
        let body = self
            .bridge(
                secrets,
                settings,
                reqwest::Method::GET,
                BRIDGE_MANIFEST_PATH,
                None,
            )
            .await
            .map_err(|e| {
                if e.0.contains("missing connection") || e.0.contains("http-") {
                    e
                } else {
                    bad(format!("[custom] manifest request failed: {}", e.0))
                }
            })?;
        if !body.is_object() {
            return Err(bad(
                "[custom] invalid bridge manifest: expected a JSON object",
            ));
        }
        let store_id_ok = match body.get("storeId") {
            Some(Value::String(s)) => !s.trim().is_empty(),
            Some(Value::Number(_)) => true,
            _ => false,
        };
        if !store_id_ok {
            return Err(bad(
                "[custom] invalid bridge manifest: missing required `storeId`",
            ));
        }
        if let Some(c) = body.get("capabilities")
            && !c.is_object()
        {
            return Err(bad(
                "[custom] invalid bridge manifest: `capabilities` must be an object when present",
            ));
        }
        Ok(body)
    }

    /// Manifest caps; declared defaults on failure (Node
    /// resolveCapabilities).
    async fn resolve_caps(&self, secrets: &StoreSecrets, settings: &Value) -> Value {
        match self.fetch_manifest(secrets, settings).await {
            Ok(m) => manifest_capabilities(&m),
            Err(_) => declared_capabilities(),
        }
    }

    /// Stock publish (Node publishStockQuantity): manifest
    /// fail-closed, unsupported = zero writes, quantity only when
    /// manifest-enabled, else status-only.
    pub async fn publish_stock_quantity(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        external_id: &str,
        qty: i64,
    ) -> SResult {
        let manifest = self.fetch_manifest(secrets, settings).await?;
        let caps = manifest_capabilities(&manifest);
        if caps.get("stockStatusFidelity").and_then(Value::as_str) == Some("unsupported") {
            return Err(bad(
                "[custom] stock writes are unsupported (BR-08: monitor-only, zero writes)",
            ));
        }
        let n = qty.max(0);
        let mut body = json!({"status": if n > 0 { "in_stock" } else { "out_of_stock" }});
        if cap_on(&caps, "stockQuantity") {
            body["quantity"] = json!(n);
        }
        self.bridge(
            secrets,
            settings,
            reqwest::Method::PUT,
            &format!("/bridge/v1/products/{}/stock", urlenc(external_id)),
            Some(body),
        )
        .await?;
        Ok(json!({"ok": true, "externalId": external_id}))
    }
}

#[async_trait::async_trait]
impl StoreProvider for CustomBridgeStore {
    fn slug(&self) -> &'static str {
        "custom"
    }

    async fn test_connection(&self, secrets: &StoreSecrets, settings: &Value) -> SResult {
        let Ok((base, key)) = self.ctx(secrets, settings) else {
            let mut out = connection_from_probe(0, None, None, None);
            out["capabilities"] = declared_capabilities();
            return Ok(out);
        };
        let probed = self
            .http
            .probe(
                &format!("{base}{BRIDGE_MANIFEST_PATH}"),
                &[("Authorization", format!("Bearer {key}"))],
            )
            .await;
        let Some((status, _h, body)) = probed else {
            let mut out = connection_from_probe(0, None, None, None);
            out["capabilities"] = declared_capabilities();
            return Ok(out);
        };
        if status != 200 {
            let mut out = connection_from_probe(status, None, None, None);
            out["capabilities"] = declared_capabilities();
            return Ok(out);
        }
        let store_id = match body.get("storeId") {
            Some(Value::String(s)) if !s.trim().is_empty() => Some(s.clone()),
            Some(Value::Number(n)) => Some(n.to_string()),
            _ => None,
        };
        let Some(store_id) = store_id.filter(|_| body.is_object()) else {
            // Speaks HTTP but not Bridge v1.
            return Ok(json!({
                "reachable": true, "authenticated": true,
                "permissionsOk": false,
                "capabilities": declared_capabilities(),
            }));
        };
        let probe_url = body
            .get("mediaProbeUrl")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                settings
                    .get("mediaProbeUrl")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            });
        let media = match probe_url {
            Some(url) => self.http.media_preflight_url(&url).await,
            None => None,
        };
        let mut out = connection_from_probe(200, Some(store_id), media, None);
        out["capabilities"] = manifest_capabilities(&body);
        Ok(out)
    }

    async fn fetch_product(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        remote_id: &str,
    ) -> SResult {
        let body = self
            .bridge(
                secrets,
                settings,
                reqwest::Method::GET,
                &format!("/bridge/v1/products/{}", urlenc(remote_id)),
                None,
            )
            .await?;
        Ok(body.get("product").cloned().unwrap_or(body))
    }

    async fn fetch_orders(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        query: &FetchOrders,
    ) -> SResult {
        let caps = self.resolve_caps(secrets, settings).await;
        if !cap_on(&caps, "orders") {
            return Err(bad(
                "[custom] CAPABILITY_UNSUPPORTED: bridge manifest disables orders",
            ));
        }
        let mut path = format!(
            "/bridge/v1/orders?since={}&until={}&page={}&page_size={}",
            urlenc(&query.since),
            urlenc(&query.until),
            query.page.max(1),
            query.page_size.clamp(1, 100)
        );
        if !query.status.is_empty() {
            path.push_str(&format!("&status={}", urlenc(&query.status.join(","))));
        }
        let body = self
            .bridge(secrets, settings, reqwest::Method::GET, &path, None)
            .await?;
        Ok(json!({
            "orders": body.get("orders").cloned().unwrap_or_else(|| json!([])),
            "hasMore": body.get("has_more").and_then(Value::as_bool) == Some(true),
        }))
    }

    async fn list_products(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        query: &ListProducts,
    ) -> SResult {
        let mut path = format!(
            "/bridge/v1/products?page={}&limit={}",
            query.page.max(1),
            query.page_size.clamp(1, 100)
        );
        if let Some(s) = query.search.as_deref().filter(|s| !s.trim().is_empty()) {
            path.push_str(&format!("&search={}", urlenc(s.trim())));
        }
        let body = self
            .bridge(secrets, settings, reqwest::Method::GET, &path, None)
            .await?;
        let products = body
            .get("products")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        Ok(json!({
            "products": products,
            "hasMore": body.get("has_more").and_then(Value::as_bool) == Some(true),
            "total": body.get("total").cloned().unwrap_or(Value::Null),
        }))
    }

    async fn find_by_sku(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        sku: &str,
    ) -> Result<Option<String>, ProviderError> {
        let body = self
            .bridge(
                secrets,
                settings,
                reqwest::Method::GET,
                &format!("/bridge/v1/products?sku={}&limit=1", urlenc(sku)),
                None,
            )
            .await?;
        Ok(body
            .get("products")
            .and_then(Value::as_array)
            .and_then(|a| a.first())
            .and_then(|p| match p.get("id") {
                Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
                Some(Value::Number(n)) => Some(n.to_string()),
                _ => None,
            }))
    }

    async fn ensure_webhooks(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        req: &WebhookEnsure,
    ) -> SResult {
        // One manifest fetch: caps + extension topics; failure =
        // declared defaults + base topics (Node).
        let (caps, mut topics) = match self.fetch_manifest(secrets, settings).await {
            Ok(m) => {
                let declared: Vec<String> = m
                    .get("webhookTopics")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .filter_map(Value::as_str)
                            .map(str::to_string)
                            .collect()
                    })
                    .unwrap_or_default();
                let mut t: Vec<String> = BRIDGE_WEBHOOK_TOPICS
                    .iter()
                    .map(|s| s.to_string())
                    .collect();
                for ext in BRIDGE_EXTENSION_WEBHOOK_TOPICS {
                    if declared.iter().any(|d| d == ext) {
                        t.push(ext.to_string());
                    }
                }
                (manifest_capabilities(&m), t)
            }
            Err(_) => (
                declared_capabilities(),
                BRIDGE_WEBHOOK_TOPICS
                    .iter()
                    .map(|s| s.to_string())
                    .collect(),
            ),
        };
        if !cap_on(&caps, "webhooks") {
            return Err(bad(
                "[custom] CAPABILITY_UNSUPPORTED: bridge manifest disables webhooks (reconcile remains the safety net, BR-11)",
            ));
        }
        let address = req.callback_url.trim_end_matches('/').to_string();
        // Store path suffix for matching existing hooks.
        let store_path = address
            .find("/api/webhooks/stores/custom/")
            .map(|i| address[i..].to_string())
            .unwrap_or_else(|| address.clone());
        let existing = self
            .bridge(
                secrets,
                settings,
                reqwest::Method::GET,
                "/bridge/v1/webhooks",
                None,
            )
            .await
            .unwrap_or_else(|_| json!({"webhooks": []}));
        let hooks = existing
            .get("webhooks")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let (mut created, mut skipped, mut mismatched, mut duplicates, mut to_register) =
            (vec![], vec![], vec![], vec![], vec![]);
        for topic in &topics {
            let ours: Vec<&Value> = hooks
                .iter()
                .filter(|h| {
                    h.get("topic").and_then(Value::as_str) == Some(topic.as_str())
                        && h.get("url")
                            .and_then(Value::as_str)
                            .is_some_and(|u| u.ends_with(&store_path))
                })
                .collect();
            let valid = ours
                .iter()
                .filter(|h| h.get("url").and_then(Value::as_str) == Some(address.as_str()))
                .count();
            if valid == 1 && ours.len() == 1 {
                skipped.push(topic.clone());
                continue;
            }
            if ours.len() > 1 {
                duplicates.push(topic.clone());
            }
            if !ours.is_empty() && valid == 0 {
                mismatched.push(topic.clone());
            }
            to_register.push(topic.clone());
        }
        if !to_register.is_empty() {
            self.bridge(
                secrets,
                settings,
                reqwest::Method::POST,
                "/bridge/v1/webhooks",
                Some(json!({"url": address, "topics": to_register})),
            )
            .await?;
            for topic in &to_register {
                if !mismatched.contains(topic) {
                    created.push(topic.clone());
                }
            }
        }
        let mut notes = Vec::new();
        if !mismatched.is_empty() {
            notes.push(format!(
                "stale URL for {} — bridge protocol §6 has no delete/update; re-registered best-effort, fix bridge-side if deliveries still miss",
                mismatched.join(", ")
            ));
        }
        if !duplicates.is_empty() {
            notes.push(format!(
                "duplicate hooks for {} — bridge protocol §6 has no delete; remove extras bridge-side",
                duplicates.join(", ")
            ));
        }
        let mut out = json!({
            "ok": true, "topics": topics, "created": created,
            "recreated": [], "deleted": 0, "skipped": skipped,
        });
        if !notes.is_empty() {
            out["reason"] = json!(notes.join("; "));
        }
        topics.clear();
        Ok(out)
    }

    async fn upsert_product(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        req: &UpsertProduct,
    ) -> SResult {
        let caps = self.resolve_caps(secrets, settings).await;
        if !cap_on(&caps, "products") {
            return Err(bad(
                "[custom] CAPABILITY_UNSUPPORTED: bridge manifest disables products",
            ));
        }
        let payload = bridge_payload(&req.fields, &caps);
        if payload.as_object().is_none_or(|o| o.is_empty()) {
            return Err(bad("[custom] upsertProduct: no mappable fields"));
        }
        let external = req
            .external_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(id) = external {
            let updated = self
                .bridge(
                    secrets,
                    settings,
                    reqwest::Method::PUT,
                    &format!("/bridge/v1/products/{}", urlenc(id)),
                    Some(payload),
                )
                .await?;
            let new_id = updated
                .pointer("/product/id")
                .and_then(|v| match v {
                    Value::String(s) => Some(s.clone()),
                    Value::Number(n) => Some(n.to_string()),
                    _ => None,
                })
                .unwrap_or_else(|| id.to_string());
            return Ok(json!({"externalId": new_id, "provider": "custom"}));
        }
        // Create path needs SKU (Node MISSING_SKU) + adopt-first.
        let sku = req
            .fields
            .get("sku")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                bad("[custom] MISSING_SKU: a product without an SKU cannot be distributed")
            })?;
        if let Ok(Some(existing)) = self.find_by_sku(secrets, settings, sku).await {
            let updated = self
                .bridge(
                    secrets,
                    settings,
                    reqwest::Method::PUT,
                    &format!("/bridge/v1/products/{}", urlenc(&existing)),
                    Some(payload),
                )
                .await?;
            let new_id = updated
                .pointer("/product/id")
                .and_then(|v| match v {
                    Value::String(s) => Some(s.clone()),
                    Value::Number(n) => Some(n.to_string()),
                    _ => None,
                })
                .unwrap_or(existing);
            return Ok(json!({"externalId": new_id, "provider": "custom"}));
        }
        let created = self
            .bridge(
                secrets,
                settings,
                reqwest::Method::POST,
                "/bridge/v1/products",
                Some(payload),
            )
            .await?;
        let id = created
            .pointer("/product/id")
            .and_then(|v| match v {
                Value::String(s) => Some(s.clone()),
                Value::Number(n) => Some(n.to_string()),
                _ => None,
            })
            .ok_or_else(|| bad("[custom] create product response missing product.id"))?;
        Ok(json!({"externalId": id, "provider": "custom"}))
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn manifest_only_narrows() {
        let caps = manifest_capabilities(&json!({
            "storeId": "s1",
            "capabilities": {"products": false, "costPrice": true,
                "stockQuantity": true, "combos": true,
                "orderStatusUpdateTargets": ["shipped", "bogus"],
                "stockStatusFidelity": "unsupported"},
        }));
        assert_eq!(caps["products"], json!(false));
        assert_eq!(caps["costPrice"], json!(true));
        assert_eq!(caps["stockQuantity"], json!(true));
        assert_eq!(caps["combos"], json!(false));
        assert_eq!(caps["orderStatusUpdateTargets"], json!(["shipped"]));
        assert_eq!(caps["stockStatusFidelity"], json!("unsupported"));
        assert_eq!(caps["webhooks"], json!(true));
    }

    #[test]
    fn payload_never_quantity_or_cost() {
        let p = bridge_payload(
            &json!({"name": "P", "sku": "S1", "basePrice": "100",
                    "stock": 5, "costPrice": "40", "isActive": true,
                    "slug": "p"}),
            &declared_capabilities(),
        );
        assert_eq!(p["price"], json!("100"));
        assert_eq!(p["status"], json!("published"));
        assert!(p.get("quantity").is_none() && p.get("stock").is_none());
        assert!(p.get("cost_price").is_none());
    }

    #[test]
    fn signature_shape() {
        // HMAC-SHA256 hex, deterministic for fixed inputs.
        let s = sign("secret", "d1", "1700000000", "{}");
        assert_eq!(s.len(), 64);
        assert_eq!(s, sign("secret", "d1", "1700000000", "{}"));
        assert_ne!(s, sign("secret", "d1", "1700000000", "{\"a\":1}"));
    }
}
