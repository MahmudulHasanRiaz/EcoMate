//! Seam adapters (wave 16): real bodies behind the trait seams
//! declared per module. Cipher = Node AES-256-GCM format via
//! ecomate-integrations; media storage resolves the tenant's
//! Node storage config (`SystemSetting` storage_* keys) per call,
//! exactly as Node `StorageService.getConfig()` does.
//!
//! Honest gaps: `s3_storage` entitlement gate (Node falls back to
//! local for unentitled tenants) is not checked here — the seam
//! has no feature context; delete/rename therefore still reach
//! the tenant's own bucket where the object actually lives.
//! Derivatives queue remains a seam in media handlers.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use ecomate_db::{DbPool, TxOptions, with_tenant};
use ecomate_integrations::seams::storage::local_root_from_env;
use ecomate_integrations::seams::{AppCipher, ObjectStorage, S3Config};
use serde_json::Value;
use uuid::Uuid;

use crate::media::BoxFut;
use crate::media::MediaStorage;
use crate::settings::SecretCipher;
use crate::stores::CredentialCipher;

/// One cipher instance serves stores/courier/marketing
/// (`CredentialCipher`, JSON) and settings (`SecretCipher`, text).
#[derive(Clone)]
pub struct AppCipherAdapter(pub AppCipher);

impl CredentialCipher for AppCipherAdapter {
    fn encrypt(&self, credentials: &Value) -> Result<String, String> {
        self.0.encrypt(&credentials.to_string())
    }
    fn decrypt(&self, blob: &str) -> Result<Value, String> {
        let plain = self.0.decrypt(blob)?;
        serde_json::from_str(&plain).map_err(|_| "decryption failed".to_string())
    }
    fn decrypt_text(&self, blob: &str) -> Result<String, String> {
        self.0.decrypt(blob)
    }
    fn encrypt_text(&self, plain: &str) -> Result<String, String> {
        self.0.encrypt(plain)
    }
}

impl SecretCipher for AppCipherAdapter {
    fn encrypt(&self, plain: &str) -> Result<String, String> {
        self.0.encrypt(plain)
    }
    fn decrypt(&self, blob: &str) -> Result<String, String> {
        self.0.decrypt(blob)
    }
    fn is_configured(&self) -> bool {
        true
    }
}

/// Build cipher seam from env; `None` (honest 501s stay) when the
/// key is absent/invalid. Reason logged by caller, no key material.
pub fn cipher_from_env() -> Result<Arc<AppCipherAdapter>, String> {
    AppCipher::from_env().map(|c| Arc::new(AppCipherAdapter(c)))
}

pub struct SeamDbError(pub String);
impl From<ecomate_db::DbError> for SeamDbError {
    fn from(e: ecomate_db::DbError) -> Self {
        Self(e.to_string())
    }
}

const STORAGE_KEYS: [&str; 5] = [
    "storage_provider",
    "storage_r2_endpoint",
    "storage_r2_access_key",
    "storage_r2_secret_key",
    "storage_r2_bucket",
];

/// Tenant media storage: config resolved per call from
/// `SystemSetting` (Node getConfig), local root = uploads/
/// (MEDIA_LOCAL_PATH override).
#[derive(Clone)]
pub struct TenantMediaStorage {
    db: Arc<DbPool>,
    local_root: PathBuf,
}

impl TenantMediaStorage {
    pub fn new(db: Arc<DbPool>) -> Self {
        Self {
            db,
            local_root: local_root_from_env(),
        }
    }

    async fn resolve(&self, tenant: Uuid) -> Result<ObjectStorage, String> {
        let rows: Vec<(String, String)> = with_tenant(
            &self.db,
            tenant,
            TxOptions {
                access_mode: ecomate_db::AccessMode::ReadOnly,
                ..TxOptions::default()
            },
            |conn| {
                Box::pin(async move {
                    sqlx::query_as::<_, (String, String)>(
                        "SELECT key, value FROM \"SystemSetting\" \
                         WHERE tenant_id = $1::uuid AND key = ANY($2)",
                    )
                    .bind(tenant)
                    .bind(
                        STORAGE_KEYS
                            .iter()
                            .map(|k| k.to_string())
                            .collect::<Vec<_>>(),
                    )
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(|e| SeamDbError(e.to_string()))
                })
            },
        )
        .await
        .map_err(|e: SeamDbError| e.0)?;
        let map: HashMap<String, String> = rows.into_iter().collect();
        let provider = map.get("storage_provider").map(String::as_str);
        // Unknown values fail closed to local (Node rule).
        if provider == Some("r2") || provider == Some("s3") {
            let get = |k: &str| map.get(k).cloned().unwrap_or_default();
            return ObjectStorage::s3(S3Config {
                endpoint: get("storage_r2_endpoint"),
                bucket: get("storage_r2_bucket"),
                access_key: get("storage_r2_access_key"),
                secret_key: get("storage_r2_secret_key"),
            });
        }
        Ok(ObjectStorage::local(self.local_root.clone()))
    }
}

impl MediaStorage for TenantMediaStorage {
    fn delete<'a>(&'a self, tenant: Uuid, key: &'a str) -> BoxFut<'a, Result<(), String>> {
        Box::pin(async move { self.resolve(tenant).await?.delete(key).await })
    }
    fn rename<'a>(
        &'a self,
        tenant: Uuid,
        old: &'a str,
        new: &'a str,
    ) -> BoxFut<'a, Result<String, String>> {
        Box::pin(async move { self.resolve(tenant).await?.rename(old, new).await })
    }
    fn get<'a>(&'a self, tenant: Uuid, key: &'a str) -> BoxFut<'a, Result<Vec<u8>, String>> {
        Box::pin(async move { self.resolve(tenant).await?.get(key).await })
    }
    fn put<'a>(
        &'a self,
        tenant: Uuid,
        key: &'a str,
        body: Vec<u8>,
        content_type: &'a str,
    ) -> BoxFut<'a, Result<(), String>> {
        Box::pin(async move {
            self.resolve(tenant)
                .await?
                .put(key, body, content_type)
                .await
        })
    }
}
