//! Content pure rules: slug shape shared by blog/case-studies/
//! landing public reads (lowercase hyphen slug, Node convention).

/// Public slug shape: 1–120 chars, [a-z0-9] + inner hyphens.
pub fn slug_shape_ok(slug: &str) -> bool {
    let b = slug.as_bytes();
    !slug.is_empty()
        && slug.len() <= 120
        && b.first()
            .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && b.last()
            .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

/// Slugify a title: lowercase, non-alphanumeric runs to one hyphen.
pub fn slugify(title: &str) -> String {
    let mut out = String::new();
    let mut last_dash = true;
    for ch in title.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash {
            out.push('-');
            last_dash = true;
        }
    }
    out.trim_end_matches('-').to_string()
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn slug_rules() {
        assert!(slug_shape_ok("hello-world-2"));
        assert!(!slug_shape_ok("-hello"));
        assert!(!slug_shape_ok("Hello"));
        assert_eq!(slugify("Hello,  World! 2026"), "hello-world-2026");
    }
}
