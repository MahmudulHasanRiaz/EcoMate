//! Tenant media purge (Node storage.service deleteTenantMedia +
//! storage-keys storageKeyFromUrl). Enumeration + legacy R2
//! config read in one read snapshot; file deletes outside any
//! tx. Per-file failures are recorded, never blocking; a total
//! enumeration/config failure aborts the purge. R2 credentials
//! are read only to build the storage client — never logged or
//! returned.

use std::collections::BTreeSet;
use std::sync::Arc;

use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use ecomate_integrations::seams::storage::{
    ObjectStorage, S3Config, assert_safe_key, local_root_from_env,
};
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use super::dto::ApiError;
use super::repo::db_err;

const PAGE_SIZE: i64 = 500;
const DELETE_BATCH: usize = 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Provider {
    Local,
    R2,
    Unknown,
}

#[derive(Default, Clone)]
pub(super) struct R2Opts {
    pub public_url: Option<String>,
    pub endpoint: Option<String>,
    pub bucket: Option<String>,
}

fn percent_decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = text.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// scheme://host[:port] with default ports dropped (URL.origin).
fn origin_of(url: &str) -> Option<(String, String)> {
    let (scheme, rest) = url.split_once("://")?;
    let scheme = scheme.to_lowercase();
    let authority = rest.split(['/', '?', '#']).next()?;
    let authority = authority.rsplit('@').next()?;
    let (host, port) = match authority.rsplit_once(':') {
        Some((host, port)) if port.chars().all(|c| c.is_ascii_digit()) && !port.is_empty() => {
            (host.to_lowercase(), Some(port.to_string()))
        }
        _ => (authority.to_lowercase(), None),
    };
    let port =
        port.filter(|p| !(scheme == "https" && p == "443") && !(scheme == "http" && p == "80"));
    let origin = match port {
        Some(port) => format!("{scheme}://{host}:{port}"),
        None => format!("{scheme}://{host}"),
    };
    let path_start = rest.find('/').map(|i| i + scheme.len() + 3);
    let path = match path_start {
        Some(i) => url[i..].split(['?', '#']).next().unwrap_or_default(),
        None => "",
    };
    Some((origin, path.to_string()))
}

fn query_param(query: &str, name: &str) -> Option<String> {
    for pair in query.split('&') {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        if percent_decode(&key.replace('+', " ")).as_deref() == Some(name) {
            return percent_decode(&value.replace('+', " "));
        }
    }
    None
}

fn from_path(pathname: &str, query: Option<&str>) -> Option<(String, Provider)> {
    if pathname == "/api/files" || pathname.ends_with("/api/files") {
        let key = query.and_then(|q| query_param(q, "key"))?;
        assert_safe_key(&key).ok()?;
        return Some((key, Provider::Unknown));
    }
    if let Some(rest) = pathname.strip_prefix("/uploads/") {
        let key = percent_decode(rest)?;
        assert_safe_key(&key).ok()?;
        return Some((key, Provider::Local));
    }
    None
}

/// Node storageKeyFromUrl.
pub(super) fn storage_key_from_url(url: &str, opts: &R2Opts) -> Option<(String, Provider)> {
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed.starts_with("data:") {
        return None;
    }
    let raw_path = trimmed.split(['?', '#']).next().unwrap_or_default();
    for part in raw_path.split('/') {
        let decoded = percent_decode(part).unwrap_or_else(|| part.to_string());
        if decoded == "." || decoded == ".." {
            return None;
        }
    }
    if let Some(rest) = trimmed.strip_prefix('/') {
        let (path, query) = match rest.split_once('?') {
            Some((path, query)) => (
                format!("/{path}"),
                Some(query.split('#').next().unwrap_or_default()),
            ),
            None => (format!("/{rest}"), None),
        };
        let path = path.split('#').next().unwrap_or_default().to_string();
        return from_path(&path, query);
    }
    let (origin, pathname) = origin_of(trimmed)?;
    let query = trimmed
        .split_once('?')
        .map(|(_, q)| q.split('#').next().unwrap_or_default());
    if let Some(found) = from_path(&pathname, query) {
        return Some(found);
    }
    let mut origins: Vec<(String, String, Option<String>)> = Vec::new();
    if let Some(public) = &opts.public_url
        && let Some((base_origin, base_path)) = origin_of(public)
    {
        origins.push((
            base_origin,
            base_path.trim_end_matches('/').to_string(),
            None,
        ));
    }
    if let Some(endpoint) = &opts.endpoint
        && let Some((base_origin, _)) = origin_of(endpoint)
    {
        origins.push((base_origin, String::new(), opts.bucket.clone()));
    }
    for (base_origin, base_path, bucket) in origins {
        if origin != base_origin {
            continue;
        }
        if !base_path.is_empty()
            && pathname != base_path
            && !pathname.starts_with(&format!("{base_path}/"))
        {
            continue;
        }
        let mut key = percent_decode(pathname[base_path.len()..].trim_start_matches('/'))?;
        if let Some(bucket) = &bucket {
            if key == *bucket {
                key = String::new();
            } else if let Some(rest) = key.strip_prefix(&format!("{bucket}/")) {
                key = rest.trim_start_matches('/').to_string();
            }
        }
        assert_safe_key(&key).ok()?;
        return Some((key, Provider::R2));
    }
    None
}

pub(super) fn tenant_prefixes(tenant_id: Uuid) -> [String; 2] {
    [format!("tenants/{tenant_id}/"), format!("t/{tenant_id}/")]
}

struct Enumeration {
    r2: Option<S3Config>,
    opts: R2Opts,
    urls: Vec<String>,
}

async fn enumerate(conn: &mut PgConnection, tenant_id: Uuid) -> Result<Enumeration, ApiError> {
    let settings: Vec<(String, String)> = sqlx::query_as(
        r#"SELECT key, value FROM "SystemSetting"
           WHERE tenant_id = $1 AND key = ANY($2::text[])"#,
    )
    .bind(tenant_id)
    .bind(
        [
            "storage_r2_endpoint",
            "storage_r2_access_key",
            "storage_r2_secret_key",
            "storage_r2_bucket",
            "storage_r2_public_url",
        ]
        .map(str::to_string)
        .to_vec(),
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let get = |key: &str| {
        settings
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.clone())
            .filter(|v| !v.is_empty())
    };
    let opts = R2Opts {
        public_url: get("storage_r2_public_url"),
        endpoint: get("storage_r2_endpoint"),
        bucket: get("storage_r2_bucket"),
    };
    let r2 = match (
        get("storage_r2_endpoint"),
        get("storage_r2_access_key"),
        get("storage_r2_secret_key"),
        get("storage_r2_bucket"),
    ) {
        (Some(endpoint), Some(access_key), Some(secret_key), Some(bucket)) => Some(S3Config {
            endpoint,
            bucket,
            access_key,
            secret_key,
        }),
        _ => None,
    };
    let mut urls: Vec<String> = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        #[allow(clippy::type_complexity)]
        let page: Vec<(String, Option<String>, Option<String>, Option<Value>)> = sqlx::query_as(
            r#"SELECT id, url, "blurUrl", "derivativeManifest" FROM "Media"
                   WHERE tenant_id = $1 AND ($2::text IS NULL OR id > $2)
                   ORDER BY id ASC LIMIT $3"#,
        )
        .bind(tenant_id)
        .bind(&cursor)
        .bind(PAGE_SIZE)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        let page_len = page.len();
        for (id, url, blur_url, manifest) in page {
            if let Some(url) = url {
                urls.push(url);
            }
            if let Some(blur) = blur_url {
                urls.push(blur);
            }
            if let Some(Value::Object(map)) = manifest {
                for value in map.values() {
                    if let Some(text) = value.as_str() {
                        urls.push(text.to_string());
                    }
                }
            }
            cursor = Some(id);
        }
        if (page_len as i64) < PAGE_SIZE {
            break;
        }
    }
    let invoices: Vec<(Option<String>,)> = sqlx::query_as(
        r#"SELECT "fileStorageId" FROM "CourierSettlementInvoice"
           WHERE tenant_id = $1 AND "fileStorageId" IS NOT NULL"#,
    )
    .bind(tenant_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    for (file_id,) in invoices {
        if let Some(file_id) = file_id {
            urls.push(file_id);
        }
    }
    Ok(Enumeration { r2, opts, urls })
}

/// Node deleteTenantMedia. Returns (deletedFiles, failedFiles).
pub(super) async fn delete_tenant_media(
    db: &Arc<DbPool>,
    tenant_id: Uuid,
) -> Result<(i64, Vec<String>), ApiError> {
    let enumeration = with_tenant(
        db,
        tenant_id,
        TxOptions {
            access_mode: AccessMode::ReadOnly,
            ..Default::default()
        },
        |conn| Box::pin(async move { enumerate(conn, tenant_id).await }),
    )
    .await?;
    let mut local_keys: BTreeSet<String> = BTreeSet::new();
    let mut r2_keys: BTreeSet<String> = BTreeSet::new();
    for url in &enumeration.urls {
        let Some((key, provider)) = storage_key_from_url(url, &enumeration.opts) else {
            continue;
        };
        match provider {
            Provider::Local => {
                local_keys.insert(key);
            }
            Provider::R2 => {
                r2_keys.insert(key);
            }
            Provider::Unknown => {
                local_keys.insert(key.clone());
                r2_keys.insert(key);
            }
        }
    }
    let mut deleted: i64 = 0;
    let mut failed: Vec<String> = Vec::new();
    let local = ObjectStorage::local(local_root_from_env());
    for key in &local_keys {
        match local.delete_local_existed(key).await {
            Ok(true) => deleted += 1,
            Ok(false) => {}
            Err(error) => {
                tracing::warn!(%key, %error, "tenant media purge: local delete failed");
                failed.push(key.clone());
            }
        }
    }
    for prefix in tenant_prefixes(tenant_id) {
        if let Err(error) = local
            .remove_local_prefix(prefix.trim_end_matches('/'))
            .await
        {
            tracing::warn!(%prefix, %error, "tenant media purge: local prefix remove failed");
            failed.push(prefix);
        }
    }
    match enumeration.r2 {
        Some(config) => {
            let result = async {
                let store = ObjectStorage::s3(config)?;
                for prefix in tenant_prefixes(tenant_id) {
                    for key in store.list_prefix(&prefix).await? {
                        r2_keys.insert(key);
                    }
                }
                let keys: Vec<String> = r2_keys.iter().cloned().collect();
                let mut errors: Vec<String> = Vec::new();
                let mut batch_deleted: i64 = 0;
                for batch in keys.chunks(DELETE_BATCH) {
                    let batch_errors = store.delete_batch(batch).await?;
                    batch_deleted += (batch.len() - batch_errors.len()) as i64;
                    errors.extend(batch_errors);
                }
                Ok::<(i64, Vec<String>), String>((batch_deleted, errors))
            }
            .await;
            match result {
                Ok((count, errors)) => {
                    deleted += count;
                    failed.extend(errors);
                }
                Err(error) => {
                    tracing::warn!(tenant = %tenant_id, %error, "tenant media purge: R2 delete failed");
                    failed.extend(tenant_prefixes(tenant_id));
                }
            }
        }
        None if !r2_keys.is_empty() => {
            tracing::warn!(
                tenant = %tenant_id,
                count = r2_keys.len(),
                "tenant media purge: R2 files could not be deleted (R2 not configured)"
            );
            failed.extend(r2_keys);
        }
        None => {}
    }
    tracing::info!(
        tenant = %tenant_id,
        deleted,
        failures = failed.len(),
        "tenant media purge complete"
    );
    Ok((deleted, failed))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opts() -> R2Opts {
        R2Opts {
            public_url: Some("https://cdn.example.com/media".into()),
            endpoint: Some("https://acct.r2.cloudflarestorage.com".into()),
            bucket: Some("bucket".into()),
        }
    }

    #[test]
    fn classify_url_forms() {
        let o = opts();
        assert_eq!(
            storage_key_from_url("/api/files?key=tenants%2Ft1%2Fa.png", &o),
            Some(("tenants/t1/a.png".into(), Provider::Unknown))
        );
        assert_eq!(
            storage_key_from_url("/uploads/legacy/a%20b.png", &o),
            Some(("legacy/a b.png".into(), Provider::Local))
        );
        assert_eq!(
            storage_key_from_url("https://shop.example.com/uploads/x.png", &o),
            Some(("x.png".into(), Provider::Local))
        );
        assert_eq!(
            storage_key_from_url("https://cdn.example.com/media/tenants/t1/a.png", &o),
            Some(("tenants/t1/a.png".into(), Provider::R2))
        );
        assert_eq!(
            storage_key_from_url(
                "https://acct.r2.cloudflarestorage.com/bucket/tenants/t1/a.png?X-Amz-Signature=x",
                &o
            ),
            Some(("tenants/t1/a.png".into(), Provider::R2))
        );
        assert_eq!(storage_key_from_url("data:image/png;base64,xx", &o), None);
        assert_eq!(
            storage_key_from_url("https://foreign.example.com/a.png", &o),
            None
        );
        assert_eq!(storage_key_from_url("/uploads/../secret.png", &o), None);
        assert_eq!(storage_key_from_url("/uploads/%2e%2e/secret.png", &o), None);
        assert_eq!(storage_key_from_url("", &o), None);
    }
}
