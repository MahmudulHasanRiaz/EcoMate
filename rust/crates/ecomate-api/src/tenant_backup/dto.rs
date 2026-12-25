//! DTOs + error (Node dto/*.ts).
use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use ecomate_core::error::HttpError;
use ecomate_db::DbError;
use serde_json::Value;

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
    pub fn not_implemented(m: impl Into<String>) -> Self {
        Self(HttpError::new(501, m))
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

use serde::Deserialize;

#[derive(Debug, Default, Deserialize)]
pub struct LockBody {
    pub locked: Option<bool>,
}

/// Node CreateTenantBackupDto: scope required, db_only|db_files.
#[derive(Debug, Default, Deserialize)]
pub struct CreateBody {
    pub scope: Option<String>,
}

/// Node RestoreTenantBackupDto.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreBody {
    pub confirm_slug: Option<String>,
    pub scope: Option<String>,
}

/// Node serialize(): fileKey never leaves the service.
pub fn serialize(row: &Value) -> Value {
    serde_json::json!({
        "id": row["id"], "type": row["type"], "scope": row["scope"],
        "status": row["status"],
        "progress": if row["progress"].is_null() { serde_json::json!(0) } else { row["progress"].clone() },
        "stage": row["stage"], "fileSize": row["fileSize"],
        "dbDumpSize": row["dbDumpSize"], "filesSize": row["filesSize"],
        "checksum": row["checksum"],
        "locked": if row["locked"].is_null() { serde_json::json!(false) } else { row["locked"].clone() },
        "errorMessage": row["errorMessage"], "createdBy": row["createdBy"],
        "expiresAt": row["expiresAt"], "manifest": row["manifest"],
        "createdAt": row["createdAt"], "startedAt": row["startedAt"],
        "completedAt": row["completedAt"],
    })
}

/// base64url without padding (Node Buffer.toString('base64url')).
pub fn base64url(data: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        if chunk.len() > 1 {
            out.push(T[(n >> 6) as usize & 63] as char);
        }
        if chunk.len() > 2 {
            out.push(T[n as usize & 63] as char);
        }
    }
    out
}

/// base64url decode (Node Buffer.from(x, 'base64url')); None on
/// any invalid character/length — ticket verification fails closed.
pub fn base64url_decode(s: &str) -> Option<Vec<u8>> {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(s.trim_end_matches('='))
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn b64url() {
        assert_eq!(base64url(b"hello?"), "aGVsbG8_");
        assert_eq!(base64url(b"f"), "Zg");
        assert_eq!(base64url(b"fo"), "Zm8");
        assert_eq!(base64url(b""), "");
    }
    #[test]
    fn b64url_roundtrip_and_rejects() {
        for raw in [&b"hello?"[..], b"f", b"fo", b"\x00\xff\xfe binary"] {
            assert_eq!(base64url_decode(&base64url(raw)).as_deref(), Some(raw));
        }
        assert_eq!(base64url_decode("not!base64url"), None);
        assert_eq!(base64url_decode("a"), None);
    }
}
