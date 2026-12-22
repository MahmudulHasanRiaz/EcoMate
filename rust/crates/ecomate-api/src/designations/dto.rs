//! DTOs + error (Node designations dto/*.ts).
use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use ecomate_core::error::HttpError;
use ecomate_db::DbError;
use serde::Deserialize;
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
    pub fn forbidden(m: impl Into<String>) -> Self {
        Self(HttpError::forbidden(m))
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

/// Outer None = absent (Node undefined), Some(None) = explicit null,
/// Some(Some(v)) = value. Node strips undefined, binds null.
pub(crate) fn de_present<'de, D, T>(d: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(Some(Option::<T>::deserialize(d)?))
}

/// CreateDesignationDto; Update = PartialType + bare isActive.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesignationBody {
    #[serde(default, deserialize_with = "de_present")]
    pub name: Option<Option<String>>,
    #[serde(default, deserialize_with = "de_present")]
    pub level: Option<Option<f64>>,
    #[serde(default, deserialize_with = "de_present")]
    pub is_active: Option<Option<bool>>,
}

/// Node slug: name.toLowerCase().replace(/\s+/g, '-').
pub fn slugify(name: &str) -> String {
    let lower = name.to_lowercase();
    let mut out = String::with_capacity(lower.len());
    let mut in_ws = false;
    for c in lower.chars() {
        if c.is_whitespace() {
            if !in_ws {
                out.push('-');
            }
            in_ws = true;
        } else {
            out.push(c);
            in_ws = false;
        }
    }
    out
}

/// class-validator: name @IsString @IsNotEmpty (create; update
/// PartialType keeps it for present non-null), level @IsNumber @Min(0).
pub fn validate(body: &DesignationBody, create: bool) -> Result<(), ApiError> {
    match &body.name {
        Some(Some(n)) if n.is_empty() => {
            return Err(ApiError::bad("name should not be empty"));
        }
        Some(None) | None if create => {
            return Err(ApiError::bad("name should not be empty"));
        }
        _ => {}
    }
    if let Some(Some(level)) = body.level {
        if !level.is_finite() {
            return Err(ApiError::bad(
                "level must be a number conforming to the specified constraints",
            ));
        }
        if level < 0.0 {
            return Err(ApiError::bad("level must not be less than 0"));
        }
    }
    Ok(())
}

/// level column is INTEGER (schema/designation.ts); Node binds the JS
/// number and PG assignment-casts (rounds). Mirror that.
pub fn level_to_i32(level: f64) -> i32 {
    level.round().clamp(i32::MIN as f64, i32::MAX as f64) as i32
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn slugify_and_level() {
        assert_eq!(slugify("Senior  Manager"), "senior-manager");
        assert_eq!(level_to_i32(1.5), 2);
        assert_eq!(level_to_i32(0.0), 0);
    }
    #[test]
    fn validate_rules() {
        assert!(validate(&DesignationBody::default(), true).is_err());
        assert!(validate(&DesignationBody::default(), false).is_ok());
        let neg = DesignationBody {
            name: Some(Some("X".into())),
            level: Some(Some(-1.0)),
            ..Default::default()
        };
        assert!(validate(&neg, true).is_err());
        let null_level = DesignationBody {
            level: Some(None),
            ..Default::default()
        };
        // IsOptional skips null; NULL bind fails at DB as in Node.
        assert!(validate(&null_level, false).is_ok());
    }
}
