//! Backup artifact storage (Node `StorageService` backup legs,
//! storage.service.ts main): artifacts live in a private namespace
//! — `private-local/<id>/<file>` under `BACKUP_STORAGE_DIR` (else
//! `<cwd>/backup-storage`), or `private-r2/<id>/<file>` in the
//! dedicated `BACKUP_R2_*` bucket. Pre-private artifacts (legacy
//! keys) resolve through the tenant's media storage config
//! (`SystemSetting` storage_* keys), provider order exactly as
//! Node `legacyBackupProviders`: r2-first only when the tenant's
//! active provider is r2 and full R2 credentials are stored.
//!
//! Bodies ride `ecomate_integrations::ObjectStorage` (local
//! atomic put / SigV4 S3). Reads load whole objects (Node streams;
//! the seam has no range/stream leg yet — named in the lane
//! report, never a silent truncation).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use ecomate_integrations::seams::storage::local_root_from_env;
use ecomate_integrations::seams::{ObjectStorage, S3Config};
use uuid::Uuid;

use super::dto::ApiError;
use ecomate_core::error::HttpError;

pub(super) const PRIVATE_LOCAL_PREFIX: &str = "private-local/";
pub(super) const PRIVATE_R2_PREFIX: &str = "private-r2/";

fn internal(msg: impl Into<String>) -> ApiError {
    // Node throws InternalServerErrorException for storage faults.
    ApiError(HttpError::plain(500, msg))
}

/// Dedicated backup R2 config from env. `Ok(None)` = none of the
/// four set (local private storage); partial = Node's hard error.
fn private_r2_config() -> Result<Option<S3Config>, ApiError> {
    let get = |k: &str| std::env::var(k).unwrap_or_default();
    let cfg = S3Config {
        endpoint: get("BACKUP_R2_ENDPOINT"),
        bucket: get("BACKUP_R2_BUCKET"),
        access_key: get("BACKUP_R2_ACCESS_KEY"),
        secret_key: get("BACKUP_R2_SECRET_KEY"),
    };
    let set = [&cfg.endpoint, &cfg.bucket, &cfg.access_key, &cfg.secret_key]
        .iter()
        .filter(|v| !v.is_empty())
        .count();
    if set == 0 {
        return Ok(None);
    }
    if set < 4 {
        return Err(internal(
            "Dedicated backup R2 storage requires BACKUP_R2_ENDPOINT, \
             BACKUP_R2_ACCESS_KEY, BACKUP_R2_SECRET_KEY, and BACKUP_R2_BUCKET",
        ));
    }
    Ok(Some(cfg))
}

fn private_local_storage() -> ObjectStorage {
    let root = std::env::var("BACKUP_STORAGE_DIR")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("backup-storage"));
    ObjectStorage::local(root)
}

fn private_r2_storage() -> Result<ObjectStorage, ApiError> {
    let cfg = private_r2_config()?
        .ok_or_else(|| internal("Private R2 backup storage is not configured"))?;
    ObjectStorage::s3(cfg).map_err(internal)
}

const STORAGE_KEYS: [&str; 5] = [
    "storage_provider",
    "storage_r2_endpoint",
    "storage_r2_access_key",
    "storage_r2_secret_key",
    "storage_r2_bucket",
];

/// Legacy providers in Node order, as ready ObjectStorage bodies.
async fn legacy_storages(db: &Arc<DbPool>, tenant: Uuid) -> Result<Vec<ObjectStorage>, ApiError> {
    let rows: Vec<(String, String)> = with_tenant(
        db,
        tenant,
        TxOptions {
            access_mode: AccessMode::ReadOnly,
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
                .map_err(|e| {
                    tracing::error!(error = %e, "tenant-backup storage config query failed");
                    ApiError(HttpError::internal())
                })
            })
        },
    )
    .await?;
    let map: HashMap<String, String> = rows.into_iter().collect();
    let get = |k: &str| map.get(k).cloned().unwrap_or_default();
    let r2 = if !get("storage_r2_endpoint").is_empty()
        && !get("storage_r2_access_key").is_empty()
        && !get("storage_r2_secret_key").is_empty()
        && !get("storage_r2_bucket").is_empty()
    {
        Some(
            ObjectStorage::s3(S3Config {
                endpoint: get("storage_r2_endpoint"),
                bucket: get("storage_r2_bucket"),
                access_key: get("storage_r2_access_key"),
                secret_key: get("storage_r2_secret_key"),
            })
            .map_err(internal)?,
        )
    } else {
        None
    };
    // Node localMediaPath root is <cwd>/uploads (no env override);
    // local_root_from_env honours MEDIA_LOCAL_PATH when the Rust
    // deployment sets it, matching the media seam's root.
    let local = ObjectStorage::local(local_root_from_env());
    let provider = map.get("storage_provider").map(String::as_str);
    Ok(match (provider, r2) {
        (Some("r2"), Some(r2)) => vec![r2, local],
        (_, Some(r2)) => vec![local, r2],
        (_, None) => vec![local],
    })
}

/// Node `readBackupStream` (whole-object body via the seam).
pub(super) async fn read_backup(
    db: &Arc<DbPool>,
    tenant: Uuid,
    key: &str,
) -> Result<Vec<u8>, ApiError> {
    if key.starts_with(PRIVATE_R2_PREFIX) {
        return private_r2_storage()?
            .get(key)
            .await
            .map_err(|e| internal(format!("Private backup not found: {key} ({e})")));
    }
    if key.starts_with(PRIVATE_LOCAL_PREFIX) {
        return private_local_storage()
            .get(key)
            .await
            .map_err(|_| internal(format!("Private backup not found: {key}")));
    }
    // Legacy: try retained providers in Node order.
    let mut last: Option<String> = None;
    for store in legacy_storages(db, tenant).await? {
        match store.get(key).await {
            Ok(bytes) => return Ok(bytes),
            Err(e) => last = Some(e),
        }
    }
    Err(internal(
        last.unwrap_or_else(|| "Legacy backup not found".to_string()),
    ))
}

/// Node `deleteBackup`: private legs direct; legacy deletes from
/// every retained provider, first failure surfaces (allSettled).
pub(super) async fn delete_backup(
    db: &Arc<DbPool>,
    tenant: Uuid,
    key: &str,
) -> Result<(), ApiError> {
    if key.starts_with(PRIVATE_R2_PREFIX) {
        return private_r2_storage()?.delete(key).await.map_err(internal);
    }
    if key.starts_with(PRIVATE_LOCAL_PREFIX) {
        // ObjectStorage local delete: missing key = success (ENOENT).
        return private_local_storage().delete(key).await.map_err(internal);
    }
    let mut first_err: Option<String> = None;
    for store in legacy_storages(db, tenant).await? {
        if let Err(e) = store.delete(key).await
            && first_err.is_none()
        {
            first_err = Some(e);
        }
    }
    match first_err {
        Some(e) => Err(internal(e)),
        None => Ok(()),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn private_prefixes_match_node() {
        assert_eq!(PRIVATE_LOCAL_PREFIX, "private-local/");
        assert_eq!(PRIVATE_R2_PREFIX, "private-r2/");
    }
}
