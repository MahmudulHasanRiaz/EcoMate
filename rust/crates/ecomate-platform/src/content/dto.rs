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
    // Node: NFKD + strip diacritics (ascii approx) + slice 120.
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
    out.trim_end_matches('-')
        .chars()
        .take(120)
        .collect::<String>()
        .trim_end_matches('-')
        .to_string()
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

/// Node page clamp: max(1, Number(page) || 1).
pub fn page_of(raw: Option<&str>) -> i64 {
    let n: f64 = raw.and_then(|v| v.parse().ok()).unwrap_or(0.0);
    if n.is_finite() && n >= 1.0 {
        n as i64
    } else {
        1
    }
}

/// Node limit clamp: min(100, max(1, Number(limit) || default)).
pub fn limit_of(raw: Option<&str>, default: i64) -> i64 {
    let n: f64 = raw.and_then(|v| v.parse().ok()).unwrap_or(0.0);
    if n.is_finite() && n >= 1.0 {
        (n as i64).min(100)
    } else {
        default
    }
}

/// LIKE pattern with Node escaping (\\ % _ escaped, ESCAPE '\\').
pub fn like_pattern(term: &str) -> String {
    let mut out = String::from("%");
    for ch in term.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out.push('%');
    out
}

/// Blog effective status (scheduled + publishedAt <= now = published).
/// `published_at`/`now` are ISO wall-time text, lexicographically ordered.
pub fn effective_status(status: &str, published_at: Option<&str>, now: &str) -> String {
    if status != "scheduled" {
        return status.to_string();
    }
    match published_at {
        Some(at) if at <= now => "published".to_string(),
        _ => "scheduled".to_string(),
    }
}

/// Read time minutes from HTML (Node readTimeFromContent, 200 wpm).
pub fn read_time_from_content(html: &str) -> Option<i64> {
    let mut text = String::new();
    let mut in_tag = false;
    for ch in html.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                text.push(' ');
            }
            _ if !in_tag => text.push(ch),
            _ => {}
        }
    }
    let text = text
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'");
    let words = text.split_whitespace().count();
    if words == 0 {
        None
    } else {
        Some(((words as i64) + 199) / 200)
    }
}

/// Landing row key pattern ^[a-zA-Z0-9][a-zA-Z0-9-]*$.
pub fn landing_key_ok(key: &str) -> bool {
    let mut chars = key.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '-')
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod dto_tests {
    use super::*;
    #[test]
    fn paging_and_like() {
        assert_eq!(page_of(None), 1);
        assert_eq!(page_of(Some("3")), 3);
        assert_eq!(page_of(Some("x")), 1);
        assert_eq!(limit_of(Some("500"), 50), 100);
        assert_eq!(limit_of(None, 20), 20);
        assert_eq!(like_pattern("a%b_c"), "%a\\%b\\_c%");
    }
    #[test]
    fn status_and_read_time() {
        assert_eq!(
            effective_status("scheduled", Some("2026-01-01"), "2026-01-02"),
            "published"
        );
        assert_eq!(
            effective_status("scheduled", None, "2026-01-02"),
            "scheduled"
        );
        assert_eq!(read_time_from_content("<p>hello world</p>"), Some(1));
        assert_eq!(read_time_from_content(""), None);
        assert!(landing_key_ok("headlinePart1"));
        assert!(!landing_key_ok("-x"));
    }
}
