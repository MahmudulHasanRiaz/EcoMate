//! Signup pure rules (Node signup-slug.ts + signup.service.ts):
//! slug pattern/reserved, token shape, availability reasons.

use ecomate_domain::tenancy::RESERVED_SLUGS;

/// Node normaliseSlug: trim + lowercase.
pub fn normalise_slug(input: &str) -> String {
    input.trim().to_lowercase()
}

/// Slug verdict mirroring Node validateSlug.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SlugVerdict {
    Ok(String),
    InvalidFormat,
    Reserved,
}

/// Node SLUG_PATTERN: 3–30, [a-z0-9] ends, hyphens inside.
pub fn validate_slug(raw: &str) -> SlugVerdict {
    let slug = normalise_slug(raw);
    let bytes = slug.as_bytes();
    let shape_ok = (3..=30).contains(&slug.len())
        && bytes.first().is_some_and(|b| b.is_ascii_alphanumeric())
        && bytes.last().is_some_and(|b| b.is_ascii_alphanumeric())
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'-');
    if !shape_ok {
        return SlugVerdict::InvalidFormat;
    }
    if RESERVED_SLUGS.contains(&slug.as_str()) {
        return SlugVerdict::Reserved;
    }
    SlugVerdict::Ok(slug)
}

/// Node message for a failed slug verdict.
pub fn slug_message(v: &SlugVerdict) -> Option<&'static str> {
    match v {
        SlugVerdict::Ok(_) => None,
        SlugVerdict::InvalidFormat => Some(
            "Slug must be 3–30 characters: lowercase letters, numbers or hyphens, starting and ending with a letter or number.",
        ),
        SlugVerdict::Reserved => Some("This slug is reserved"),
    }
}

/// Verification token shape: 64 hex chars (Node /^[0-9a-f]{64}$/i).
pub fn token_shape_ok(raw: &str) -> bool {
    let t = raw.trim();
    t.len() == 64 && t.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Availability answer for locally-decidable slugs (no DB): Node
/// returns 200 {slug, available:false, reason} for invalid/reserved
/// and for over-long input (>100 chars). None = needs DB taken check.
pub fn local_availability(raw: &str) -> Option<(String, &'static str)> {
    let slug = normalise_slug(raw);
    if raw.len() > 100 {
        return Some((slug, "invalid-format"));
    }
    match validate_slug(raw) {
        SlugVerdict::InvalidFormat => Some((slug, "invalid-format")),
        SlugVerdict::Reserved => Some((slug, "reserved")),
        SlugVerdict::Ok(_) => None,
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn slug_rules() {
        assert_eq!(
            validate_slug(" My-Shop "),
            SlugVerdict::Ok("my-shop".into())
        );
        assert_eq!(validate_slug("ab"), SlugVerdict::InvalidFormat);
        assert_eq!(validate_slug("-abc"), SlugVerdict::InvalidFormat);
        assert_eq!(validate_slug("abc-"), SlugVerdict::InvalidFormat);
        assert_eq!(validate_slug("a_b"), SlugVerdict::InvalidFormat);
        assert_eq!(validate_slug("admin"), SlugVerdict::Reserved);
    }

    #[test]
    fn token_and_local_availability() {
        assert!(token_shape_ok(&"a".repeat(64)));
        assert!(!token_shape_ok("xyz"));
        assert_eq!(
            local_availability("admin"),
            Some(("admin".to_string(), "reserved"))
        );
        assert_eq!(local_availability("good-shop"), None);
    }
}
