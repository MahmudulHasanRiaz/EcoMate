//! Migration package/chunk/snapshot storage: Node stores these
//! bytes in the private backup namespace (`createBackupKey` +
//! `storeBackupStream`/`readBackupStream`, storage.service.ts):
//! `private-local/<...>` under `BACKUP_STORAGE_DIR` (else
//! `<cwd>/backup-storage`) or `private-r2/<...>` in the dedicated
//! `BACKUP_R2_*` bucket. Keys are always created private by Node
//! and Rust; a legacy (pre-private) key here means hand-edited
//! DB state and fails closed instead of guessing a provider.
//!
//! Bodies ride `ecomate_integrations::ObjectStorage`; reads load
//! whole objects (Node range-streams package chunks; the seam
//! has no range leg yet — chunk slicing happens in memory).

use std::path::PathBuf;

use ecomate_core::error::HttpError;
use ecomate_integrations::seams::{ObjectStorage, S3Config};

use super::dto::ApiError;

const PRIVATE_LOCAL_PREFIX: &str = "private-local/";
const PRIVATE_R2_PREFIX: &str = "private-r2/";

fn internal(msg: impl Into<String>) -> ApiError {
    ApiError(HttpError::plain(500, msg))
}

/// Dedicated backup R2 config from env (Node privateBackupR2Config).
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

/// Node `createBackupKey(backupId, filename)`.
pub(super) fn create_backup_key(backup_id: &str, filename: &str) -> Result<String, ApiError> {
    let prefix = if private_r2_config()?.is_some() {
        PRIVATE_R2_PREFIX
    } else {
        PRIVATE_LOCAL_PREFIX
    };
    Ok(format!("{prefix}{backup_id}/{filename}"))
}

fn storage_for(key: &str) -> Result<ObjectStorage, ApiError> {
    if key.starts_with(PRIVATE_R2_PREFIX) {
        let cfg = private_r2_config()?
            .ok_or_else(|| internal("Private R2 backup storage is not configured"))?;
        return ObjectStorage::s3(cfg).map_err(internal);
    }
    if key.starts_with(PRIVATE_LOCAL_PREFIX) {
        let root = std::env::var("BACKUP_STORAGE_DIR")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("backup-storage"));
        return Ok(ObjectStorage::local(root));
    }
    Err(internal("Invalid private backup key"))
}

/// Node `storeBackupStream` (whole-object put via the seam).
pub(super) async fn store_backup(key: &str, body: Vec<u8>) -> Result<(), ApiError> {
    storage_for(key)?
        .put(key, body, "application/octet-stream")
        .await
        .map_err(internal)
}

/// Node `readBackupStream` (whole-object body via the seam).
pub(super) async fn read_backup(key: &str) -> Result<Vec<u8>, ApiError> {
    storage_for(key)?
        .get(key)
        .await
        .map_err(|_| internal(format!("Private backup not found: {key}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_key_fails_closed() {
        assert!(storage_for("tenants/x/migration/y.ecomate").is_err());
        assert!(storage_for("private-local/tenants/x/y.ecomate").is_ok());
    }
}
