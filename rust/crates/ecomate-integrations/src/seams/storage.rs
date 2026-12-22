//! Object-storage body (wave 16): local filesystem + S3-compatible
//! (R2/MinIO) put/delete/rename, Node `StorageService` semantics
//! (apps/backend/src/storage/storage.service.ts, main 69d487c):
//! - local root `uploads/` under cwd, atomic tmp+rename put,
//!   delete of a missing key is success, rename stays in-folder;
//! - S3 path-style (`forcePathStyle: true`), region `auto`,
//!   rename = copy + delete;
//! - unsafe keys (empty segment, `.`/`..`, backslash, NUL,
//!   absolute) refused before any IO.
//!
//! Credentials never logged / never in Debug or errors.

use std::path::{Path, PathBuf};
use std::time::Duration;

use hmac::{Hmac, KeyInit, Mac};
use sha2::{Digest, Sha256};

type HmacSha256 = Hmac<Sha256>;

/// Node `assertSafeStorageKey`.
pub fn assert_safe_key(key: &str) -> Result<(), String> {
    if key.is_empty()
        || key.contains('\0')
        || key.contains('\\')
        || key.starts_with('/')
        || key
            .split('/')
            .any(|p| p.is_empty() || p == "." || p == "..")
    {
        return Err("Unsafe storage key".into());
    }
    Ok(())
}

fn hex(bytes: &[u8]) -> String {
    super::cipher::hex_encode(bytes)
}

fn sha256_hex(data: &[u8]) -> String {
    hex(&Sha256::digest(data))
}

fn hmac(key: &[u8], data: &[u8]) -> Result<Vec<u8>, String> {
    let mut mac =
        HmacSha256::new_from_slice(key).map_err(|_| "storage signing failed".to_string())?;
    mac.update(data);
    Ok(mac.finalize().into_bytes().to_vec())
}

/// RFC 3986 segment encoding (S3 canonical URI; `/` kept between
/// segments by caller splitting).
fn encode_segment(seg: &str) -> String {
    let mut out = String::new();
    for b in seg.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

pub fn encode_key(key: &str) -> String {
    key.split('/')
        .map(encode_segment)
        .collect::<Vec<_>>()
        .join("/")
}

/// S3-compatible config (tenant own-storage or platform R2).
#[derive(Clone)]
pub struct S3Config {
    pub endpoint: String,
    pub bucket: String,
    pub access_key: String,
    pub secret_key: String,
}

impl std::fmt::Debug for S3Config {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("S3Config")
            .field("endpoint", &self.endpoint)
            .field("bucket", &self.bucket)
            .field("access_key", &"<redacted>")
            .field("secret_key", &"<redacted>")
            .finish()
    }
}

/// One storage backend. Constructed per resolved config; the
/// tenant-config resolution lives in the api adapter.
#[derive(Clone)]
pub enum ObjectStorage {
    Local {
        root: PathBuf,
    },
    S3 {
        config: S3Config,
        client: reqwest::Client,
    },
}

impl ObjectStorage {
    /// Node local default: `<cwd>/uploads`. `MEDIA_LOCAL_PATH`
    /// (platform env) overrides when set by the caller.
    pub fn local(root: PathBuf) -> Self {
        Self::Local { root }
    }

    pub fn s3(config: S3Config) -> Result<Self, String> {
        if config.endpoint.trim().is_empty()
            || config.bucket.trim().is_empty()
            || config.access_key.trim().is_empty()
            || config.secret_key.trim().is_empty()
        {
            return Err(
                "S3-compatible storage provider selected but endpoint, credentials, or bucket is missing"
                    .into(),
            );
        }
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|_| "storage client init failed".to_string())?;
        Ok(Self::S3 { config, client })
    }

    fn local_path(&self, key: &str) -> Result<PathBuf, String> {
        assert_safe_key(key)?;
        let Self::Local { root } = self else {
            return Err("not local storage".into());
        };
        // Safe-key check already forbids traversal segments.
        Ok(root.join(key))
    }

    /// Put bytes (upload seam body). Local: atomic tmp+rename
    /// exactly as Node `uploadToLocal`.
    pub async fn put(&self, key: &str, body: Vec<u8>, content_type: &str) -> Result<(), String> {
        assert_safe_key(key)?;
        match self {
            Self::Local { .. } => {
                let path = self.local_path(key)?;
                let parent = path
                    .parent()
                    .ok_or_else(|| "Unsafe media storage key".to_string())?
                    .to_path_buf();
                tokio::fs::create_dir_all(&parent)
                    .await
                    .map_err(|e| format!("storage put failed: {e}"))?;
                let tmp = parent.join(format!(
                    ".{}.{:x}.tmp",
                    path.file_name().and_then(|n| n.to_str()).unwrap_or("file"),
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_nanos())
                        .unwrap_or(0)
                ));
                tokio::fs::write(&tmp, &body)
                    .await
                    .map_err(|e| format!("storage put failed: {e}"))?;
                if let Err(e) = tokio::fs::rename(&tmp, &path).await {
                    let _ = tokio::fs::remove_file(&tmp).await;
                    return Err(format!("storage put failed: {e}"));
                }
                Ok(())
            }
            Self::S3 { .. } => self
                .s3_request("PUT", key, body, Some(content_type), None)
                .await
                .map(|_| ()),
        }
    }

    /// Get bytes (wave28 worker media/settlement bodies). Local
    /// missing key = Err naming the key; S3 via SigV4 GET.
    pub async fn get(&self, key: &str) -> Result<Vec<u8>, String> {
        assert_safe_key(key)?;
        match self {
            Self::Local { .. } => {
                let path = self.local_path(key)?;
                tokio::fs::read(&path)
                    .await
                    .map_err(|e| format!("storage get failed for {key}: {e}"))
            }
            Self::S3 { .. } => self.s3_request("GET", key, Vec::new(), None, None).await,
        }
    }

    /// Delete; missing local key = success (Node ENOENT rule).
    pub async fn delete(&self, key: &str) -> Result<(), String> {
        assert_safe_key(key)?;
        match self {
            Self::Local { .. } => {
                let path = self.local_path(key)?;
                match tokio::fs::remove_file(&path).await {
                    Ok(()) => Ok(()),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                    Err(e) => Err(format!("storage delete failed: {e}")),
                }
            }
            Self::S3 { .. } => self
                .s3_request("DELETE", key, Vec::new(), None, None)
                .await
                .map(|_| ()),
        }
    }

    /// Rename within the same folder (Node rule); returns new key.
    pub async fn rename(&self, old: &str, new: &str) -> Result<String, String> {
        assert_safe_key(old)?;
        assert_safe_key(new)?;
        if old == new {
            return Ok(new.to_string());
        }
        let dir = |k: &str| {
            k.rsplit_once('/')
                .map(|(d, _)| d.to_string())
                .unwrap_or_default()
        };
        if dir(old) != dir(new) {
            return Err("Rename must stay in the same folder".into());
        }
        match self {
            Self::Local { .. } => {
                let from = self.local_path(old)?;
                let to = self.local_path(new)?;
                if let Some(parent) = to.parent() {
                    tokio::fs::create_dir_all(parent)
                        .await
                        .map_err(|e| format!("storage rename failed: {e}"))?;
                }
                tokio::fs::rename(&from, &to)
                    .await
                    .map_err(|e| format!("storage rename failed: {e}"))?;
                Ok(new.to_string())
            }
            Self::S3 { config, .. } => {
                let copy_source = format!("{}/{}", config.bucket, encode_key(old));
                self.s3_request("PUT", new, Vec::new(), None, Some(&copy_source))
                    .await?;
                self.delete(old).await?;
                Ok(new.to_string())
            }
        }
    }

    /// SigV4 path-style request, region `auto` (Node R2 client).
    async fn s3_request(
        &self,
        method: &str,
        key: &str,
        body: Vec<u8>,
        content_type: Option<&str>,
        copy_source: Option<&str>,
    ) -> Result<Vec<u8>, String> {
        let Self::S3 { config, client } = self else {
            return Err("not s3 storage".into());
        };
        let endpoint = config.endpoint.trim_end_matches('/');
        let canonical_uri = format!("/{}/{}", encode_segment(&config.bucket), encode_key(key));
        let url = format!("{endpoint}{canonical_uri}");
        let host = endpoint
            .split("://")
            .nth(1)
            .unwrap_or(endpoint)
            .split('/')
            .next()
            .unwrap_or_default()
            .to_string();
        let now = time::OffsetDateTime::now_utc();
        let amz_date = format!(
            "{:04}{:02}{:02}T{:02}{:02}{:02}Z",
            now.year(),
            u8::from(now.month()),
            now.day(),
            now.hour(),
            now.minute(),
            now.second()
        );
        let date_stamp = &amz_date[..8];
        let payload_hash = sha256_hex(&body);

        let mut headers: Vec<(String, String)> = vec![
            ("host".into(), host),
            ("x-amz-content-sha256".into(), payload_hash.clone()),
            ("x-amz-date".into(), amz_date.clone()),
        ];
        if let Some(ct) = content_type {
            headers.push(("content-type".into(), ct.to_string()));
        }
        if let Some(src) = copy_source {
            headers.push(("x-amz-copy-source".into(), src.to_string()));
        }
        headers.sort();
        let canonical_headers: String = headers
            .iter()
            .map(|(k, v)| format!("{k}:{}\n", v.trim()))
            .collect();
        let signed_headers = headers
            .iter()
            .map(|(k, _)| k.as_str())
            .collect::<Vec<_>>()
            .join(";");
        let canonical_request = format!(
            "{method}\n{canonical_uri}\n\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
        );
        let scope = format!("{date_stamp}/auto/s3/aws4_request");
        let string_to_sign = format!(
            "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
            sha256_hex(canonical_request.as_bytes())
        );
        let k_date = hmac(
            format!("AWS4{}", config.secret_key).as_bytes(),
            date_stamp.as_bytes(),
        )?;
        let k_region = hmac(&k_date, b"auto")?;
        let k_service = hmac(&k_region, b"s3")?;
        let k_signing = hmac(&k_service, b"aws4_request")?;
        let signature = hex(&hmac(&k_signing, string_to_sign.as_bytes())?);
        let authorization = format!(
            "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={signature}",
            config.access_key
        );

        let mut req = client
            .request(
                method.parse().map_err(|_| "storage method".to_string())?,
                &url,
            )
            .header("authorization", authorization)
            .header("x-amz-content-sha256", &payload_hash)
            .header("x-amz-date", &amz_date)
            .body(body);
        if let Some(ct) = content_type {
            req = req.header("content-type", ct);
        }
        if let Some(src) = copy_source {
            req = req.header("x-amz-copy-source", src);
        }
        let resp = req
            .send()
            .await
            .map_err(|_| "storage request failed (network)".to_string())?;
        let status = resp.status();
        let bytes = resp
            .bytes()
            .await
            .map_err(|_| "storage request failed (read)".to_string())?;
        if status.is_success() {
            // S3 CopyObject can return 200 with an <Error> body.
            if copy_source.is_some() && bytes.windows(7).any(|w| w == b"<Error>") {
                return Err("storage copy failed".into());
            }
            Ok(bytes.to_vec())
        } else {
            Err(format!("storage request failed: status {status}"))
        }
    }
}

/// Local root resolution: explicit env override else Node default.
pub fn local_root_from_env() -> PathBuf {
    std::env::var("MEDIA_LOCAL_PATH")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| Path::new("uploads").to_path_buf())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn safe_key_rules() {
        assert!(assert_safe_key("tenants/abc/products/x.png").is_ok());
        for bad in ["", "../x", "a//b", "a/./b", "/abs", "a\\b", "a/../b"] {
            assert!(assert_safe_key(bad).is_err(), "{bad}");
        }
        assert_eq!(encode_key("a b/c+d.png"), "a%20b/c%2Bd.png");
    }

    #[tokio::test]
    async fn local_put_rename_delete() {
        let root = std::env::temp_dir().join(format!("ecomate-seam-{}", std::process::id()));
        let _ = tokio::fs::remove_dir_all(&root).await;
        let store = ObjectStorage::local(root.clone());
        store
            .put("tenants/t1/products/a.png", b"img".to_vec(), "image/png")
            .await
            .unwrap();
        let renamed = store
            .rename("tenants/t1/products/a.png", "tenants/t1/products/b.png")
            .await
            .unwrap();
        assert_eq!(renamed, "tenants/t1/products/b.png");
        assert_eq!(
            tokio::fs::read(root.join("tenants/t1/products/b.png"))
                .await
                .unwrap(),
            b"img"
        );
        assert!(
            store
                .rename("tenants/t1/products/b.png", "tenants/t2/products/b.png")
                .await
                .is_err()
        );
        store.delete("tenants/t1/products/b.png").await.unwrap();
        store.delete("tenants/t1/products/b.png").await.unwrap(); // ENOENT ok
        let _ = tokio::fs::remove_dir_all(&root).await;
    }

    #[test]
    fn s3_config_fail_closed_and_redacted() {
        let bad = S3Config {
            endpoint: "https://r2.example".into(),
            bucket: "b".into(),
            access_key: "AK".into(),
            secret_key: String::new(),
        };
        assert!(ObjectStorage::s3(bad).is_err());
        let cfg = S3Config {
            endpoint: "https://r2.example".into(),
            bucket: "b".into(),
            access_key: "AKSECRET".into(),
            secret_key: "SKSECRET".into(),
        };
        let dbg = format!("{cfg:?}");
        assert!(!dbg.contains("AKSECRET") && !dbg.contains("SKSECRET"));
    }
}
