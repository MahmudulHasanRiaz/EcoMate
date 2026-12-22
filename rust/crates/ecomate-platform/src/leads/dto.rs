//! Leads pure rules (Node leads.service.ts claim lock, D5).

/// Claim lock window seconds (Node LEAD_CLAIM_TTL_SECONDS).
pub const LEAD_CLAIM_TTL_SECONDS: i64 = 90;

/// A claim is live only while unexpired (Node isLeadClaimActive).
/// Times are unix millis.
pub fn claim_active(claimed_by: Option<&str>, expires_at_ms: Option<i64>, now_ms: i64) -> bool {
    match (claimed_by, expires_at_ms) {
        (Some(_), Some(exp)) => exp > now_ms,
        _ => false,
    }
}

/// Who may claim: unclaimed, expired, or already the caller
/// (re-claim = heartbeat; Node conditional UPDATE semantics).
pub fn claim_allowed(
    claimed_by: Option<&str>,
    expires_at_ms: Option<i64>,
    caller_id: &str,
    now_ms: i64,
) -> bool {
    if !claim_active(claimed_by, expires_at_ms, now_ms) {
        return true;
    }
    claimed_by == Some(caller_id)
}

/// All lead statuses (Node LEAD_STATUSES); invalid filter values
/// are IGNORED by list/export, never an error.
pub const LEAD_STATUSES: [&str; 7] = [
    "NEW",
    "CONTACTED",
    "QUALIFIED",
    "DEMO_SCHEDULED",
    "WON",
    "LOST",
    "CLOSED",
];

/// Statuses a lead can be triaged INTO (NEW is entry-only).
pub const LEAD_TRIAGE_STATUSES: [&str; 6] = [
    "CONTACTED",
    "QUALIFIED",
    "DEMO_SCHEDULED",
    "WON",
    "LOST",
    "CLOSED",
];

/// Triage roles: SUPERADMIN/BILLING/SUPPORT (SUPPORT triages,
/// unlike plan writes; export stays SUPERADMIN/BILLING).
pub const TRIAGE_ROLES: [&str; 3] = ["SUPERADMIN", "BILLING", "SUPPORT"];

/// Classify a lead contact (Node lead-contact.ts): email via a
/// conservative shape check, else phone 7-15 digits with optional
/// leading + after stripping separators. None = invalid.
pub fn classify_contact(raw: &str) -> Option<&'static str> {
    let value = raw.trim();
    if value.is_empty() || value.len() > 254 {
        return None;
    }
    if is_email_shape(value) {
        return Some("email");
    }
    let compact: String = value
        .chars()
        .filter(|c| !matches!(c, ' ' | '-' | '(' | ')' | '.'))
        .collect();
    let digits = compact.strip_prefix('+').unwrap_or(&compact);
    if (7..=15).contains(&digits.len()) && digits.bytes().all(|b| b.is_ascii_digit()) {
        return Some("phone");
    }
    None
}

fn is_email_shape(value: &str) -> bool {
    let Some((local, domain)) = value.split_once('@') else {
        return false;
    };
    !local.is_empty()
        && !domain.contains('@')
        && domain.contains('.')
        && !domain.starts_with('.')
        && !domain.ends_with('.')
        && value.bytes().all(|b| !b.is_ascii_whitespace())
}

/// Escape LIKE/ILIKE wildcards (Node likePattern).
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

/// Page/limit clamps exactly as LeadsService.list (defaults 1/20,
/// limit 1..=100, non-numeric = default).
pub fn clamp_page(page: Option<&str>, limit: Option<&str>) -> (i64, i64) {
    let page = page
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v != 0.0)
        .map_or(1, |v| (v as i64).max(1));
    let limit = limit
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v != 0.0)
        .map_or(20, |v| (v as i64).clamp(1, 100));
    (page, limit)
}

/// CSV cell escape (quote when needed, double inner quotes).
pub fn csv_cell(value: &str) -> String {
    if value.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", value.replace('"', "\"\""))
    } else {
        value.to_string()
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn claim_window() {
        assert!(claim_active(Some("a"), Some(1_000), 999));
        assert!(!claim_active(Some("a"), Some(1_000), 1_000));
        assert!(!claim_active(None, Some(1_000), 0));
        assert!(claim_allowed(Some("a"), Some(1_000), "b", 1_500));
        assert!(!claim_allowed(Some("a"), Some(1_000), "b", 500));
        assert!(claim_allowed(Some("a"), Some(1_000), "a", 500));
    }

    #[test]
    fn contact_classification() {
        assert_eq!(classify_contact("a@b.com"), Some("email"));
        assert_eq!(classify_contact("+880 1712-345678"), Some("phone"));
        assert_eq!(classify_contact("01712345678"), Some("phone"));
        assert_eq!(classify_contact("not a contact"), None);
        assert_eq!(classify_contact("123"), None);
        assert_eq!(classify_contact(""), None);
    }

    #[test]
    fn filters_and_csv() {
        assert_eq!(like_pattern("a%b_c\\d"), "%a\\%b\\_c\\\\d%");
        assert_eq!(clamp_page(None, None), (1, 20));
        assert_eq!(clamp_page(Some("0"), Some("500")), (1, 100));
        assert_eq!(clamp_page(Some("x"), Some("0")), (1, 20));
        assert_eq!(csv_cell("a,b"), "\"a,b\"");
        assert_eq!(csv_cell("plain"), "plain");
    }
}
