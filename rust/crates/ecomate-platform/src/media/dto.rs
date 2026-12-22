//! Media pure rules (Node media-validation.ts + media.service.ts
//! clamp/view + media-storage.service.ts effective settings).
//! Evidence: node/apps__platform-api__src__media__*.ts (main
//! 69d487c). Errors carry Node status + exact message.

use ecomate_core::error::HttpError;
use serde_json::{Value, json};

use crate::error::ApiError;

pub const MAX_MEDIA_BYTES: i64 = 100 * 1024 * 1024;
pub const DEFAULT_LOCAL_ROOT: &str = "./data/media";
pub const KINDS: [&str; 6] = ["image", "video", "audio", "document", "archive", "other"];

/// mime -> kind allowlist (Node MEDIA_ALLOWED_MIME).
pub fn kind_of_mime(mime: &str) -> Option<&'static str> {
    Some(match mime.trim().to_ascii_lowercase().as_str() {
        "image/png" | "image/jpeg" | "image/webp" | "image/gif" | "image/svg+xml" => "image",
        "video/mp4" | "video/webm" => "video",
        "audio/mpeg" | "audio/wav" | "audio/x-wav" | "audio/ogg" => "audio",
        "application/pdf" => "document",
        "application/zip" | "application/x-zip-compressed" => "archive",
        "text/plain" | "text/csv" => "other",
        _ => return None,
    })
}

/// kind -> exact MIME types (Node KIND_MIMES).
pub fn kind_mimes(kind: &str) -> Option<&'static [&'static str]> {
    Some(match kind {
        "image" => &[
            "image/png",
            "image/jpeg",
            "image/webp",
            "image/gif",
            "image/svg+xml",
        ],
        "video" => &["video/mp4", "video/webm"],
        "audio" => &["audio/mpeg", "audio/wav", "audio/x-wav", "audio/ogg"],
        "document" => &["application/pdf"],
        "archive" => &["application/zip", "application/x-zip-compressed"],
        "other" => &["text/plain", "text/csv"],
        _ => return None,
    })
}

fn unprocessable(message: String) -> ApiError {
    ApiError(HttpError::new(422, message))
}

fn segment_ok(seg: &str) -> bool {
    let mut bytes = seg.bytes();
    bytes
        .next()
        .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
}

/// Node normalizeFolder: lowercase, <=120, segments
/// `[a-z0-9][a-z0-9_-]*`, no leading/trailing/double slash or `..`.
pub fn normalize_folder(raw: Option<&str>) -> Result<String, ApiError> {
    let folder = raw.unwrap_or("").trim().to_ascii_lowercase();
    if folder.is_empty() {
        return Ok(folder);
    }
    if folder.chars().count() > 120 {
        return Err(unprocessable(
            "Folder must be at most 120 characters.".into(),
        ));
    }
    if folder.starts_with('/')
        || folder.ends_with('/')
        || folder.contains("//")
        || folder.contains("..")
    {
        return Err(unprocessable(
            "Folder must be slash-separated names without leading/trailing slashes or '..'.".into(),
        ));
    }
    for seg in folder.split('/') {
        if !segment_ok(seg) {
            return Err(unprocessable(format!(
                "Folder segment '{seg}' is invalid — use letters, digits, '-' or '_'."
            )));
        }
    }
    Ok(folder)
}

/// Node normalizeTags (array input): <=10, each 1-30
/// `[a-z0-9][a-z0-9_-]*`, lowercased, deduplicated.
pub fn normalize_tags(raw: &[String]) -> Result<Vec<String>, ApiError> {
    let mut tags: Vec<String> = Vec::new();
    for t in raw {
        let tag = t.trim().to_ascii_lowercase();
        if tag.is_empty() {
            continue;
        }
        if tag.chars().count() > 30 || !segment_ok(&tag) {
            return Err(unprocessable(format!(
                "Tag '{tag}' is invalid — 1–30 chars of letters, digits, '-' or '_'."
            )));
        }
        if !tags.contains(&tag) {
            tags.push(tag);
        }
    }
    if tags.len() > 10 {
        return Err(unprocessable("At most 10 tags per file.".into()));
    }
    Ok(tags)
}

/// Node normalizeFilename: separators/control/quotes -> `_`,
/// leading dots stripped, 255 chars, empty = 422.
pub fn normalize_filename(raw: &str) -> Result<String, ApiError> {
    let replaced: String = raw
        .trim()
        .chars()
        .map(|c| {
            if matches!(c, '/' | '\\' | '<' | '>' | ':' | '"' | '|' | '?' | '*')
                || (c as u32) < 0x20
                || c as u32 == 0x7f
            {
                '_'
            } else {
                c
            }
        })
        .collect();
    let name: String = replaced
        .trim_start_matches('.')
        .chars()
        .take(255)
        .collect::<String>()
        .trim()
        .to_string();
    if name.is_empty() {
        return Err(unprocessable("Filename is required.".into()));
    }
    Ok(name)
}

/// Clamped list params (Node clampListParams).
pub struct ListParams {
    pub q: String,
    pub mime_filter: Option<Vec<String>>,
    pub folder: Option<String>,
    pub limit: i64,
    pub offset: i64,
}

pub fn clamp_list(
    q: Option<&str>,
    kind: Option<&str>,
    folder: Option<&str>,
    mime: Option<&str>,
    limit: Option<&str>,
    offset: Option<&str>,
) -> Result<ListParams, ApiError> {
    let mut kind_mime: Option<Vec<String>> = None;
    if let Some(kind) = kind.filter(|k| !k.is_empty()) {
        match kind_mimes(kind) {
            Some(mimes) => kind_mime = Some(mimes.iter().map(|m| m.to_string()).collect()),
            None => {
                return Err(unprocessable(format!(
                    "kind must be one of: {}.",
                    KINDS.join(", ")
                )));
            }
        }
    }
    let mut mimes: Option<Vec<String>> = None;
    if let Some(mime) = mime {
        let list: Vec<String> = mime
            .split(',')
            .map(|m| m.trim().to_ascii_lowercase())
            .filter(|m| !m.is_empty())
            .collect();
        if let Some(bad) = list.iter().find(|m| kind_of_mime(m).is_none()) {
            return Err(unprocessable(format!(
                "mime '{bad}' is not a supported media type."
            )));
        }
        if !list.is_empty() {
            mimes = Some(list);
        }
    }
    let folder = match folder.filter(|f| !f.is_empty()) {
        Some(f) => Some(normalize_folder(Some(f))?),
        None => None,
    };
    // JS: Math.floor(Number(x) ?? default) || default, then clamp.
    let num = |raw: Option<&str>, default: f64| -> i64 {
        let v = raw.and_then(|s| s.parse::<f64>().ok()).unwrap_or(default);
        let floored = v.floor();
        if floored == 0.0 || !floored.is_finite() {
            default as i64
        } else {
            floored as i64
        }
    };
    Ok(ListParams {
        q: q.unwrap_or("").trim().to_string(),
        mime_filter: mimes.or(kind_mime),
        folder,
        limit: num(limit, 50.0).clamp(1, 100),
        offset: num(offset, 0.0).max(0),
    })
}

/// Escape ILIKE wildcards (Node likePattern, ESCAPE '\').
pub fn like_pattern(term: &str) -> String {
    let mut out = String::with_capacity(term.len() + 2);
    out.push('%');
    for c in term.chars() {
        if matches!(c, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('%');
    out
}

/// Node normalizePublicBaseUrl: strip one trailing `/api` + slash.
pub fn normalize_public_base_url(base: &str) -> String {
    let trimmed = base.trim();
    let stripped = trimmed
        .strip_suffix("/api/")
        .or_else(|| trimmed.strip_suffix("/api"))
        .unwrap_or(trimmed);
    stripped.strip_suffix('/').unwrap_or(stripped).to_string()
}

/// Public origin for content URLs ('' = relative), env parity.
pub fn public_base_url() -> String {
    if let Ok(explicit) = std::env::var("MEDIA_PUBLIC_BASE_URL")
        && !explicit.trim().is_empty()
    {
        return normalize_public_base_url(&explicit);
    }
    if let Ok(domain) = std::env::var("SAAS_PRIMARY_DOMAIN")
        && !domain.trim().is_empty()
    {
        return format!("https://api.{}", domain.trim());
    }
    String::new()
}

/// Per-file upload cap (env MEDIA_MAX_BYTES, else 100 MB).
pub fn max_bytes() -> i64 {
    if let Ok(raw) = std::env::var("MEDIA_MAX_BYTES")
        && let Ok(n) = raw.trim().parse::<f64>()
        && n.is_finite()
        && n > 0.0
    {
        return n.floor() as i64;
    }
    MAX_MEDIA_BYTES
}

/// MediaAssetView from a repo row (objectKey never present).
pub fn view_of(row: &Value, public_base: &str) -> Value {
    let id = row["id"].as_str().unwrap_or_default();
    let path = format!("/api/public/media/{id}");
    let byte_size = row["byteSize"]
        .as_str()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);
    json!({
        "id": row["id"],
        "originalFilename": row["originalFilename"],
        "mimeType": row["mimeType"],
        "kind": kind_of_mime(row["mimeType"].as_str().unwrap_or_default())
            .unwrap_or("other"),
        "byteSize": byte_size,
        "checksumSha256": row["checksumSha256"],
        "width": row["width"],
        "height": row["height"],
        "folder": row["folder"],
        "tags": if row["tags"].is_array() { row["tags"].clone() } else { json!([]) },
        "driver": if row["driver"].as_str() == Some("r2") { "r2" } else { "local" },
        "uploadedByUserId": row["uploadedByUserId"],
        "createdAt": row["createdAt"],
        "updatedAt": row["updatedAt"],
        "contentUrl": if public_base.is_empty() {
            path
        } else {
            format!("{public_base}{path}")
        },
    })
}

/// Effective storage settings (Node effectiveSettings): env driver
/// locks, stored path > env path > default. Stored scalars only —
/// secret-adjacent keys never leave the DB (repo select).
pub fn effective_settings(
    stored_driver: Option<&str>,
    stored_path: Option<&str>,
    env_driver: Option<&str>,
    env_path: Option<&str>,
    public_base: &str,
    max: i64,
) -> Value {
    let env_driver = env_driver.map(|d| d.trim().to_ascii_lowercase());
    let driver_ok = |d: Option<&str>| matches!(d, Some("local") | Some("r2"));
    let (driver, driver_source) = if driver_ok(env_driver.as_deref()) {
        (env_driver.clone().unwrap_or_default(), "env")
    } else if driver_ok(stored_driver) {
        (stored_driver.unwrap_or_default().to_string(), "setting")
    } else {
        ("local".to_string(), "setting")
    };
    let stored_path = stored_path.map(str::trim).filter(|p| !p.is_empty());
    let env_path = env_path.map(str::trim).filter(|p| !p.is_empty());
    let (local_path, local_path_source) = match (stored_path, env_path) {
        (Some(p), _) => (p.to_string(), "setting"),
        (None, Some(p)) => (p.to_string(), "env"),
        (None, None) => (DEFAULT_LOCAL_ROOT.to_string(), "default"),
    };
    json!({
        "driver": driver,
        "localPath": local_path,
        "driverSource": driver_source,
        "localPathSource": local_path_source,
        "publicBaseUrl": public_base,
        "maxBytes": max,
    })
}

/// Tenant-media list query (Node listQuery): invalid type/category
/// dropped, page/perPage clamped (default 1/48, max 100).
pub fn tenant_list_query(
    q: Option<&str>,
    kind: Option<&str>,
    category: Option<&str>,
    folder: Option<&str>,
    page: Option<&str>,
    per_page: Option<&str>,
) -> Vec<(String, String)> {
    let mut query: Vec<(String, String)> = Vec::new();
    if let Some(q) = q.map(str::trim).filter(|v| !v.is_empty()) {
        query.push(("q".into(), q.to_string()));
    }
    if let Some(t) = kind.filter(|t| ["image", "video", "audio", "other"].contains(t)) {
        query.push(("type".into(), t.to_string()));
    }
    if let Some(c) = category.filter(|c| ["products", "branding", "inbox", "general"].contains(c)) {
        query.push(("category".into(), c.to_string()));
    }
    if let Some(f) = folder.map(str::trim).filter(|v| !v.is_empty()) {
        query.push(("folder".into(), f.to_string()));
    }
    let num = |raw: Option<&str>, default: i64| -> i64 {
        let v = raw
            .and_then(|s| s.parse::<f64>().ok())
            .map(|v| v.floor() as i64)
            .unwrap_or(default);
        if v == 0 { default } else { v }
    };
    query.push(("page".into(), num(page, 1).max(1).to_string()));
    query.push((
        "perPage".into(),
        num(per_page, 48).clamp(1, 100).to_string(),
    ));
    query
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn folders() {
        assert_eq!(normalize_folder(Some(" Blog/2026 ")).unwrap(), "blog/2026");
        assert_eq!(normalize_folder(None).unwrap(), "");
        assert!(normalize_folder(Some("/a")).is_err());
        assert!(normalize_folder(Some("a//b")).is_err());
        assert!(normalize_folder(Some("-a")).is_err());
    }

    #[test]
    fn tags_and_filename() {
        assert_eq!(
            normalize_tags(&[" Hero ".into(), "hero".into(), "".into()]).unwrap(),
            vec!["hero".to_string()]
        );
        assert!(normalize_tags(&["bad tag!".into()]).is_err());
        assert_eq!(normalize_filename(" ../a/b.png ").unwrap(), "_a_b.png");
        assert!(normalize_filename("...").is_err());
    }

    #[test]
    fn clamp_and_kinds() {
        let p = clamp_list(
            Some(" x "),
            Some("image"),
            None,
            None,
            Some("500"),
            Some("-3"),
        )
        .unwrap();
        assert_eq!(p.q, "x");
        assert_eq!(p.limit, 100);
        assert_eq!(p.offset, 0);
        assert_eq!(p.mime_filter.unwrap().len(), 5);
        assert!(clamp_list(None, Some("bogus"), None, None, None, None).is_err());
        assert!(clamp_list(None, None, None, Some("text/html"), None, None).is_err());
        let p = clamp_list(
            None,
            Some("image"),
            None,
            Some("application/pdf"),
            None,
            None,
        )
        .unwrap();
        assert_eq!(p.mime_filter.unwrap(), vec!["application/pdf".to_string()]);
        assert_eq!(kind_of_mime("IMAGE/PNG"), Some("image"));
        assert_eq!(kind_of_mime("text/html"), None);
    }

    #[test]
    fn settings_and_base() {
        let s = effective_settings(
            Some("r2"),
            Some(" /data "),
            Some("local"),
            Some("/env"),
            "",
            5,
        );
        assert_eq!(s["driver"], "local");
        assert_eq!(s["driverSource"], "env");
        assert_eq!(s["localPath"], "/data");
        assert_eq!(s["localPathSource"], "setting");
        let s = effective_settings(None, None, Some("bogus"), None, "", 5);
        assert_eq!(s["driver"], "local");
        assert_eq!(s["localPath"], DEFAULT_LOCAL_ROOT);
        assert_eq!(
            normalize_public_base_url("https://api.x.bd/api/"),
            "https://api.x.bd"
        );
        assert_eq!(
            normalize_public_base_url("https://api.x.bd/"),
            "https://api.x.bd"
        );
    }

    #[test]
    fn tenant_query_rules() {
        let q = tenant_list_query(
            Some(" hi "),
            Some("bogus"),
            Some("products"),
            None,
            Some("0"),
            Some("500"),
        );
        assert_eq!(
            q,
            vec![
                ("q".into(), "hi".into()),
                ("category".into(), "products".into()),
                ("page".into(), "1".into()),
                ("perPage".into(), "100".into()),
            ]
        );
    }
}
