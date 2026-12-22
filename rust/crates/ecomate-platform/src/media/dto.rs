//! Media pure rules: folder path shape (platform media library).

/// Folder path: segments [a-z0-9-_], depth <= 5, no traversal.
pub fn folder_path_ok(path: &str) -> bool {
    let p = path.trim_matches('/');
    if p.is_empty() {
        return true;
    }
    let segments: Vec<&str> = p.split('/').collect();
    segments.len() <= 5
        && segments.iter().all(|s| {
            !s.is_empty()
                && *s != ".."
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn folders() {
        assert!(folder_path_ok("blog/2026"));
        assert!(folder_path_ok(""));
        assert!(!folder_path_ok("../etc"));
        assert!(!folder_path_ok("a/b/c/d/e/f"));
    }
}
