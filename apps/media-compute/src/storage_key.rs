//! Storage-key parsing + delivery decision + MIME map — exact port of
//! `parseStorageKey` / `canServeMediaFile` / `mimeTypeForKey`
//! (`apps/backend/src/storage/storage-keys.ts`), in batch form for
//! sweeps (tenant purge enumeration, retention scans, derivative
//! cleanup) that classify many keys at once.
//!
//! Security note: `can_serve_media_file` is an authorisation decision.
//! It is ported line-for-line, including the sensitive-category staff
//! check and the legacy-window fallthrough, and the adapter only uses
//! the Rust verdict behind the same flag + fallback as everything else
//! in this crate. Single-file delivery keeps the TS path (one key, napi
//! overhead not worth it); this module serves batch classification and
//! is pinned by parity tests against the TS spec cases.

/// Categories that need a signature or owning-tenant staff auth.
pub const SENSITIVE_CATEGORIES: &[&str] = &["courier-settlement", "cvs", "backups"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParsedStorageKey {
    New {
        scope: Scope,
        tenant_id: Option<String>,
        category: String,
        rest: String,
    },
    Legacy {
        legacy_kind: LegacyKind,
        tenant_id: Option<String>,
        rest: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scope {
    Platform,
    Tenant,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LegacyKind {
    TenantPrefixed,
    Flat,
    Private,
    Backup,
}

/// TS UUID_RE: 8-4-4-4-12 hex, case-insensitive, anchored.
pub fn is_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    bytes.iter().enumerate().all(|(i, b)| match i {
        8 | 13 | 18 | 23 => *b == b'-',
        _ => b.is_ascii_hexdigit(),
    })
}

/// Exact port of TS `parseStorageKey`.
pub fn parse_storage_key(key: &str) -> Option<ParsedStorageKey> {
    if key.is_empty() || key.contains('\0') || key.contains('\\') {
        return None;
    }
    let parts: Vec<&str> = key.split('/').filter(|p| !p.is_empty()).collect();
    if parts.is_empty() || parts.iter().any(|p| *p == "." || *p == "..") {
        return None;
    }
    if parts[0] == "tenants" && parts.len() >= 3 {
        if !is_uuid(parts[1]) {
            return None;
        }
        return Some(ParsedStorageKey::New {
            scope: Scope::Tenant,
            tenant_id: Some(parts[1].to_string()),
            category: parts[2].to_string(),
            rest: parts[3..].join("/"),
        });
    }
    if parts[0] == "platform" && parts.len() >= 2 {
        return Some(ParsedStorageKey::New {
            scope: Scope::Platform,
            tenant_id: None,
            category: parts[1].to_string(),
            rest: parts[2..].join("/"),
        });
    }
    if parts[0] == "t" && parts.len() >= 2 && is_uuid(parts[1]) {
        return Some(ParsedStorageKey::Legacy {
            legacy_kind: LegacyKind::TenantPrefixed,
            tenant_id: Some(parts[1].to_string()),
            rest: parts[2..].join("/"),
        });
    }
    if parts[0] == "private-local" || parts[0] == "private-r2" {
        return Some(ParsedStorageKey::Legacy {
            legacy_kind: LegacyKind::Private,
            tenant_id: None,
            rest: parts[1..].join("/"),
        });
    }
    if parts[0] == "backups" {
        return Some(ParsedStorageKey::Legacy {
            legacy_kind: LegacyKind::Backup,
            tenant_id: None,
            rest: parts[1..].join("/"),
        });
    }
    Some(ParsedStorageKey::Legacy {
        legacy_kind: LegacyKind::Flat,
        tenant_id: None,
        rest: key.to_string(),
    })
}

#[derive(Debug, Clone, Default)]
pub struct CanServeInput<'a> {
    pub key: &'a str,
    pub signature_valid: bool,
    pub authed_tenant_id: Option<&'a str>,
    pub is_staff: bool,
    pub legacy_public_uploads_enabled: bool,
}

/// Exact port of TS `canServeMediaFile`. (The TS `requestTenantId`
/// field is accepted there but not consulted in the decision; it is
/// omitted here rather than carried as a dead parameter.)
pub fn can_serve_media_file(input: &CanServeInput) -> bool {
    let Some(parsed) = parse_storage_key(input.key) else {
        return false;
    };
    if input.signature_valid {
        return true;
    }
    match parsed {
        ParsedStorageKey::New {
            scope: Scope::Platform,
            ..
        } => true,
        ParsedStorageKey::New {
            scope: Scope::Tenant,
            tenant_id,
            category,
            ..
        } => {
            if SENSITIVE_CATEGORIES.contains(&category.as_str()) {
                return input.is_staff
                    && matches!(
                        (input.authed_tenant_id, tenant_id.as_deref()),
                        (Some(authed), Some(owner))
                            if !authed.is_empty()
                                && authed.to_lowercase() == owner.to_lowercase()
                    );
            }
            true
        }
        ParsedStorageKey::Legacy { .. } => input.legacy_public_uploads_enabled,
    }
}

/// Exact port of TS `mimeTypeForKey` (same extension map).
pub fn mime_type_for_key(key: &str) -> &'static str {
    let Some(idx) = key.rfind('.') else {
        return "application/octet-stream";
    };
    match key[idx..].to_lowercase().as_str() {
        ".jpg" | ".jpeg" => "image/jpeg",
        ".png" => "image/png",
        ".gif" => "image/gif",
        ".webp" => "image/webp",
        ".svg" => "image/svg+xml",
        ".avif" => "image/avif",
        ".heic" => "image/heic",
        ".heif" => "image/heif",
        ".bmp" => "image/bmp",
        ".tiff" => "image/tiff",
        ".webm" => "video/webm",
        ".avi" => "video/x-msvideo",
        ".mov" => "video/quicktime",
        ".mkv" => "video/x-matroska",
        ".mp4" => "video/mp4",
        ".mp3" => "audio/mpeg",
        ".pdf" => "application/pdf",
        ".txt" => "text/plain",
        ".html" => "text/html",
        ".csv" => "text/csv",
        ".json" => "application/json",
        ".zip" => "application/zip",
        ".gz" => "application/gzip",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TENANT: &str = "123e4567-e89b-12d3-a456-426614174000";

    #[test]
    fn parse_mirrors_ts() {
        assert_eq!(
            parse_storage_key(&format!("tenants/{TENANT}/products/a/b.jpg")),
            Some(ParsedStorageKey::New {
                scope: Scope::Tenant,
                tenant_id: Some(TENANT.into()),
                category: "products".into(),
                rest: "a/b.jpg".into(),
            })
        );
        assert!(matches!(
            parse_storage_key("platform/branding/logo.png"),
            Some(ParsedStorageKey::New {
                scope: Scope::Platform,
                ..
            })
        ));
        assert!(matches!(
            parse_storage_key(&format!("t/{TENANT}/old.jpg")),
            Some(ParsedStorageKey::Legacy {
                legacy_kind: LegacyKind::TenantPrefixed,
                ..
            })
        ));
        assert!(matches!(
            parse_storage_key("private-r2/backup.zip"),
            Some(ParsedStorageKey::Legacy {
                legacy_kind: LegacyKind::Private,
                ..
            })
        ));
        assert!(matches!(
            parse_storage_key("flat.jpg"),
            Some(ParsedStorageKey::Legacy {
                legacy_kind: LegacyKind::Flat,
                ..
            })
        ));
        // Rejections.
        assert_eq!(parse_storage_key(""), None);
        assert_eq!(parse_storage_key("tenants/not-a-uuid/products/x.jpg"), None);
        assert_eq!(parse_storage_key("a/../b.jpg"), None);
        assert_eq!(parse_storage_key("a\\b.jpg"), None);
    }

    #[test]
    fn can_serve_mirrors_ts() {
        let sensitive = format!("tenants/{TENANT}/courier-settlement/inv.pdf");
        let public = format!("tenants/{TENANT}/products/x.jpg");
        let base = CanServeInput::default();
        // Signature always wins (even sensitive / legacy).
        assert!(can_serve_media_file(&CanServeInput {
            key: &sensitive,
            signature_valid: true,
            ..base.clone()
        }));
        // Sensitive: staff of owning tenant only (case-insensitive).
        assert!(!can_serve_media_file(&CanServeInput {
            key: &sensitive,
            ..base.clone()
        }));
        assert!(can_serve_media_file(&CanServeInput {
            key: &sensitive,
            is_staff: true,
            authed_tenant_id: Some(&TENANT.to_uppercase()),
            ..base.clone()
        }));
        assert!(!can_serve_media_file(&CanServeInput {
            key: &sensitive,
            is_staff: true,
            authed_tenant_id: Some("123e4567-e89b-12d3-a456-426614174999"),
            ..base.clone()
        }));
        // Tenant public category + platform: capability URL model.
        assert!(can_serve_media_file(&CanServeInput {
            key: &public,
            ..base.clone()
        }));
        assert!(can_serve_media_file(&CanServeInput {
            key: "platform/branding/logo.png",
            ..base.clone()
        }));
        // Legacy only inside the migration window.
        assert!(!can_serve_media_file(&CanServeInput {
            key: "flat.jpg",
            ..base.clone()
        }));
        assert!(can_serve_media_file(&CanServeInput {
            key: "flat.jpg",
            legacy_public_uploads_enabled: true,
            ..base
        }));
    }

    #[test]
    fn mime_map_mirrors_ts() {
        assert_eq!(mime_type_for_key("a/b.JPG"), "image/jpeg");
        assert_eq!(mime_type_for_key("a/b.webp"), "image/webp");
        assert_eq!(mime_type_for_key("noext"), "application/octet-stream");
        assert_eq!(
            mime_type_for_key("a.unknownext"),
            "application/octet-stream"
        );
    }
}
