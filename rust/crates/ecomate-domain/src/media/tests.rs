//! Golden tests from file-validation.ts / media-folders.ts /
//! upload+images controllers.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use super::model::MediaCategory;
use super::rules::*;

#[test]
fn magic_bytes_table() {
    assert!(validate_magic_bytes(&[0xff, 0xd8, 0xff, 0xe0], "image/jpeg").is_ok());
    assert!(validate_magic_bytes(b"\x89PNG\r\n\x1a\nrest", "image/png").is_ok());
    assert!(validate_magic_bytes(b"GIF89a", "image/gif").is_ok());
    assert!(validate_magic_bytes(b"RIFF\x00\x00\x00\x00WEBP", "image/webp").is_ok());
    assert!(validate_magic_bytes(b"\x00\x00\x00\x18ftypavif", "image/avif").is_ok());
    assert!(validate_magic_bytes(b"\x00\x00\x00\x18ftypheix", "image/heic").is_ok());
    assert!(validate_magic_bytes(b"BMxxxx", "image/bmp").is_ok());
    assert!(validate_magic_bytes(&[0x49, 0x49, 0x2a, 0x00], "image/tiff").is_ok());
    assert!(validate_magic_bytes(b"ID3\x03", "audio/mpeg").is_ok());
    assert!(validate_magic_bytes(b"OggS", "audio/ogg").is_ok());
    // mismatch + unknown fail closed, original mime in message.
    let e = validate_magic_bytes(b"GIF89a", "image/png").unwrap_err();
    assert_eq!(e.to_string(), "Invalid file signature for image/png");
    let e = validate_magic_bytes(b"xxxx", "image/x-unknown").unwrap_err();
    assert_eq!(e.to_string(), "Unsupported media type image/x-unknown");
    // non-media passes untouched; params/case normalized.
    assert!(validate_magic_bytes(b"anything", "application/pdf").is_ok());
    assert!(validate_magic_bytes(&[0xff, 0xd8, 0xff], "IMAGE/JPEG; charset=x").is_ok());
}

#[test]
fn svg_xss_rejected() {
    assert!(validate_magic_bytes(b"<svg xmlns='x'></svg>", "image/svg+xml").is_ok());
    assert!(
        validate_magic_bytes(b"<svg><script>alert(1)</script></svg>", "image/svg+xml").is_err()
    );
    assert!(validate_magic_bytes(b"<svg onload=alert(1)>", "image/svg+xml").is_err());
    assert!(validate_magic_bytes(b"<svg><a href='javascript:x'>", "image/svg+xml").is_err());
    assert!(validate_magic_bytes(b"<html></html>", "image/svg+xml").is_err());
}

#[test]
fn upload_gates_order() {
    assert_eq!(
        validate_upload(b"x", "application/pdf")
            .unwrap_err()
            .to_string(),
        "Only images & videos allowed"
    );
    let big = vec![0xff; super::model::MAX_UPLOAD_BYTES + 1];
    assert_eq!(
        validate_upload(&big, "image/jpeg").unwrap_err().to_string(),
        "File too large"
    );
    assert!(validate_bulk_count(20).is_ok());
    assert_eq!(
        validate_bulk_count(21).unwrap_err().to_string(),
        "Too many files uploaded"
    );
}

#[test]
fn folder_normalization() {
    assert_eq!(normalize_folder(None).unwrap(), "");
    assert_eq!(normalize_folder(Some(" / ")).unwrap(), "");
    assert_eq!(
        normalize_folder(Some("products\\summer sale")).unwrap(),
        "products/summer sale"
    );
    assert_eq!(normalize_folder(Some("/a//b/")).unwrap(), "a/b");
    assert!(normalize_folder(Some("a/b/c/d/e/f")).is_err());
    assert!(normalize_folder(Some("../escape")).is_err());
    assert!(normalize_folder(Some("tenants/x")).is_err());
    assert!(normalize_folder(Some("API/x")).is_err());
    assert!(normalize_folder(Some("bad!name")).is_err());
    assert!(normalize_folder(Some("trailing-")).is_err());
}

#[test]
fn category_resolution() {
    assert_eq!(
        category_of_media(Some("products/x"), &[]),
        MediaCategory::Products
    );
    assert_eq!(
        category_of_media(Some("custom"), &["variant"]),
        MediaCategory::Products
    );
    assert_eq!(
        category_of_media(None, &["storefront"]),
        MediaCategory::Branding
    );
    assert_eq!(
        category_of_media(Some("custom"), &[]),
        MediaCategory::General
    );
}

#[test]
fn resize_validation() {
    let p = validate_resize_params(
        Some("a/b.png"),
        Some("100"),
        None,
        Some("80"),
        Some("cover"),
        None,
    )
    .unwrap();
    assert_eq!(p.width, Some(100));
    // JS parseInt prefix semantics.
    let p = validate_resize_params(Some("a.png"), Some("100px"), None, None, None, None).unwrap();
    assert_eq!(p.width, Some(100));
    assert_eq!(
        validate_resize_params(None, None, None, None, None, None)
            .unwrap_err()
            .to_string(),
        "path parameter is required"
    );
    assert!(validate_resize_params(Some("../x"), None, None, None, None, None).is_err());
    assert!(validate_resize_params(Some("x"), Some("0"), None, None, None, None).is_err());
    assert!(validate_resize_params(Some("x"), None, None, Some("101"), None, None).is_err());
    assert!(validate_resize_params(Some("x"), None, None, None, Some("bogus"), None).is_err());
    assert!(is_not_modified(Some("\"abc\", W/\"def\""), "\"def\""));
    assert!(is_not_modified(Some("*"), "\"x\""));
    assert!(!is_not_modified(Some("\"abc\""), "\"def\""));
    assert!(!is_not_modified(None, "\"def\""));
}
