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

    /// Local delete reporting whether the file existed (Node
    /// unlink: ENOENT is success but not counted as deleted).
    pub async fn delete_local_existed(&self, key: &str) -> Result<bool, String> {
        assert_safe_key(key)?;
        let path = self.local_path(key)?;
        match tokio::fs::remove_file(&path).await {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(format!("storage delete failed: {e}")),
        }
    }

    /// Local recursive prefix remove (Node rm recursive+force:
    /// missing prefix is success). Prefix has no trailing slash.
    pub async fn remove_local_prefix(&self, prefix: &str) -> Result<(), String> {
        assert_safe_key(prefix)?;
        let path = self.local_path(prefix)?;
        match tokio::fs::remove_dir_all(&path).await {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("storage prefix remove failed: {e}")),
        }
    }

    /// S3 ListObjectsV2 for one prefix, all pages (Node purge
    /// enumeration). Returns object keys in listing order.
    pub async fn list_prefix(&self, prefix: &str) -> Result<Vec<String>, String> {
        let mut keys = Vec::new();
        let mut token: Option<String> = None;
        loop {
            let mut query: Vec<(String, String)> = vec![
                ("list-type".into(), "2".into()),
                ("prefix".into(), prefix.into()),
            ];
            if let Some(token) = &token {
                query.push(("continuation-token".into(), token.clone()));
            }
            let body = self
                .s3_request_query("GET", "", &query, Vec::new(), None, None, &[])
                .await?;
            let text = String::from_utf8_lossy(&body);
            keys.extend(xml_tag_values(&text, "Key"));
            let truncated = xml_tag_values(&text, "IsTruncated")
                .first()
                .is_some_and(|v| v == "true");
            token = if truncated {
                xml_tag_values(&text, "NextContinuationToken")
                    .into_iter()
                    .next()
            } else {
                None
            };
            if token.is_none() {
                break;
            }
        }
        Ok(keys)
    }

    /// S3 DeleteObjects batch (Quiet=true). Returns the keys the
    /// provider reported as errors; other keys are deleted.
    pub async fn delete_batch(&self, keys: &[String]) -> Result<Vec<String>, String> {
        if keys.is_empty() {
            return Ok(Vec::new());
        }
        let mut xml = String::from("<Delete><Quiet>true</Quiet>");
        for key in keys {
            xml.push_str("<Object><Key>");
            xml.push_str(&xml_escape(key));
            xml.push_str("</Key></Object>");
        }
        xml.push_str("</Delete>");
        let body = xml.into_bytes();
        let md5 = base64_md5(&body);
        let resp = self
            .s3_request_query(
                "POST",
                "",
                &[("delete".into(), String::new())],
                body,
                Some("application/xml"),
                None,
                &[("content-md5", md5.as_str())],
            )
            .await?;
        let text = String::from_utf8_lossy(&resp);
        // Quiet mode: only <Error><Key>…</Key> entries return.
        let mut errors = Vec::new();
        for chunk in text.split("<Error>").skip(1) {
            if let Some(key) = xml_tag_values(chunk, "Key").into_iter().next() {
                errors.push(key);
            }
        }
        Ok(errors)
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

    async fn s3_request(
        &self,
        method: &str,
        key: &str,
        body: Vec<u8>,
        content_type: Option<&str>,
        copy_source: Option<&str>,
    ) -> Result<Vec<u8>, String> {
        self.s3_request_query(method, key, &[], body, content_type, copy_source, &[])
            .await
    }

    /// SigV4 path-style request, region `auto` (Node R2 client).
    /// Empty key addresses the bucket itself (list/delete-batch).
    #[allow(clippy::too_many_arguments)]
    async fn s3_request_query(
        &self,
        method: &str,
        key: &str,
        query: &[(String, String)],
        body: Vec<u8>,
        content_type: Option<&str>,
        copy_source: Option<&str>,
        extra_headers: &[(&str, &str)],
    ) -> Result<Vec<u8>, String> {
        let Self::S3 { config, client } = self else {
            return Err("not s3 storage".into());
        };
        let endpoint = config.endpoint.trim_end_matches('/');
        let canonical_uri = if key.is_empty() {
            format!("/{}", encode_segment(&config.bucket))
        } else {
            format!("/{}/{}", encode_segment(&config.bucket), encode_key(key))
        };
        let mut sorted_query: Vec<(String, String)> = query
            .iter()
            .map(|(k, v)| (encode_segment(k), encode_segment(v)))
            .collect();
        sorted_query.sort();
        let canonical_query = sorted_query
            .iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect::<Vec<_>>()
            .join("&");
        let url = if canonical_query.is_empty() {
            format!("{endpoint}{canonical_uri}")
        } else {
            format!("{endpoint}{canonical_uri}?{canonical_query}")
        };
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
        for (name, value) in extra_headers {
            headers.push((name.to_string(), value.to_string()));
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
            "{method}\n{canonical_uri}\n{canonical_query}\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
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
        for (name, value) in extra_headers {
            req = req.header(*name, *value);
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

fn xml_escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn xml_unescape(text: &str) -> String {
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

/// Values of every `<tag>…</tag>` in an S3 XML body, unescaped.
fn xml_tag_values(xml: &str, tag: &str) -> Vec<String> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let mut out = Vec::new();
    let mut rest = xml;
    while let Some(start) = rest.find(&open) {
        let after = &rest[start + open.len()..];
        let Some(end) = after.find(&close) else { break };
        out.push(xml_unescape(&after[..end]));
        rest = &after[end + close.len()..];
    }
    out
}

/// Content-MD5 for DeleteObjects (S3 requires it). Small MD5
/// implementation; body is our own generated XML.
fn base64_md5(data: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(md5_digest(data))
}

fn md5_digest(data: &[u8]) -> [u8; 16] {
    const S: [u32; 64] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5,
        9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10,
        15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    const K: [u32; 64] = [
        0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613,
        0xfd469501, 0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193,
        0xa679438e, 0x49b40821, 0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d,
        0x02441453, 0xd8a1e681, 0xe7d3fbc8, 0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
        0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a, 0xfffa3942, 0x8771f681, 0x6d9d6122,
        0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa,
        0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665, 0xf4292244,
        0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
        0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb,
        0xeb86d391,
    ];
    let mut a0: u32 = 0x67452301;
    let mut b0: u32 = 0xefcdab89;
    let mut c0: u32 = 0x98badcfe;
    let mut d0: u32 = 0x10325476;
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_le_bytes());
    for chunk in msg.as_chunks::<64>().0 {
        let mut m = [0u32; 16];
        for (i, word) in m.iter_mut().enumerate() {
            *word = u32::from_le_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        let (mut a, mut b, mut c, mut d) = (a0, b0, c0, d0);
        for i in 0..64 {
            let (f, g) = match i / 16 {
                0 => ((b & c) | (!b & d), i),
                1 => ((d & b) | (!d & c), (5 * i + 1) % 16),
                2 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | !d), (7 * i) % 16),
            };
            let sum = f.wrapping_add(a).wrapping_add(K[i]).wrapping_add(m[g]);
            a = d;
            d = c;
            c = b;
            b = b.wrapping_add(sum.rotate_left(S[i]));
        }
        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }
    let mut out = [0u8; 16];
    out[0..4].copy_from_slice(&a0.to_le_bytes());
    out[4..8].copy_from_slice(&b0.to_le_bytes());
    out[8..12].copy_from_slice(&c0.to_le_bytes());
    out[12..16].copy_from_slice(&d0.to_le_bytes());
    out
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
    fn md5_and_xml_helpers() {
        // RFC 1321 vectors.
        assert_eq!(hex(&md5_digest(b"")), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(hex(&md5_digest(b"abc")), "900150983cd24fb0d6963f7d28e17f72");
        let xml = "<Contents><Key>a&amp;b.png</Key></Contents><IsTruncated>true</IsTruncated>";
        assert_eq!(xml_tag_values(xml, "Key"), vec!["a&b.png".to_string()]);
        assert_eq!(xml_escape("a<&"), "a&lt;&amp;");
    }

    #[tokio::test]
    async fn local_delete_existed_and_prefix() {
        let root = std::env::temp_dir().join(format!("ecomate-seam-purge-{}", std::process::id()));
        let _ = tokio::fs::remove_dir_all(&root).await;
        let store = ObjectStorage::local(root.clone());
        store
            .put("tenants/t1/a.png", b"x".to_vec(), "image/png")
            .await
            .unwrap();
        assert!(
            store
                .delete_local_existed("tenants/t1/a.png")
                .await
                .unwrap()
        );
        assert!(
            !store
                .delete_local_existed("tenants/t1/a.png")
                .await
                .unwrap()
        );
        store
            .put("tenants/t1/b.png", b"x".to_vec(), "image/png")
            .await
            .unwrap();
        store.remove_local_prefix("tenants/t1").await.unwrap();
        store.remove_local_prefix("tenants/t1").await.unwrap();
        assert!(!root.join("tenants/t1").exists());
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
