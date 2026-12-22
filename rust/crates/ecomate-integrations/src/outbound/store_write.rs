//! Provider write legs (wave 25): Node ensureWebhooks +
//! upsertProduct for Shopify/WooCommerce. Real HTTP via the
//! adapters' authenticated call helpers (15s, secrets in headers
//! only). Webhook secret (Woo) travels only in the create/update
//! JSON body to the store itself — never logged, never returned,
//! Debug redacted. Topics = exactly what store webhook intake
//! routes (order + product-update); registering unrouted topics
//! would ack-drop deliveries. Idempotent: list first, create only
//! missing topic+callback pairs, reactivate our inactive hooks,
//! never touch hooks pointing at other callbacks.

use serde_json::{Map, Value, json};

use super::provider::urlenc;
use super::store::{SResult, ShopifyStore, StoreProvider, StoreSecrets, WooStore, bad};

/// Node ensureWebhooks input: our intake callback for this store.
pub struct WebhookEnsure {
    /// Absolute https intake URL (.../api/webhooks/stores/{slug}/{id}).
    pub callback_url: String,
    /// Woo signing secret (Shopify signs with app clientSecret).
    pub secret: Option<String>,
}
impl std::fmt::Debug for WebhookEnsure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WebhookEnsure")
            .field("callback_url", &self.callback_url)
            .field("secret", &self.secret.as_ref().map(|_| "<redacted>"))
            .finish()
    }
}

/// Node upsertProduct input: canonical EcoMate field map (only the
/// fields being pushed) + mapped remote id when one exists.
#[derive(Debug, Default)]
pub struct UpsertProduct {
    /// StoreProductMapping.externalId; None/empty = create.
    pub external_id: Option<String>,
    /// Canonical fields: name/title, description, shortDescription,
    /// sku, price/regularPrice/effectivePrice/basePrice, salePrice,
    /// stock/stockQuantity, status, isActive, slug. Unknown keys
    /// are ignored by builders; an all-unknown map errors loud.
    pub fields: Value,
}

/// Woo topics routed by intake (order.*, product.updated).
pub const WOO_TOPICS: [&str; 3] = ["order.created", "order.updated", "product.updated"];
/// Shopify topics routed by intake (orders/*, products/update).
pub const SHOPIFY_TOPICS: [&str; 3] = ["orders/create", "orders/updated", "products/update"];

fn ensure_result(registered: Vec<&str>, existing: Vec<&str>, updated: Vec<&str>) -> Value {
    json!({"registered": registered, "existing": existing, "updated": updated})
}
fn id_string(v: Option<&Value>) -> Option<String> {
    match v {
        Some(Value::String(s)) if !s.trim().is_empty() => Some(s.trim().to_string()),
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    }
}

// ── ensureWebhooks ────────────────────────────────────────────────

/// Woo: GET /webhooks, POST missing, PUT inactive ours (refresh
/// secret+status; Woo list does not prove the stored secret, so an
/// active hook is left as-is and named existing).
pub(crate) async fn woo_ensure_webhooks(
    store: &WooStore,
    secrets: &StoreSecrets,
    settings: &Value,
    req: &WebhookEnsure,
) -> SResult {
    let secret = req
        .secret
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| bad("[woocommerce] ensureWebhooks: webhook secret missing"))?;
    let (listed, _h) = store
        .woo_body(
            secrets,
            settings,
            reqwest::Method::GET,
            "/webhooks?per_page=100",
            None,
        )
        .await?;
    let hooks = listed.as_array().cloned().unwrap_or_default();
    let (mut registered, mut existing, mut updated) = (vec![], vec![], vec![]);
    for topic in WOO_TOPICS {
        let ours = hooks.iter().find(|h| {
            h.get("topic").and_then(Value::as_str) == Some(topic)
                && h.get("delivery_url").and_then(Value::as_str) == Some(req.callback_url.as_str())
        });
        match ours {
            Some(h) if h.get("status").and_then(Value::as_str) == Some("active") => {
                existing.push(topic)
            }
            Some(h) => {
                let id = id_string(h.get("id"))
                    .ok_or_else(|| bad("[woocommerce] ensureWebhooks: hook without id"))?;
                store
                    .woo_body(
                        secrets,
                        settings,
                        reqwest::Method::PUT,
                        &format!("/webhooks/{}", urlenc(&id)),
                        Some(json!({"status": "active", "secret": secret,
                                    "delivery_url": req.callback_url})),
                    )
                    .await?;
                updated.push(topic);
            }
            None => {
                store
                    .woo_body(
                        secrets,
                        settings,
                        reqwest::Method::POST,
                        "/webhooks",
                        Some(json!({"name": format!("EcoMate {topic}"), "topic": topic,
                                    "delivery_url": req.callback_url,
                                    "secret": secret, "status": "active"})),
                    )
                    .await?;
                registered.push(topic);
            }
        }
    }
    Ok(ensure_result(registered, existing, updated))
}

/// Shopify: GET /webhooks.json, POST missing topic+address pairs.
/// A 422 race (created between list and post) reads as existing.
pub(crate) async fn shopify_ensure_webhooks(
    store: &ShopifyStore,
    secrets: &StoreSecrets,
    settings: &Value,
    req: &WebhookEnsure,
) -> SResult {
    let (listed, _h) = store
        .rest_body(
            secrets,
            settings,
            reqwest::Method::GET,
            "/webhooks.json?limit=250",
            None,
        )
        .await?;
    let hooks = listed
        .get("webhooks")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let (mut registered, mut existing) = (vec![], vec![]);
    for topic in SHOPIFY_TOPICS {
        let ours = hooks.iter().any(|h| {
            h.get("topic").and_then(Value::as_str) == Some(topic)
                && h.get("address").and_then(Value::as_str) == Some(req.callback_url.as_str())
        });
        if ours {
            existing.push(topic);
            continue;
        }
        match store
            .rest_body(
                secrets,
                settings,
                reqwest::Method::POST,
                "/webhooks.json",
                Some(json!({"webhook": {"topic": topic,
                    "address": req.callback_url, "format": "json"}})),
            )
            .await
        {
            Ok(_) => registered.push(topic),
            Err(e) if e.0.contains("http-422") => existing.push(topic),
            Err(e) => return Err(e),
        }
    }
    Ok(ensure_result(registered, existing, vec![]))
}

// ── upsertProduct payload builders (pure, golden-tested) ─────────

fn text(fields: &Value, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|k| fields.get(k).and_then(Value::as_str))
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
}
/// Exact money rendering: string/number as-is, never float math.
fn money(fields: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|k| match fields.get(k) {
        Some(Value::String(s)) if !s.trim().is_empty() => Some(s.trim().to_string()),
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    })
}
fn stock(fields: &Value) -> Option<i64> {
    ["stockQuantity", "stock"]
        .iter()
        .find_map(|k| match fields.get(k) {
            Some(Value::Number(n)) => n.as_i64().or_else(|| n.as_f64().map(|v| v as i64)),
            Some(Value::String(s)) => s.trim().parse::<i64>().ok(),
            _ => None,
        })
}
fn active(fields: &Value) -> Option<bool> {
    if let Some(b) = fields.get("isActive").and_then(Value::as_bool) {
        return Some(b);
    }
    match text(fields, &["status"])?.to_lowercase().as_str() {
        "active" | "publish" | "published" => Some(true),
        "draft" | "inactive" | "archived" => Some(false),
        _ => None,
    }
}

/// Woo product body from canonical fields; empty = nothing mappable.
pub fn woo_product_body(fields: &Value) -> Value {
    let mut o = Map::new();
    if let Some(v) = text(fields, &["name", "title"]) {
        o.insert("name".into(), json!(v));
    }
    if let Some(v) = text(fields, &["description"]) {
        o.insert("description".into(), json!(v));
    }
    if let Some(v) = text(fields, &["shortDescription"]) {
        o.insert("short_description".into(), json!(v));
    }
    if let Some(v) = text(fields, &["sku"]) {
        o.insert("sku".into(), json!(v));
    }
    if let Some(v) = text(fields, &["slug"]) {
        o.insert("slug".into(), json!(v));
    }
    if let Some(v) = money(
        fields,
        &["regularPrice", "price", "effectivePrice", "basePrice"],
    ) {
        o.insert("regular_price".into(), json!(v));
    }
    if let Some(v) = money(fields, &["salePrice"]) {
        o.insert("sale_price".into(), json!(v));
    }
    if let Some(v) = stock(fields) {
        o.insert("manage_stock".into(), json!(true));
        o.insert("stock_quantity".into(), json!(v.max(0)));
    }
    if let Some(on) = active(fields) {
        o.insert("status".into(), json!(if on { "publish" } else { "draft" }));
    }
    Value::Object(o)
}

/// Shopify product body; variant_id required to touch sku/price on
/// update (a variants array without ids replaces all variants).
pub fn shopify_product_body(fields: &Value, variant_id: Option<&str>) -> Value {
    let mut o = Map::new();
    if let Some(v) = text(fields, &["title", "name"]) {
        o.insert("title".into(), json!(v));
    }
    if let Some(v) = text(fields, &["description"]) {
        o.insert("body_html".into(), json!(v));
    }
    if let Some(on) = active(fields) {
        o.insert("status".into(), json!(if on { "active" } else { "draft" }));
    }
    let sku = text(fields, &["sku"]);
    let price = money(
        fields,
        &["price", "regularPrice", "effectivePrice", "basePrice"],
    );
    if sku.is_some() || price.is_some() {
        let mut variant = Map::new();
        if let Some(id) = variant_id {
            // Numeric id when it parses (Shopify REST shape).
            match id.parse::<i64>() {
                Ok(n) => variant.insert("id".into(), json!(n)),
                Err(_) => variant.insert("id".into(), json!(id)),
            };
        }
        if let Some(v) = sku {
            variant.insert("sku".into(), json!(v));
        }
        if let Some(v) = price {
            variant.insert("price".into(), json!(v));
        }
        o.insert("variants".into(), json!([Value::Object(variant)]));
    }
    Value::Object(o)
}
fn wants_variant(fields: &Value) -> bool {
    text(fields, &["sku"]).is_some()
        || money(
            fields,
            &["price", "regularPrice", "effectivePrice", "basePrice"],
        )
        .is_some()
}
fn is_empty_body(body: &Value) -> bool {
    body.as_object().is_none_or(Map::is_empty)
}

// ── upsertProduct calls ───────────────────────────────────────────

/// Woo: PUT /products/{id} when mapped, else POST /products.
pub(crate) async fn woo_upsert_product(
    store: &WooStore,
    secrets: &StoreSecrets,
    settings: &Value,
    req: &UpsertProduct,
) -> SResult {
    let body = woo_product_body(&req.fields);
    if is_empty_body(&body) {
        return Err(bad("[woocommerce] upsertProduct: no mappable fields"));
    }
    let external = req
        .external_id
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty());
    let (method, path) = match external {
        Some(id) => (reqwest::Method::PUT, format!("/products/{}", urlenc(id))),
        None => (reqwest::Method::POST, "/products".to_string()),
    };
    let (data, _h) = store
        .woo_body(secrets, settings, method, &path, Some(body))
        .await?;
    let external_id = id_string(data.get("id"))
        .or_else(|| external.map(str::to_string))
        .ok_or_else(|| bad("[woocommerce] upsertProduct: response without id"))?;
    Ok(json!({"externalId": external_id, "provider": "woocommerce"}))
}

/// Shopify: PUT /products/{id}.json when mapped (variant id fetched
/// first when sku/price pushed), else POST /products.json.
pub(crate) async fn shopify_upsert_product(
    store: &ShopifyStore,
    secrets: &StoreSecrets,
    settings: &Value,
    req: &UpsertProduct,
) -> SResult {
    let external = req
        .external_id
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty());
    let variant_id = match (external, wants_variant(&req.fields)) {
        (Some(id), true) => {
            let current = store.fetch_product(secrets, settings, id).await?;
            let vid = current
                .get("variants")
                .and_then(Value::as_array)
                .and_then(|a| a.first())
                .and_then(|v| id_string(v.get("id")));
            match vid {
                Some(v) => Some(v),
                None => {
                    return Err(bad(
                        "[shopify] upsertProduct: remote product has no variant for sku/price",
                    ));
                }
            }
        }
        _ => None,
    };
    let mut product = shopify_product_body(&req.fields, variant_id.as_deref());
    if is_empty_body(&product) {
        return Err(bad("[shopify] upsertProduct: no mappable fields"));
    }
    let (method, path) = match external {
        Some(id) => {
            if let Some(o) = product.as_object_mut() {
                match id.parse::<i64>() {
                    Ok(n) => o.insert("id".into(), json!(n)),
                    Err(_) => o.insert("id".into(), json!(id)),
                };
            }
            (
                reqwest::Method::PUT,
                format!("/products/{}.json", urlenc(id)),
            )
        }
        None => (reqwest::Method::POST, "/products.json".to_string()),
    };
    let (data, _h) = store
        .rest_body(
            secrets,
            settings,
            method,
            &path,
            Some(json!({"product": product})),
        )
        .await?;
    let node = data.get("product").cloned().unwrap_or(data);
    let external_id = id_string(node.get("id"))
        .or_else(|| external.map(str::to_string))
        .ok_or_else(|| bad("[shopify] upsertProduct: response without id"))?;
    Ok(json!({"externalId": external_id, "provider": "shopify"}))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn woo_body_maps_canonical_fields_exact_money() {
        let body = woo_product_body(&json!({
            "name": "Panjabi", "sku": "PJ-1", "regularPrice": "1250.50",
            "salePrice": 999, "stock": 7, "isActive": true, "bogus": 1}));
        assert_eq!(body["name"], "Panjabi");
        assert_eq!(body["regular_price"], "1250.50");
        assert_eq!(body["sale_price"], "999");
        assert_eq!(body["stock_quantity"], 7);
        assert_eq!(body["manage_stock"], true);
        assert_eq!(body["status"], "publish");
        assert!(body.get("bogus").is_none());
        assert!(is_empty_body(&woo_product_body(&json!({"bogus": 1}))));
    }

    #[test]
    fn shopify_body_variant_id_and_status() {
        let body = shopify_product_body(
            &json!({"name": "Panjabi", "price": "1250.50", "sku": "PJ-1", "status": "draft"}),
            Some("42"),
        );
        assert_eq!(body["title"], "Panjabi");
        assert_eq!(body["status"], "draft");
        assert_eq!(body["variants"][0]["id"], 42);
        assert_eq!(body["variants"][0]["price"], "1250.50");
        assert!(wants_variant(&json!({"sku": "x"})));
        assert!(!wants_variant(&json!({"name": "x"})));
    }

    #[test]
    fn ensure_debug_redacts_secret() {
        let req = WebhookEnsure {
            callback_url: "https://api.example/hook".into(),
            secret: Some("sekret".into()),
        };
        assert!(!format!("{req:?}").contains("sekret"));
        assert_eq!(WOO_TOPICS.len(), SHOPIFY_TOPICS.len());
    }
}
