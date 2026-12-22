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

// ---- Upload verification (Node media-validation.ts) ----

/// Verified upload: bytes to store (sanitized for SVG) +
/// dimensions (best-effort, null when unparseable).
pub struct VerifiedMedia {
    pub bytes: Vec<u8>,
    pub width: Option<i64>,
    pub height: Option<i64>,
}

fn unsupported(mime: &str) -> ApiError {
    ApiError(HttpError::new(
        415,
        format!(
            "Unsupported content type '{mime}'. Allowed: PNG, JPEG, WEBP, GIF, SVG, MP4, WebM, MP3, WAV, OGG, PDF, ZIP, plain text, CSV."
        ),
    ))
}

fn type_label(mime: &str) -> &'static str {
    match mime {
        "image/png" => "PNG image",
        "image/jpeg" => "JPEG image",
        "image/webp" => "WEBP image",
        "image/gif" => "GIF image",
        "image/svg+xml" => "SVG image",
        "video/mp4" => "MP4 video",
        "video/webm" => "WebM video",
        "audio/mpeg" => "MP3 audio",
        "audio/wav" | "audio/x-wav" => "WAV audio",
        "audio/ogg" => "OGG audio",
        "application/pdf" => "PDF document",
        "application/zip" | "application/x-zip-compressed" => "ZIP archive",
        "text/plain" => "Text file",
        "text/csv" => "CSV file",
        _ => "file",
    }
}

fn bad_signature(mime: &str, expected: &str) -> ApiError {
    ApiError(HttpError::new(
        415,
        format!(
            "File signature does not match {expected} ({}).",
            type_label(mime)
        ),
    ))
}

fn u16le(b: &[u8], off: usize) -> i64 {
    i64::from(b[off]) | (i64::from(b[off + 1]) << 8)
}
fn u16be(b: &[u8], off: usize) -> i64 {
    (i64::from(b[off]) << 8) | i64::from(b[off + 1])
}
fn u32be(b: &[u8], off: usize) -> i64 {
    (i64::from(b[off]) << 24)
        | (i64::from(b[off + 1]) << 16)
        | (i64::from(b[off + 2]) << 8)
        | i64::from(b[off + 3])
}

fn png_dimensions(b: &[u8]) -> Option<(i64, i64)> {
    (b.len() >= 24).then(|| (u32be(b, 16), u32be(b, 20)))
}
fn gif_dimensions(b: &[u8]) -> Option<(i64, i64)> {
    (b.len() >= 10).then(|| (u16le(b, 6), u16le(b, 8)))
}
fn jpeg_dimensions(b: &[u8]) -> Option<(i64, i64)> {
    let mut off = 2usize;
    while off + 9 < b.len() {
        if b[off] != 0xff {
            return None;
        }
        let marker = b[off + 1];
        if marker == 0xd8 || marker == 0x01 || (0xd0..=0xd7).contains(&marker) {
            off += 2;
            continue;
        }
        if marker == 0xda {
            return None;
        }
        let seg_len = u16be(b, off + 2) as usize;
        if seg_len < 2 || off + 2 + seg_len > b.len() {
            return None;
        }
        if (0xc0..=0xcf).contains(&marker) && !matches!(marker, 0xc4 | 0xc8 | 0xcc) {
            return Some((u16be(b, off + 7), u16be(b, off + 5)));
        }
        off += 2 + seg_len;
    }
    None
}
fn webp_dimensions(b: &[u8]) -> Option<(i64, i64)> {
    if b.len() < 30 {
        return None;
    }
    match &b[12..16] {
        b"VP8X" => Some((
            (i64::from(b[24]) | (i64::from(b[25]) << 8) | (i64::from(b[26]) << 16)) + 1,
            (i64::from(b[27]) | (i64::from(b[28]) << 8) | (i64::from(b[29]) << 16)) + 1,
        )),
        b"VP8L" => Some((
            (i64::from(b[21]) | ((i64::from(b[22]) & 0x3f) << 8)) + 1,
            ((i64::from(b[22]) >> 6) | (i64::from(b[23]) << 2) | ((i64::from(b[24]) & 0x0f) << 10))
                + 1,
        )),
        b"VP8 " => {
            if b[23] != 0x9d || b[24] != 0x01 || b[25] != 0x2a {
                return None;
            }
            Some((
                i64::from(b[26]) | ((i64::from(b[27]) & 0x3f) << 8),
                (i64::from(b[27]) >> 6)
                    | (i64::from(b[28]) << 2)
                    | ((i64::from(b[29]) & 0x0f) << 10),
            ))
        }
        _ => None,
    }
}

/// SVG width/height attributes (px) or viewBox 3rd/4th values.
fn svg_dimensions(text: &str) -> Option<(i64, i64)> {
    let lower = text.to_ascii_lowercase();
    let start = lower.find("<svg")?;
    let end = text[start..].find('>')? + start;
    let tag = &text[start..=end];
    let attr = |name: &str| -> Option<i64> {
        let tag_lower = tag.to_ascii_lowercase();
        let at = tag_lower.find(name)?;
        let rest = &tag[at + name.len()..];
        let rest = rest.trim_start().strip_prefix('=')?.trim_start();
        let quote = rest.chars().next().filter(|c| *c == '"' || *c == '\'')?;
        let value = rest[1..].split(quote).next()?;
        let value = value.strip_suffix("px").unwrap_or(value);
        let n: f64 = value.parse().ok()?;
        (n.is_finite() && n > 0.0).then(|| n.round() as i64)
    };
    if let (Some(w), Some(h)) = (attr("width"), attr("height")) {
        return Some((w, h));
    }
    let tag_lower = tag.to_ascii_lowercase();
    let at = tag_lower.find("viewbox")?;
    let rest = tag[at + "viewbox".len()..]
        .trim_start()
        .strip_prefix('=')?
        .trim_start();
    let quote = rest.chars().next().filter(|c| *c == '"' || *c == '\'')?;
    let value = rest[1..].split(quote).next()?;
    let parts: Vec<f64> = value
        .split(|c: char| c.is_whitespace() || c == ',')
        .filter(|p| !p.is_empty())
        .map(|p| p.parse())
        .collect::<Result<_, _>>()
        .ok()?;
    if parts.len() == 4 {
        let (w, h) = (parts[2].round() as i64, parts[3].round() as i64);
        if w > 0 && h > 0 {
            return Some((w, h));
        }
    }
    None
}

/// Strip active content from SVG markup (Node sanitizeSvgText):
/// DOCTYPE (incl. internal subset), <script>, <foreignObject>,
/// on* handlers, javascript:/data:text hrefs. Stored bytes are
/// always the sanitized text.
pub fn sanitize_svg(text: &str) -> String {
    let mut out = strip_doctype(text);
    out = strip_element(&out, "script");
    out = strip_element(&out, "foreignobject");
    out = strip_event_handlers(&out);
    strip_bad_hrefs(&out)
}

fn find_ci(haystack: &str, needle: &str, from: usize) -> Option<usize> {
    let h = haystack.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() || h.len() < n.len() || from > h.len() - n.len() {
        return None;
    }
    (from..=h.len() - n.len()).find(|&i| h[i..i + n.len()].eq_ignore_ascii_case(n))
}

fn strip_doctype(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = find_ci(rest, "<!doctype", 0) {
        out.push_str(&rest[..at]);
        let after = &rest[at..];
        // Internal subset: consume to "]>"; else to first '>'.
        // The pre-subset run excludes '[' and '>' (Node regex).
        let mut end = None;
        let bytes = after.as_bytes();
        let mut i = "<!doctype".len();
        while i < bytes.len() {
            match bytes[i] {
                b'>' => {
                    end = Some(i + 1);
                    break;
                }
                b'[' => {
                    if let Some(close) = after[i..].find("]>") {
                        end = Some(i + close + 2);
                    }
                    break;
                }
                _ => i += 1,
            }
        }
        match end {
            Some(e) => rest = &after[e..],
            None => {
                rest = "";
                break;
            }
        }
    }
    out.push_str(rest);
    out
}

fn strip_element(text: &str, tag: &str) -> String {
    let open = format!("<{tag}");
    let close = format!("</{tag}");
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = find_ci(rest, &open, 0) {
        // Word boundary after the tag name (Node \b).
        let after_name = at + open.len();
        let boundary = rest
            .as_bytes()
            .get(after_name)
            .is_none_or(|b| !(b.is_ascii_alphanumeric() || *b == b'_'));
        if !boundary {
            out.push_str(&rest[..after_name]);
            rest = &rest[after_name..];
            continue;
        }
        out.push_str(&rest[..at]);
        let after = &rest[at..];
        // Self-closing <tag .../> first (Node order), else pair.
        let gt = after.find('>');
        match gt {
            Some(g) if after[..g].trim_end().ends_with('/') => {
                rest = &after[g + 1..];
            }
            _ => match find_ci(after, &close, 0) {
                Some(c) => {
                    let tail = &after[c..];
                    let mut tail = tail[close.len()..].trim_start();
                    if let Some(stripped) = tail.strip_prefix('>') {
                        tail = stripped;
                    } else if let Some(g) = tail.find('>') {
                        tail = &tail[g + 1..];
                    } else {
                        tail = "";
                    }
                    rest = tail;
                }
                None => {
                    // Unclosed element: Node regex leaves it; the
                    // <svg> root check + sandbox CSP still apply.
                    out.push_str(after);
                    rest = "";
                }
            },
        }
    }
    out.push_str(rest);
    out
}

fn strip_event_handlers(text: &str) -> String {
    // Node: \son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+) -> ''
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_whitespace()
            && bytes
                .get(i + 1)
                .is_some_and(|b| b.eq_ignore_ascii_case(&b'o'))
            && bytes
                .get(i + 2)
                .is_some_and(|b| b.eq_ignore_ascii_case(&b'n'))
        {
            let mut j = i + 3;
            let name_start = j;
            while j < bytes.len() && bytes[j].is_ascii_alphabetic() {
                j += 1;
            }
            if j > name_start {
                let mut k = j;
                while k < bytes.len() && bytes[k].is_ascii_whitespace() {
                    k += 1;
                }
                if k < bytes.len() && bytes[k] == b'=' {
                    k += 1;
                    while k < bytes.len() && bytes[k].is_ascii_whitespace() {
                        k += 1;
                    }
                    if k < bytes.len() {
                        let end = if bytes[k] == b'"' || bytes[k] == b'\'' {
                            let quote = bytes[k];
                            let mut e = k + 1;
                            while e < bytes.len() && bytes[e] != quote {
                                e += 1;
                            }
                            (e + 1).min(bytes.len())
                        } else {
                            let mut e = k;
                            while e < bytes.len()
                                && !bytes[e].is_ascii_whitespace()
                                && bytes[e] != b'>'
                            {
                                e += 1;
                            }
                            e
                        };
                        if end > k {
                            i = end;
                            continue;
                        }
                    }
                }
            }
        }
        // Push one UTF-8 char.
        let ch_len = utf8_len(bytes[i]);
        out.push_str(&text[i..(i + ch_len).min(text.len())]);
        i += ch_len;
    }
    out
}

fn utf8_len(first: u8) -> usize {
    if first < 0x80 {
        1
    } else if first >> 5 == 0b110 {
        2
    } else if first >> 4 == 0b1110 {
        3
    } else {
        4
    }
}

fn strip_bad_hrefs(text: &str) -> String {
    // Node: (\s(?:xlink:)?href\s*=\s*["'])\s*(?:javascript:|data:text)[^"']*(["'])
    // -> $1#$2
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    loop {
        let found = [" href", " xlink:href"]
            .iter()
            .filter_map(|needle| find_ci(rest, needle, 0).map(|at| (at, needle.len())))
            .min_by_key(|(at, _)| *at);
        let Some((at, needle_len)) = found else {
            out.push_str(rest);
            break;
        };
        let after = &rest[at + needle_len..];
        let trimmed = after.trim_start();
        let Some(eq) = trimmed.strip_prefix('=') else {
            out.push_str(&rest[..at + needle_len]);
            rest = after;
            continue;
        };
        let eq = eq.trim_start();
        let Some(quote) = eq.chars().next().filter(|c| *c == '"' || *c == '\'') else {
            out.push_str(&rest[..at + needle_len]);
            rest = after;
            continue;
        };
        let value_start = rest.len() - eq.len() + 1;
        let value = &eq[1..];
        let value_trimmed = value.trim_start();
        let bad = find_ci(value_trimmed, "javascript:", 0) == Some(0)
            || find_ci(value_trimmed, "data:text", 0) == Some(0);
        if !bad {
            out.push_str(&rest[..value_start]);
            rest = &rest[value_start..];
            continue;
        }
        let Some(close) = value.find(quote) else {
            out.push_str(rest);
            break;
        };
        out.push_str(&rest[..value_start]);
        out.push('#');
        out.push(quote);
        rest = &value[close + 1..];
    }
    out
}

fn verify_svg(bytes: &[u8]) -> Result<VerifiedMedia, ApiError> {
    let raw = String::from_utf8_lossy(bytes);
    let clean = sanitize_svg(&raw);
    let mut root = clean.trim_start();
    loop {
        if let Some(stripped) = root.strip_prefix("<?xml") {
            match stripped.find("?>") {
                Some(end) => root = stripped[end + 2..].trim_start(),
                None => break,
            }
        } else if let Some(stripped) = root.strip_prefix("<!--") {
            match stripped.find("-->") {
                Some(end) => root = stripped[end + 3..].trim_start(),
                None => break,
            }
        } else {
            break;
        }
    }
    if !root.starts_with("<svg") {
        return Err(ApiError(HttpError::new(
            415,
            "File does not look like SVG markup.",
        )));
    }
    let dims = svg_dimensions(&clean);
    Ok(VerifiedMedia {
        bytes: clean.into_bytes(),
        width: dims.map(|d| d.0),
        height: dims.map(|d| d.1),
    })
}

fn verify_text(bytes: &[u8], mime: &str) -> Result<(), ApiError> {
    match std::str::from_utf8(bytes) {
        Ok(text) if text.contains('\0') => Err(ApiError(HttpError::new(
            415,
            format!("File contains NUL bytes; not valid {}.", type_label(mime)),
        ))),
        Ok(_) => Ok(()),
        Err(_) => Err(ApiError(HttpError::new(
            415,
            format!("File is not valid UTF-8 text ({}).", type_label(mime)),
        ))),
    }
}

/// Validate an upload: size cap, allowlisted MIME, magic bytes
/// (Node verifyMediaBytes, messages/statuses exact).
pub fn verify_media_bytes(
    bytes: &[u8],
    declared_mime: &str,
    max_bytes: i64,
) -> Result<VerifiedMedia, ApiError> {
    let mime = declared_mime.trim().to_ascii_lowercase();
    if kind_of_mime(&mime).is_none() {
        return Err(unsupported(declared_mime));
    }
    if bytes.is_empty() {
        return Err(ApiError(HttpError::new(415, "Uploaded file is empty.")));
    }
    if bytes.len() as i64 > max_bytes {
        return Err(ApiError(HttpError::new(
            413,
            format!("Uploaded file exceeds the media library maximum of {max_bytes} bytes."),
        )));
    }
    let plain = |dims: Option<(i64, i64)>| VerifiedMedia {
        bytes: bytes.to_vec(),
        width: dims.map(|d| d.0),
        height: dims.map(|d| d.1),
    };
    let at = |i: usize| bytes.get(i).copied().unwrap_or(0);
    Ok(match mime.as_str() {
        "image/png" => {
            if bytes.get(..8) != Some(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) {
                return Err(bad_signature(&mime, "PNG"));
            }
            plain(png_dimensions(bytes))
        }
        "image/jpeg" => {
            if !(at(0) == 0xff && at(1) == 0xd8 && at(2) == 0xff) {
                return Err(bad_signature(&mime, "JPEG"));
            }
            plain(jpeg_dimensions(bytes))
        }
        "image/webp" => {
            if !(bytes.get(..4) == Some(b"RIFF") && bytes.get(8..12) == Some(b"WEBP")) {
                return Err(bad_signature(&mime, "WEBP"));
            }
            plain(webp_dimensions(bytes))
        }
        "image/gif" => {
            if !(bytes.get(..6) == Some(b"GIF87a") || bytes.get(..6) == Some(b"GIF89a")) {
                return Err(bad_signature(&mime, "GIF"));
            }
            plain(gif_dimensions(bytes))
        }
        "image/svg+xml" => verify_svg(bytes)?,
        "video/mp4" => {
            if bytes.get(4..8) != Some(b"ftyp") {
                return Err(bad_signature(&mime, "MP4 (ftyp box)"));
            }
            plain(None)
        }
        "video/webm" => {
            if bytes.get(..4) != Some(&[0x1a, 0x45, 0xdf, 0xa3]) {
                return Err(bad_signature(&mime, "WebM (EBML header)"));
            }
            plain(None)
        }
        "audio/mpeg" => {
            let id3 = bytes.get(..3) == Some(b"ID3");
            let frame = at(0) == 0xff && (at(1) & 0xe0) == 0xe0;
            if !id3 && !frame {
                return Err(bad_signature(&mime, "MP3 (ID3 or frame sync)"));
            }
            plain(None)
        }
        "audio/wav" | "audio/x-wav" => {
            if !(bytes.get(..4) == Some(b"RIFF") && bytes.get(8..12) == Some(b"WAVE")) {
                return Err(bad_signature(&mime, "WAV (RIFF/WAVE)"));
            }
            plain(None)
        }
        "audio/ogg" => {
            if bytes.get(..4) != Some(b"OggS") {
                return Err(bad_signature(&mime, "OGG (OggS)"));
            }
            plain(None)
        }
        "application/pdf" => {
            if bytes.get(..5) != Some(b"%PDF-") {
                return Err(bad_signature(&mime, "PDF (%PDF-)"));
            }
            plain(None)
        }
        "application/zip" | "application/x-zip-compressed" => {
            if !(at(0) == 0x50 && at(1) == 0x4b && matches!(at(2), 0x03 | 0x05 | 0x07)) {
                return Err(bad_signature(&mime, "ZIP (PK header)"));
            }
            plain(None)
        }
        "text/plain" | "text/csv" => {
            verify_text(bytes, &mime)?;
            plain(None)
        }
        _ => return Err(unsupported(declared_mime)),
    })
}

/// Storage-safe filename segment (Node sanitizeFilename).
pub fn sanitize_filename(raw: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for c in raw.trim().chars() {
        if matches!(c, '/' | '\\' | '<' | '>' | ':' | '"' | '|' | '?' | '*')
            || (c as u32) < 0x20
            || c as u32 == 0x7f
            || c.is_whitespace()
        {
            if !last_dash {
                out.push('-');
                last_dash = true;
            }
        } else {
            out.push(c);
            last_dash = c == '-';
        }
    }
    let out = out.trim_start_matches('.').to_string();
    let out: String = out.chars().take(120).collect();
    out.trim_matches('-').to_string()
}

/// Server-generated object key (Node mediaObjectKey):
/// media/<yyyy>/<mm>/<uuid>-<safe-name>. Never user paths.
pub fn media_object_key(filename: &str) -> String {
    let now = crate::rowjson::wall_now();
    let safe = sanitize_filename(filename);
    let safe = if safe.is_empty() { "file" } else { &safe };
    format!(
        "media/{}/{}/{}-{}",
        &now[0..4],
        &now[5..7],
        crate::rowjson::new_id(),
        safe
    )
}

// ---- SSRF guard (Node media-url-import.ts) ----

/// Private/reserved IP check (Node isPrivateOrReservedIp,
/// incl. CGNAT, TEST-NETs, benchmarking, v4-mapped v6).
pub fn is_private_or_reserved_ip(ip: std::net::IpAddr) -> bool {
    use std::net::IpAddr;
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, _, _] = v4.octets();
            a == 0
                || a == 10
                || a == 127
                || a >= 224
                || (a == 169 && b == 254)
                || (a == 172 && (16..=31).contains(&b))
                || (a == 192 && b == 168)
                || (a == 192 && b == 0)
                || (a == 198 && (b == 18 || b == 19))
                || (a == 198 && b == 51)
                || (a == 203 && b == 0)
                || (a == 100 && (64..=127).contains(&b))
        }
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_private_or_reserved_ip(IpAddr::V4(mapped));
            }
            let seg = v6.segments();
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (seg[0] & 0xffc0) == 0xfe80 // fe80::/10 link-local
                || (seg[0] & 0xfe00) == 0xfc00 // fc00::/7 unique-local
                || (seg[0] == 0x2001 && seg[1] == 0x0db8) // documentation
        }
    }
}

/// Last path segment as filename; stable fallback by mime
/// (Node filenameFromUrl).
pub fn filename_from_url(path: &str, mime: &str) -> String {
    let segment = path.split('/').rfind(|s| !s.is_empty()).unwrap_or("");
    let decoded = percent_decode(segment);
    if decoded.contains('.') && !decoded.is_empty() {
        return decoded;
    }
    let ext = match mime {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "image/svg+xml" => "svg",
        "video/mp4" => "mp4",
        "video/webm" => "webm",
        _ => "bin",
    };
    let stem = if decoded.is_empty() {
        "imported-file"
    } else {
        &decoded
    };
    format!("{stem}.{ext}")
}

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let Ok(n) = u8::from_str_radix(&value[i + 1..i + 3], 16)
        {
            out.push(n);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).to_string()
}
const SHA_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/// SHA-256 (no crypto dep in this crate; same implementation
/// as tenants::config). Returns lowercase hex.
pub fn sha256_hex(data: &[u8]) -> String {
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let bit_len = (data.len() as u64) * 8;
    let mut msg = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in msg.as_chunks::<64>().0 {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let (mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh) =
            (h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7]);
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        for (slot, v) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *slot = slot.wrapping_add(v);
        }
    }
    h.iter().map(|v| format!("{v:08x}")).collect()
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod upload_tests {
    use super::*;

    #[test]
    fn magic_bytes() {
        let png = [
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0,
            0, 0, 2, 0, 0, 0, 3,
        ];
        let v = verify_media_bytes(&png, "image/png", 1000).unwrap();
        assert_eq!((v.width, v.height), (Some(2), Some(3)));
        assert!(verify_media_bytes(b"not a png", "image/png", 1000).is_err());
        assert!(verify_media_bytes(&png, "text/html", 1000).is_err());
        assert!(verify_media_bytes(&[], "image/png", 1000).is_err());
        assert!(verify_media_bytes(&png, "image/png", 4).is_err());
        assert!(verify_media_bytes(b"a,b\n1,2", "text/csv", 1000).is_ok());
        assert!(verify_media_bytes(b"a\0b", "text/plain", 1000).is_err());
    }

    #[test]
    fn svg_sanitized() {
        let svg = br#"<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x "y">]><svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)" width="10" height="20"><script>alert(2)</script><a href="javascript:alert(3)"><rect/></a><foreignObject><div>x</div></foreignObject></svg>"#;
        let v = verify_media_bytes(svg, "image/svg+xml", 100_000).unwrap();
        let stored = String::from_utf8(v.bytes).unwrap();
        assert!(!stored.contains("script"), "{stored}");
        assert!(!stored.contains("onload"), "{stored}");
        assert!(!stored.contains("javascript:"), "{stored}");
        assert!(!stored.contains("DOCTYPE"), "{stored}");
        assert!(!stored.contains("foreignObject"), "{stored}");
        assert_eq!((v.width, v.height), (Some(10), Some(20)));
        assert!(verify_media_bytes(b"<html></html>", "image/svg+xml", 1000).is_err());
    }

    #[test]
    fn ssrf_ip_table() {
        for ip in [
            "127.0.0.1",
            "10.0.0.5",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "224.0.0.1",
            "198.51.100.1",
            "::1",
            "fe80::1",
            "fd00::1",
            "2001:db8::1",
            "::ffff:127.0.0.1",
        ] {
            assert!(
                is_private_or_reserved_ip(ip.parse().unwrap()),
                "{ip} must be private"
            );
        }
        for ip in ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"] {
            assert!(!is_private_or_reserved_ip(ip.parse().unwrap()), "{ip}");
        }
    }

    #[test]
    fn keys_and_names() {
        assert_eq!(sanitize_filename(" ../a b.png "), "a-b.png");
        assert!(media_object_key("x y.png").starts_with("media/"));
        assert_eq!(
            filename_from_url("/a/b/photo.jpg", "image/png"),
            "photo.jpg"
        );
        assert_eq!(filename_from_url("/a/photo", "image/png"), "photo.png");
        assert_eq!(filename_from_url("/", "image/webp"), "imported-file.webp");
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
}
