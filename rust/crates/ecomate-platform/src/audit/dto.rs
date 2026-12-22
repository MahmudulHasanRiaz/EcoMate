//! Audit pure rules (Node audit.controller.ts export).

/// Export format: csv (default) | json, case-insensitive.
pub fn validate_export_format(format: Option<&str>) -> Result<&'static str, &'static str> {
    match format.map(|f| f.to_lowercase()).as_deref() {
        None | Some("csv") => Ok("csv"),
        Some("json") => Ok("json"),
        Some(_) => Err("format must be csv or json"),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn export_format() {
        assert_eq!(validate_export_format(None).unwrap(), "csv");
        assert_eq!(validate_export_format(Some("JSON")).unwrap(), "json");
        assert!(validate_export_format(Some("xml")).is_err());
    }
}
