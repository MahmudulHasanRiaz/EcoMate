//! Tenants request shapes + pure list rules (Node TenantsService.list).

use serde::Deserialize;

/// Node TENANT_STATUSES allowlist (dto/update-tenant-status.dto.ts).
pub const TENANT_STATUSES: [&str; 9] = [
    "PENDING_VERIFICATION",
    "PROVISIONING",
    "TRIAL",
    "ACTIVE",
    "PAST_DUE",
    "PAYMENT_PENDING",
    "SUSPENDED",
    "CANCELLED",
    "DELETED",
];

/// GET /api/tenants query.
#[derive(Debug, Default, Deserialize)]
pub struct TenantListQuery {
    /// Page (string in Node; clamped >= 1).
    pub page: Option<String>,
    /// Limit (clamped 1..=100, default 20).
    pub limit: Option<String>,
    /// Status filter (uppercased, allowlist-validated).
    pub status: Option<String>,
    /// Search over name/slug/ownerEmail.
    pub search: Option<String>,
}

/// Node clamp: `Math.max(1, Number(page) || 1)`.
pub fn clamp_page(raw: Option<&str>) -> i64 {
    raw.and_then(|s| s.parse::<f64>().ok())
        .filter(|n| *n != 0.0 && n.is_finite())
        .map(|n| (n as i64).max(1))
        .unwrap_or(1)
}

/// Node clamp: `Math.min(100, Math.max(1, Number(limit) || 20))`.
pub fn clamp_limit(raw: Option<&str>) -> i64 {
    raw.and_then(|s| s.parse::<f64>().ok())
        .filter(|n| *n != 0.0 && n.is_finite())
        .map(|n| (n as i64).clamp(1, 100))
        .unwrap_or(20)
}

/// Validate + normalise status filter; Err = Node 400 message.
pub fn normalise_status(raw: Option<&str>) -> Result<Option<String>, &'static str> {
    match raw {
        None | Some("") => Ok(None),
        Some(s) => {
            let up = s.to_uppercase();
            if TENANT_STATUSES.contains(&up.as_str()) {
                Ok(Some(up))
            } else {
                Err("Unknown tenant status")
            }
        }
    }
}

/// Escape LIKE wildcards (Node likePattern).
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

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn clamps_match_node() {
        assert_eq!(clamp_page(None), 1);
        assert_eq!(clamp_page(Some("0")), 1);
        assert_eq!(clamp_page(Some("abc")), 1);
        assert_eq!(clamp_page(Some("3")), 3);
        assert_eq!(clamp_limit(None), 20);
        assert_eq!(clamp_limit(Some("500")), 100);
        assert_eq!(clamp_limit(Some("-2")), 1);
    }

    #[test]
    fn status_allowlist() {
        assert_eq!(normalise_status(Some("trial")).unwrap().unwrap(), "TRIAL");
        assert!(normalise_status(Some("bogus")).is_err());
        assert_eq!(like_pattern("a%b_c"), "%a\\%b\\_c%");
    }
}
