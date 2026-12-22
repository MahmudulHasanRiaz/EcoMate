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
#[serde(rename_all = "camelCase")]
pub struct TenantDataBody {
    pub tenant_id: Option<String>,
    pub slug: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportChunkBody {
    pub tenant_id: Option<String>,
    pub slug: Option<String>,
    pub table: Option<String>,
    pub cursor: Option<String>,
    pub limit: Option<i64>,
}

pub fn valid_slug(s: &str) -> bool {
    // Node DTO: ^[a-z0-9](?:[a-z0-9-]{1,28}[a-z0-9])$
    let b = s.as_bytes();
    (3..=30).contains(&b.len())
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
        && b.first().is_some_and(|c| *c != b'-')
        && b.last().is_some_and(|c| *c != b'-')
}

pub fn valid_table(s: &str) -> bool {
    !s.is_empty()
        && s.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
        && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

pub fn valid_cursor(s: &str) -> bool {
    // ^\(\d+,\d+\)$
    let inner = s.strip_prefix('(').and_then(|v| v.strip_suffix(')'));
    match inner.and_then(|v| v.split_once(',')) {
        Some((a, b)) => {
            !a.is_empty()
                && !b.is_empty()
                && a.chars().all(|c| c.is_ascii_digit())
                && b.chars().all(|c| c.is_ascii_digit())
        }
        None => false,
    }
}

/// Node tenantTableOrder topo sort: parent before child, alphabetical
/// queue, cycle remainder alphabetical. Pure.
pub fn topo_order(names: &[String], edges: &[(String, String)]) -> Vec<String> {
    use std::collections::{BTreeSet, HashMap};
    let set: BTreeSet<&str> = names.iter().map(String::as_str).collect();
    let mut children: HashMap<&str, BTreeSet<&str>> = HashMap::new();
    let mut indegree: HashMap<&str, usize> = HashMap::new();
    for n in names {
        children.insert(n, BTreeSet::new());
        indegree.insert(n, 0);
    }
    for (child, parent) in edges {
        if !set.contains(child.as_str()) || !set.contains(parent.as_str()) {
            continue;
        }
        if children
            .get_mut(parent.as_str())
            .is_some_and(|s| s.insert(child.as_str()))
            && let Some(d) = indegree.get_mut(child.as_str())
        {
            *d += 1;
        }
    }
    let mut queue: BTreeSet<&str> = names
        .iter()
        .map(String::as_str)
        .filter(|n| indegree[n] == 0)
        .collect();
    let mut ordered: Vec<String> = Vec::new();
    while let Some(name) = queue.iter().next().copied() {
        queue.remove(name);
        ordered.push(name.to_string());
        if let Some(kids) = children.get(name) {
            for kid in kids.clone() {
                if let Some(d) = indegree.get_mut(kid) {
                    *d -= 1;
                    if *d == 0 {
                        queue.insert(kid);
                    }
                }
            }
        }
    }
    if ordered.len() < names.len() {
        let mut remaining: Vec<&str> = names
            .iter()
            .map(String::as_str)
            .filter(|n| !ordered.iter().any(|o| o == n))
            .collect();
        remaining.sort();
        ordered.extend(remaining.into_iter().map(str::to_string));
    }
    ordered
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validators_and_topo() {
        assert!(valid_slug("my-shop1"));
        assert!(!valid_slug("-shop"));
        assert!(!valid_slug("ab"));
        assert!(valid_table("OrderItem"));
        assert!(!valid_table("1Bad"));
        assert!(valid_cursor("(0,12)"));
        assert!(!valid_cursor("0,12"));
        let names = vec!["B".into(), "A".into(), "C".into()];
        let edges = vec![("B".into(), "A".into()), ("C".into(), "B".into())];
        assert_eq!(topo_order(&names, &edges), vec!["A", "B", "C"]);
        let cycle = vec![("A".into(), "B".into()), ("B".into(), "A".into())];
        assert_eq!(topo_order(&names, &cycle), vec!["C", "A", "B"]);
    }
}
