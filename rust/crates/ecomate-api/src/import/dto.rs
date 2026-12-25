//! DTOs + error (departments shape) + service context/helpers.
use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use ecomate_core::error::HttpError;
use ecomate_db::{DbError, DbPool, TxFuture, TxOptions, with_tenant};
use serde::Deserialize;
use serde_json::Value;
use sqlx::PgConnection;
use std::sync::Arc;
use uuid::Uuid;

/// Service-layer failure carrying Node's `err.message` text: group /
/// order errors surface it in the summary errors array, dry-run and
/// job failure surface it verbatim. DB errors keep the driver
/// message (Node surfaces the Prisma message the same way).
#[derive(Debug)]
pub(super) struct Fail(pub String);
impl From<DbError> for Fail {
    fn from(e: DbError) -> Self {
        Self(e.to_string())
    }
}
impl From<sqlx::Error> for Fail {
    fn from(e: sqlx::Error) -> Self {
        Self(e.to_string())
    }
}
impl From<String> for Fail {
    fn from(m: String) -> Self {
        Self(m)
    }
}
impl From<&str> for Fail {
    fn from(m: &str) -> Self {
        Self(m.to_string())
    }
}
pub(super) type SResult<T> = Result<T, Fail>;

/// Tenant-scoped service context. Each `run` is one tenant tx,
/// mirroring one Node Prisma call (autocommit granularity): a group
/// failure never poisons earlier groups, and no tx is held open
/// across image downloads.
#[derive(Clone)]
pub(super) struct Ctx {
    pub db: Arc<DbPool>,
    pub tenant: Uuid,
}
impl Ctx {
    pub async fn run<T, F>(&self, f: F) -> SResult<T>
    where
        F: for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, T, Fail>,
    {
        with_tenant(&self.db, self.tenant, TxOptions::default(), f).await
    }
}

/// JS `parseFloat`: leading numeric prefix (sign, digits, dot,
/// exponent), NaN when none. Input here is pre-cleaned by callers
/// exactly like Node (`replace(/[^0-9.-]/g, '')` etc.).
pub(super) fn js_parse_float(s: &str) -> Option<f64> {
    let t = s.trim_start();
    let bytes = t.as_bytes();
    let mut i = 0;
    if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
        i += 1;
    }
    let mut digits = false;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
        digits = true;
    }
    if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
            digits = true;
        }
    }
    if !digits {
        return None;
    }
    if i < bytes.len() && (bytes[i] == b'e' || bytes[i] == b'E') {
        let mut j = i + 1;
        if j < bytes.len() && (bytes[j] == b'+' || bytes[j] == b'-') {
            j += 1;
        }
        let exp_start = j;
        while j < bytes.len() && bytes[j].is_ascii_digit() {
            j += 1;
        }
        if j > exp_start {
            i = j;
        }
    }
    t[..i]
        .parse::<f64>()
        .ok()
        .filter(|n| n.is_finite() || n.is_infinite())
}

/// JS `parseInt(s, 10)`: leading signed integer prefix, NaN when none.
pub(super) fn js_parse_int(s: &str) -> Option<i64> {
    let t = s.trim_start();
    let (sign, rest) = match t.strip_prefix('-') {
        Some(r) => (-1i64, r),
        None => (1i64, t.strip_prefix('+').unwrap_or(t)),
    };
    let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
    if digits.is_empty() {
        return None;
    }
    // JS numbers are f64: huge values saturate rather than fail.
    digits.parse::<f64>().ok().map(|n| (sign as f64 * n) as i64)
}

/// Node import `utils/slugify.ts` verbatim: lowercase, strip
/// `[^\w\s-]`, `[\s_]+` -> `-`, collapse `-`, trim `-`, 200 chars,
/// empty -> `untitled`. (`\w` is ASCII in JS.)
pub(super) fn slugify(text: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    let lowered = text.to_lowercase();
    let kept: String = lowered
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || c.is_whitespace() || *c == '-')
        .collect();
    let mut dashed = String::with_capacity(kept.len());
    let mut in_sep = false;
    for c in kept.chars() {
        if c.is_whitespace() || c == '_' {
            if !in_sep {
                dashed.push('-');
                in_sep = true;
            }
        } else {
            dashed.push(c);
            in_sep = false;
        }
    }
    let mut collapsed = String::with_capacity(dashed.len());
    let mut last_dash = false;
    for c in dashed.chars() {
        if c == '-' {
            if !last_dash {
                collapsed.push(c);
            }
            last_dash = true;
        } else {
            collapsed.push(c);
            last_dash = false;
        }
    }
    let trimmed: String = collapsed.trim_matches('-').chars().take(200).collect();
    if trimmed.is_empty() {
        "untitled".to_string()
    } else {
        trimmed
    }
}

/// Money bind: JS number -> Decimal via its shortest string form
/// (DB numeric(10,2) rounds like Prisma Decimal writes did).
pub(super) fn dec(n: f64) -> rust_decimal::Decimal {
    use std::str::FromStr;
    rust_decimal::Decimal::from_str(&format!("{n}")).unwrap_or_default()
}

#[derive(Debug)]
pub struct ApiError(pub HttpError);
impl From<DbError> for ApiError {
    fn from(_: DbError) -> Self {
        Self(HttpError::internal())
    }
}
#[allow(dead_code)]
impl ApiError {
    pub fn bad(m: impl Into<String>) -> Self {
        Self(HttpError::bad_request(m))
    }
    pub fn not_found(m: impl Into<String>) -> Self {
        Self(HttpError::not_found(m))
    }
    pub fn conflict(m: impl Into<String>) -> Self {
        Self(HttpError::conflict(m))
    }
    pub fn unauthorized(m: impl Into<String>) -> Self {
        Self(HttpError::unauthorized(m))
    }
    pub fn forbidden(m: impl Into<String>) -> Self {
        Self(HttpError::forbidden(m))
    }
    pub fn internal() -> Self {
        Self(HttpError::internal())
    }
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status =
            StatusCode::from_u16(self.0.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let ts = time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_else(|_| "1970-01-01T00:00:00Z".into());
        (status, Json(self.0.body("/", &ts))).into_response()
    }
}
pub type HandlerResult = Result<Json<Value>, ApiError>;

/// Outer None = absent (Node undefined), Some(None) = explicit null,
/// Some(Some(v)) = value. Node strips undefined, binds null.
#[allow(dead_code)]
pub(crate) fn de_present<'de, D, T>(d: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(Some(Option::<T>::deserialize(d)?))
}

/// JS parseInt: leading signed integer, else None (NaN).
/// Empty string is falsy in Node controllers -> default.
#[allow(dead_code)]
pub fn parse_int_js(v: Option<&str>, default: i64) -> Option<i64> {
    let s = match v {
        None | Some("") => return Some(default),
        Some(s) => s.trim_start(),
    };
    let (sign, rest) = match s.strip_prefix('-') {
        Some(r) => (-1i64, r),
        None => (1i64, s.strip_prefix('+').unwrap_or(s)),
    };
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse::<i64>().ok().map(|n| sign * n)
}

// ---- class-validator-shaped checks over a JSON body ----
#[allow(dead_code)]
pub fn field<'a>(b: &'a Value, k: &str) -> Option<&'a Value> {
    b.as_object().and_then(|o| o.get(k))
}
/// Required @IsString field.
#[allow(dead_code)]
pub fn req_string(b: &Value, k: &str) -> Result<String, ApiError> {
    match field(b, k) {
        Some(Value::String(s)) => Ok(s.clone()),
        _ => Err(ApiError::bad(format!("{k} must be a string"))),
    }
}
/// @IsOptional @IsString: absent/null -> None (outer), else string.
/// Returns Some(None) for explicit null is collapsed: callers that
/// must distinguish use `field` directly.
#[allow(dead_code)]
pub fn opt_string(b: &Value, k: &str) -> Result<Option<String>, ApiError> {
    match field(b, k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        _ => Err(ApiError::bad(format!("{k} must be a string"))),
    }
}
#[allow(dead_code)]
pub fn is_uuid(s: &str) -> bool {
    uuid::Uuid::parse_str(s).is_ok()
}
/// JS number formatting for error messages (300 not 300.0).
#[allow(dead_code)]
pub fn js_num(n: f64) -> String {
    if n == n.trunc() && n.abs() < 1e15 {
        format!("{}", n as i64)
    } else {
        let s = format!("{n}");
        s
    }
}

/// One multipart file part (first file part, Node req.file()).
pub struct UploadedFile {
    pub filename: String,
    pub mimetype: String,
    pub content: Vec<u8>,
}

/// Minimal multipart/form-data parser (axum built without the
/// multipart feature): split on the boundary, first part with a
/// filename= disposition wins. No nested multipart, no RFC 5987
/// filename* — named gaps.
pub fn parse_multipart(content_type: &str, body: &[u8]) -> Option<UploadedFile> {
    let boundary = content_type
        .split(';')
        .map(str::trim)
        .find_map(|p| p.strip_prefix("boundary="))?
        .trim_matches('"')
        .to_string();
    if boundary.is_empty() {
        return None;
    }
    let delim = format!("--{boundary}").into_bytes();
    let mut parts: Vec<&[u8]> = Vec::new();
    let mut start = 0usize;
    let mut i = 0usize;
    while i + delim.len() <= body.len() {
        if &body[i..i + delim.len()] == delim.as_slice() {
            parts.push(&body[start..i]);
            i += delim.len();
            start = i;
        } else {
            i += 1;
        }
    }
    parts.push(&body[start..]);
    for part in parts {
        let part = strip_prefix(part, b"\r\n").unwrap_or(part);
        let part = strip_prefix(part, b"\n").unwrap_or(part);
        if part.starts_with(b"--") {
            continue;
        }
        let Some((head, content)) = split_headers(part) else {
            continue;
        };
        let head = String::from_utf8_lossy(head).to_lowercase();
        let Some(filename) = disposition_param(&head, "filename") else {
            continue;
        };
        let mimetype = head
            .lines()
            .find_map(|l| l.trim().strip_prefix("content-type:"))
            .map(|v| v.trim().split(';').next().unwrap_or("").trim().to_string())
            .unwrap_or_default();
        // Trailing CRLF before the next boundary is framing.
        let content = strip_suffix(content, b"\r\n")
            .or_else(|| strip_suffix(content, b"\n"))
            .unwrap_or(content);
        return Some(UploadedFile {
            filename,
            mimetype,
            content: content.to_vec(),
        });
    }
    None
}

fn strip_prefix<'a>(b: &'a [u8], p: &[u8]) -> Option<&'a [u8]> {
    b.strip_prefix(p)
}
fn strip_suffix<'a>(b: &'a [u8], p: &[u8]) -> Option<&'a [u8]> {
    b.strip_suffix(p)
}
fn split_headers(part: &[u8]) -> Option<(&[u8], &[u8])> {
    for sep in [&b"\r\n\r\n"[..], &b"\n\n"[..]] {
        if let Some(pos) = part.windows(sep.len()).position(|w| w == sep) {
            return Some((&part[..pos], &part[pos + sep.len()..]));
        }
    }
    None
}
fn disposition_param(head: &str, key: &str) -> Option<String> {
    let needle = format!("{key}=");
    let rest = &head[head.find(&needle)? + needle.len()..];
    if let Some(quoted) = rest.strip_prefix('"') {
        let end = quoted.find('"')?;
        Some(quoted[..end].to_string())
    } else {
        Some(
            rest.split([';', '\r', '\n'])
                .next()
                .unwrap_or("")
                .trim()
                .to_string(),
        )
    }
}

/// Node estimateCsvRows: newline count - 1, min 1.
pub fn estimate_csv_rows(content: &str) -> i64 {
    let count = content.matches('\n').count() as i64;
    (count - 1).max(1)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    #[test]
    fn multipart_and_estimate() {
        let body = b"--abc\r\nContent-Disposition: form-data; name=\"file\"; filename=\"x.csv\"\r\nContent-Type: text/csv\r\n\r\na,b\n1,2\n\r\n--abc--\r\n";
        let f = parse_multipart("multipart/form-data; boundary=abc", body).unwrap();
        assert_eq!(f.filename, "x.csv");
        assert_eq!(f.mimetype, "text/csv");
        assert_eq!(String::from_utf8(f.content).unwrap(), "a,b\n1,2\n");
        assert_eq!(estimate_csv_rows("a\n1\n2\n"), 2);
        assert_eq!(estimate_csv_rows("a"), 1);
        assert!(parse_multipart("application/json", b"{}").is_none());
    }
    #[test]
    fn js_numbers_and_slugify() {
        assert_eq!(js_parse_float("12.34.56"), Some(12.34));
        assert_eq!(js_parse_float("-.5"), Some(-0.5));
        assert_eq!(js_parse_float("abc"), None);
        assert_eq!(js_parse_int("10pcs"), Some(10));
        assert_eq!(js_parse_int("-3"), Some(-3));
        assert_eq!(slugify("Men's Panjabi (New!)"), "mens-panjabi-new");
        assert_eq!(slugify("a_b  c--d"), "a-b-c-d");
        assert_eq!(slugify("!!!"), "untitled");
        assert_eq!(slugify(""), "");
    }
}
