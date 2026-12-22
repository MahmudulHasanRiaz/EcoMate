//! DTOs + error (Node expense-categories dto/expense-category.dto.ts).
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

/// Create/UpdateExpenseCategoryDto (update = all optional).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpenseCategoryBody {
    #[serde(default, deserialize_with = "de_present")]
    pub name: Option<Option<String>>,
    #[serde(default, deserialize_with = "de_present")]
    pub slug: Option<Option<String>>,
    #[serde(default, deserialize_with = "de_present")]
    pub description: Option<Option<String>>,
    #[serde(default, deserialize_with = "de_present")]
    pub icon: Option<Option<String>>,
    #[serde(default, deserialize_with = "de_present")]
    pub color: Option<Option<String>>,
    #[serde(default, deserialize_with = "de_present")]
    pub is_active: Option<Option<bool>>,
    #[serde(default, deserialize_with = "de_present")]
    pub sort_order: Option<Option<f64>>,
    #[serde(default, deserialize_with = "de_present")]
    pub account_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "de_present")]
    pub expense_kind: Option<Option<String>>,
}

impl ExpenseCategoryBody {
    /// Node update: Object.keys(dto).length === 0 -> 400.
    pub fn is_empty(&self) -> bool {
        self.name.is_none()
            && self.slug.is_none()
            && self.description.is_none()
            && self.icon.is_none()
            && self.color.is_none()
            && self.is_active.is_none()
            && self.sort_order.is_none()
            && self.account_id.is_none()
            && self.expense_kind.is_none()
    }
}

/// Node @Matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).
pub fn valid_slug(s: &str) -> bool {
    !s.is_empty()
        && s.split('-').all(|p| {
            !p.is_empty()
                && p.chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        })
}

/// validator.js isHexColor: #RGB/#RGBA/#RRGGBB/#RRGGBBAA.
pub fn valid_hex_color(s: &str) -> bool {
    let Some(hex) = s.strip_prefix('#') else {
        return false;
    };
    matches!(hex.len(), 3 | 4 | 6 | 8) && hex.chars().all(|c| c.is_ascii_hexdigit())
}

fn check_len(
    field: &str,
    v: &Option<Option<String>>,
    min: Option<usize>,
    max: usize,
) -> Result<(), ApiError> {
    if let Some(Some(s)) = v {
        let n = s.chars().count();
        if let Some(min) = min
            && n < min
        {
            return Err(ApiError::bad(format!(
                "{field} must be longer than or equal to {min} characters"
            )));
        }
        if n > max {
            return Err(ApiError::bad(format!(
                "{field} must be shorter than or equal to {max} characters"
            )));
        }
    }
    Ok(())
}

/// class-validator rules; create requires name+slug, update keeps
/// validators for present non-null values (@IsOptional skips null).
pub fn validate(body: &ExpenseCategoryBody, create: bool) -> Result<(), ApiError> {
    if create {
        if !matches!(&body.name, Some(Some(n)) if !n.is_empty()) {
            return Err(ApiError::bad("name should not be empty"));
        }
        if !matches!(&body.slug, Some(Some(n)) if !n.is_empty()) {
            return Err(ApiError::bad("slug should not be empty"));
        }
    }
    if matches!(&body.name, Some(Some(n)) if n.is_empty()) {
        return Err(ApiError::bad("name should not be empty"));
    }
    if matches!(&body.slug, Some(Some(n)) if n.is_empty()) {
        return Err(ApiError::bad("slug should not be empty"));
    }
    check_len("name", &body.name, Some(1), 100)?;
    check_len("slug", &body.slug, Some(1), 100)?;
    if let Some(Some(slug)) = &body.slug
        && !valid_slug(slug)
    {
        return Err(ApiError::bad(
            "slug must be lowercase alphanumeric with hyphens only",
        ));
    }
    check_len("description", &body.description, None, 500)?;
    check_len("icon", &body.icon, None, 50)?;
    if let Some(Some(color)) = &body.color
        && !valid_hex_color(color)
    {
        return Err(ApiError::bad("color must be a hexadecimal color"));
    }
    if let Some(Some(sort)) = body.sort_order {
        if !sort.is_finite() {
            return Err(ApiError::bad(
                "sortOrder must be a number conforming to the specified constraints",
            ));
        }
        if sort < 0.0 {
            return Err(ApiError::bad("sortOrder must not be less than 0"));
        }
    }
    if let Some(Some(kind)) = &body.expense_kind
        && !matches!(kind.as_str(), "fixed" | "variable" | "unclassified")
    {
        return Err(ApiError::bad(
            "expenseKind must be one of the following values: fixed, variable, unclassified",
        ));
    }
    Ok(())
}

/// "sortOrder" assumed INTEGER (Prisma Int); PG rounds JS numbers.
pub fn sort_to_i32(v: f64) -> i32 {
    v.round().clamp(i32::MIN as f64, i32::MAX as f64) as i32
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn slug_and_color() {
        assert!(valid_slug("office-supplies2"));
        assert!(!valid_slug("-office"));
        assert!(!valid_slug("office--supplies"));
        assert!(!valid_slug("Office"));
        assert!(valid_hex_color("#fff"));
        assert!(valid_hex_color("#FFAA00"));
        assert!(!valid_hex_color("fff"));
        assert!(!valid_hex_color("#ff"));
    }
    #[test]
    fn validate_create_and_update() {
        assert!(validate(&ExpenseCategoryBody::default(), true).is_err());
        assert!(validate(&ExpenseCategoryBody::default(), false).is_ok());
        let bad_kind = ExpenseCategoryBody {
            expense_kind: Some(Some("other".into())),
            ..Default::default()
        };
        assert!(validate(&bad_kind, false).is_err());
        assert!(ExpenseCategoryBody::default().is_empty());
        assert!(!bad_kind.is_empty());
    }
}
