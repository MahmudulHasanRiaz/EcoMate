//! Features pure rules (Node features.controller.ts).

/// kind query: only 'initial' | 'add-on' (Node fails loudly).
pub fn validate_kind(kind: Option<&str>) -> Result<(), &'static str> {
    match kind {
        None | Some("initial") | Some("add-on") => Ok(()),
        Some(_) => Err("kind must be 'initial' or 'add-on'"),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn kind_allowlist() {
        assert!(validate_kind(None).is_ok());
        assert!(validate_kind(Some("add-on")).is_ok());
        assert_eq!(
            validate_kind(Some("bogus")).unwrap_err(),
            "kind must be 'initial' or 'add-on'"
        );
    }
}
