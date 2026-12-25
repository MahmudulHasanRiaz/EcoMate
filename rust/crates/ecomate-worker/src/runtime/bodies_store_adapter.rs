//! Wave28 store provider adapter: integrations Shopify/Woo/Custom
//! StoreProvider -> worker StoreProvider seam. Push via
//! upsert_product (externalId from mapping injected by engine,
//! find_by_sku first-contact fallback), Woo stock via
//! stock-only upsert, Shopify stock named Err (inventory leg
//! not ported — never fake), delete named Err.

use ecomate_integrations::outbound::store::{
    ShopifyStore, StoreProvider as RemoteStore, StoreSecrets, WooStore,
};
use ecomate_integrations::outbound::store_custom::CustomBridgeStore;
use ecomate_integrations::outbound::store_write::UpsertProduct;
use serde_json::{Value, json};

use super::processors::BoxFuture;
use super::store_sync_engine::{PushOutcome, StoreProvider};

pub struct IntegrationsStoreProvider {
    woo: WooStore,
    shopify: ShopifyStore,
    custom: CustomBridgeStore,
}

impl Default for IntegrationsStoreProvider {
    fn default() -> Self {
        Self::new()
    }
}

impl IntegrationsStoreProvider {
    pub fn new() -> Self {
        Self {
            woo: WooStore::new(),
            shopify: ShopifyStore::new(),
            custom: CustomBridgeStore::new(),
        }
    }

    fn secrets(store: &Value, credentials: &Value) -> StoreSecrets {
        let mut secrets = StoreSecrets::from_value(credentials);
        if secrets.get("shop").is_none()
            && let Some(domain) = store["domainNormalised"].as_str().filter(|s| !s.is_empty())
        {
            secrets.set("shop", domain.to_string());
        }
        secrets
    }

    fn settings(store: &Value) -> Value {
        store.get("settings").cloned().unwrap_or_else(|| json!({}))
    }

    fn fields(product: &Value) -> Value {
        let mut fields = json!({});
        for k in [
            "name",
            "description",
            "sku",
            "slug",
            "basePrice",
            "salePrice",
            "effectivePrice",
            "stock",
            "status",
            "isActive",
        ] {
            if let Some(v) = product.get(k).filter(|v| !v.is_null()) {
                fields[k] = v.clone();
            }
        }
        if let Some(v) = product.get("shortDesc").filter(|v| !v.is_null()) {
            fields["shortDescription"] = v.clone();
        }
        fields
    }

    async fn external_id(
        &self,
        kind: &str,
        secrets: &StoreSecrets,
        settings: &Value,
        product: &Value,
    ) -> Result<Option<String>, String> {
        if let Some(id) = product["externalId"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Ok(Some(id.to_string()));
        }
        let Some(sku) = product["sku"].as_str().filter(|s| !s.is_empty()) else {
            return Ok(None);
        };
        let found = match kind {
            "WOOCOMMERCE" => self.woo.find_by_sku(secrets, settings, sku).await,
            "SHOPIFY" => self.shopify.find_by_sku(secrets, settings, sku).await,
            "CUSTOM" => self.custom.find_by_sku(secrets, settings, sku).await,
            _ => return Ok(None),
        };
        found.map_err(|e| e.0)
    }
}

impl StoreProvider for IntegrationsStoreProvider {
    fn push_product<'a>(
        &'a self,
        store: &'a Value,
        credentials: &'a Value,
        product: &'a Value,
    ) -> BoxFuture<'a, Result<PushOutcome, String>> {
        Box::pin(async move {
            let kind = store["kind"].as_str().unwrap_or_default();
            let secrets = Self::secrets(store, credentials);
            let settings = Self::settings(store);
            let external_id = self.external_id(kind, &secrets, &settings, product).await?;
            let req = UpsertProduct {
                external_id,
                fields: Self::fields(product),
            };
            let out = match kind {
                "WOOCOMMERCE" => self.woo.upsert_product(&secrets, &settings, &req).await,
                "SHOPIFY" => self.shopify.upsert_product(&secrets, &settings, &req).await,
                "CUSTOM" => self.custom.upsert_product(&secrets, &settings, &req).await,
                "NATIVE" => {
                    return Ok(PushOutcome::Skipped {
                        reason: format!("store kind {kind} has no remote push"),
                    });
                }
                other => return Err(format!("unknown store kind {other}")),
            }
            .map_err(|e| e.0)?;
            Ok(PushOutcome::Pushed {
                external_id: out["externalId"]
                    .as_str()
                    .map(str::to_string)
                    .or_else(|| out["externalId"].as_i64().map(|n| n.to_string())),
            })
        })
    }

    fn set_stock<'a>(
        &'a self,
        store: &'a Value,
        credentials: &'a Value,
        product: &'a Value,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let kind = store["kind"].as_str().unwrap_or_default();
            match kind {
                "WOOCOMMERCE" => {
                    let secrets = Self::secrets(store, credentials);
                    let settings = Self::settings(store);
                    let external_id = self
                        .external_id(kind, &secrets, &settings, product)
                        .await?
                        .ok_or_else(|| {
                            "woo stock: product not mapped remotely (no externalId/SKU match)"
                                .to_string()
                        })?;
                    let stock = product.get("stock").cloned().unwrap_or(json!(0));
                    self.woo
                        .upsert_product(
                            &secrets,
                            &settings,
                            &UpsertProduct {
                                external_id: Some(external_id),
                                fields: json!({"stock": stock}),
                            },
                        )
                        .await
                        .map(|_| ())
                        .map_err(|e| e.0)
                }
                "SHOPIFY" => Err(
                    "shopify_stock_not_ported: inventory_levels leg not in integrations trait"
                        .into(),
                ),
                "CUSTOM" => {
                    let secrets = Self::secrets(store, credentials);
                    let settings = Self::settings(store);
                    let external_id = self
                        .external_id(kind, &secrets, &settings, product)
                        .await?
                        .ok_or_else(|| {
                            "custom stock: product not mapped remotely (no externalId/SKU match)"
                                .to_string()
                        })?;
                    let qty = product.get("stock").and_then(Value::as_i64).unwrap_or(0);
                    self.custom
                        .publish_stock_quantity(&secrets, &settings, &external_id, qty)
                        .await
                        .map(|_| ())
                        .map_err(|e| e.0)
                }
                "NATIVE" => Ok(()),
                other => Err(format!("unknown store kind {other}")),
            }
        })
    }

    fn delete_product<'a>(
        &'a self,
        _store: &'a Value,
        _credentials: &'a Value,
        _product_id: &'a str,
    ) -> BoxFuture<'a, Result<Value, String>> {
        Box::pin(async {
            Err("store_product_delete_not_ported: no provider delete leg in evidence".into())
        })
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn fields_pick_canonical() {
        let f = IntegrationsStoreProvider::fields(&json!({
            "name": "Panjabi", "shortDesc": "short", "basePrice": "100.00",
            "stock": 5, "secretColumn": "x"
        }));
        assert_eq!(f["shortDescription"], json!("short"));
        assert!(f.get("secretColumn").is_none());
    }
}
