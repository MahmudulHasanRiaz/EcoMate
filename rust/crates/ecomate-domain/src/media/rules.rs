//! Pure media rules: magic-byte validation (file-validation.ts
//! verbatim table), upload caps, folder normalization
//! (media-folders.ts), resize param validation + ETag match.

use super::errors::MediaError;
use super::model::{
    MAX_BULK_FILES, MAX_FOLDER_DEPTH, MAX_FOLDER_SEGMENT_LENGTH, MAX_UPLOAD_BYTES, MediaCategory,
    ResizeFit, ResizeParams,
};

type MagicRule = (usize, &'static [&'static [u8]]);

const HEIC_BRANDS: &[&[u8]] = &[
    b"heic", b"heix", b"hevc", b"heim", b"heis", b"hevs", b"hevm",
];

fn magic_rules(mime: &str) -> Option<&'static [MagicRule]> {
    // Each rule: (offset, any-of byte strings). All rules must pass.
    Some(match mime {
        "image/jpeg" => &[(0, &[&[0xff, 0xd8, 0xff]])],
        "image/png" => &[(0, &[&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]])],
        "image/gif" => &[(0, &[b"GIF8"])],
        "image/webp" => &[(0, &[b"RIFF"]), (8, &[b"WEBP"])],
        "image/avif" => &[(4, &[b"ftyp"]), (8, &[b"avif"])],
        "image/heic" | "image/heif" => &[(4, &[b"ftyp"]), (8, HEIC_BRANDS)],
        "image/bmp" => &[(0, &[b"BM"])],
        "image/tiff" => &[(0, &[&[0x49, 0x49, 0x2a, 0x00], &[0x4d, 0x4d, 0x00, 0x2a]])],
        "video/mp4" | "video/quicktime" | "audio/mp4" | "audio/x-m4a" => &[(4, &[b"ftyp"])],
        "video/webm" | "video/x-matroska" | "audio/webm" => &[(0, &[&[0x1a, 0x45, 0xdf, 0xa3]])],
        "video/x-msvideo" => &[(0, &[b"RIFF"])],
        "audio/mpeg" => &[(0, &[b"ID3", &[0xff, 0xfb], &[0xff, 0xf3], &[0xff, 0xf2]])],
        "audio/ogg" => &[(0, &[b"OggS"])],
        "audio/wav" | "audio/x-wav" => &[(0, &[b"RIFF"]), (8, &[b"WAVE"])],
        _ => return None,
    })
}

fn check_bytes(buffer: &[u8], offset: usize, bytes: &[u8]) -> bool {
    buffer.len() >= offset + bytes.len() && &buffer[offset..offset + bytes.len()] == bytes
}

/// Node validateMagicBytes: non-media mime passes untouched;
/// SVG needs <svg root and no script/on*/javascript: (stored
/// XSS); unknown media mime fails closed; signature mismatch
/// rejected. Error messages carry the ORIGINAL mimetype.
pub fn validate_magic_bytes(buffer: &[u8], mimetype: &str) -> Result<(), MediaError> {
    let mime = mimetype
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if !mime.starts_with("image/") && !mime.starts_with("video/") && !mime.starts_with("audio/") {
        return Ok(());
    }
    if mime == "image/svg+xml" {
        let text = String::from_utf8_lossy(&buffer[..buffer.len().min(65536)]);
        let lower = text.to_ascii_lowercase();
        let has_svg = lower
            .match_indices("<svg")
            .any(|(i, _)| lower[i + 4..].starts_with(|c: char| c.is_whitespace() || c == '>'));
        let has_script = lower.contains("<script") || lower.contains("javascript:");
        let has_handler = lower.match_indices(" on").any(|(i, _)| {
            let rest = &lower[i + 3..];
            let name_len = rest
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric())
                .count();
            name_len > 0 && rest[name_len..].trim_start().starts_with('=')
        }) || lower.match_indices("\ton").any(|(i, _)| {
            let rest = &lower[i + 3..];
            let name_len = rest
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric())
                .count();
            name_len > 0 && rest[name_len..].trim_start().starts_with('=')
        });
        if !has_svg || has_script || has_handler {
            return Err(MediaError::InvalidSignature(mimetype.to_string()));
        }
        return Ok(());
    }
    let Some(rules) = magic_rules(&mime) else {
        return Err(MediaError::UnsupportedMediaType(mimetype.to_string()));
    };
    for (offset, any) in rules {
        if !any.iter().any(|b| check_bytes(buffer, *offset, b)) {
            return Err(MediaError::InvalidSignature(mimetype.to_string()));
        }
    }
    Ok(())
}

/// Single-upload gate in Node order: mime family, size, magic.
pub fn validate_upload(buffer: &[u8], mimetype: &str) -> Result<(), MediaError> {
    if !mimetype.starts_with("image/") && !mimetype.starts_with("video/") {
        return Err(MediaError::OnlyImagesVideos);
    }
    if buffer.len() > MAX_UPLOAD_BYTES {
        return Err(MediaError::FileTooLarge);
    }
    validate_magic_bytes(buffer, mimetype)
}

/// Bulk per-file count gate (Node: entry error, batch continues).
pub fn validate_bulk_count(count_so_far_including_this: usize) -> Result<(), MediaError> {
    if count_so_far_including_this > MAX_BULK_FILES {
        return Err(MediaError::TooManyFiles);
    }
    Ok(())
}

const RESERVED_FOLDER_SEGMENTS: [&str; 9] = [
    "t",
    "tenants",
    "uploads",
    "api",
    "derivatives",
    "backups",
    "courier-settlement",
    "private-local",
    "private-r2",
];

fn validate_segment(segment: &str) -> Result<(), MediaError> {
    let valid = !segment.is_empty()
        && segment.chars().count() <= MAX_FOLDER_SEGMENT_LENGTH
        && segment != "."
        && segment != ".."
        && segment == segment.trim()
        && segment
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric())
        && segment
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '_' | '.' | '-'))
        && !segment.ends_with(['.', '-']);
    if valid {
        Ok(())
    } else {
        Err(MediaError::InvalidFolderSegment(segment.to_string()))
    }
}

/// Node normalizeFolder: None/empty/root -> ""; backslashes to
/// slashes; depth/segment/reserved rules; never escapes tenant.
pub fn normalize_folder(value: Option<&str>) -> Result<String, MediaError> {
    let Some(value) = value else {
        return Ok(String::new());
    };
    let raw = value.trim().replace('\\', "/");
    if raw.is_empty() || raw == "/" {
        return Ok(String::new());
    }
    let segments: Vec<&str> = raw.split('/').filter(|s| !s.is_empty()).collect();
    if segments.is_empty() {
        return Ok(String::new());
    }
    if segments.len() > MAX_FOLDER_DEPTH {
        return Err(MediaError::FolderTooDeep(MAX_FOLDER_DEPTH));
    }
    for segment in &segments {
        validate_segment(segment)?;
    }
    if RESERVED_FOLDER_SEGMENTS.contains(&segments[0].to_ascii_lowercase().as_str()) {
        return Err(MediaError::ReservedFolder(segments[0].to_string()));
    }
    Ok(segments.join("/"))
}

/// Category of a media row: built-in folder root, else
/// attachment types, else general (Node categoryOfMedia).
#[must_use]
pub fn category_of_media(folder: Option<&str>, attachment_types: &[&str]) -> MediaCategory {
    let first = folder.unwrap_or("").split('/').next().unwrap_or("");
    match first {
        "products" => return MediaCategory::Products,
        "branding" => return MediaCategory::Branding,
        "inbox" => return MediaCategory::Inbox,
        _ => {}
    }
    for att in attachment_types {
        if matches!(*att, "product" | "combo" | "category" | "variant") {
            return MediaCategory::Products;
        }
        if *att == "storefront" {
            return MediaCategory::Branding;
        }
    }
    MediaCategory::General
}

/// JS parseInt(x, 10): leading integer prefix, NaN when none.
fn parse_int_js(raw: &str) -> Option<i64> {
    let s = raw.trim_start();
    let (sign, digits) = match s.strip_prefix('-') {
        Some(rest) => (-1i64, rest),
        None => (1i64, s.strip_prefix('+').unwrap_or(s)),
    };
    let prefix: String = digits.chars().take_while(char::is_ascii_digit).collect();
    if prefix.is_empty() {
        return None;
    }
    prefix.parse::<i64>().ok().map(|n| sign * n)
}

/// Resize query validation in Node order: path, traversal,
/// width, height, quality 1..=100, fit allowlist, version cap.
pub fn validate_resize_params(
    path: Option<&str>,
    w: Option<&str>,
    h: Option<&str>,
    q: Option<&str>,
    fit: Option<&str>,
    version: Option<&str>,
) -> Result<ResizeParams, MediaError> {
    let path = path
        .filter(|p| !p.is_empty())
        .ok_or(MediaError::PathRequired)?;
    if path.contains("..") {
        return Err(MediaError::InvalidPath);
    }
    let width = match w {
        Some(raw) => Some(
            parse_int_js(raw)
                .filter(|n| *n > 0)
                .ok_or(MediaError::InvalidWidth)?,
        ),
        None => None,
    };
    let height = match h {
        Some(raw) => Some(
            parse_int_js(raw)
                .filter(|n| *n > 0)
                .ok_or(MediaError::InvalidHeight)?,
        ),
        None => None,
    };
    let quality = match q {
        Some(raw) => Some(
            parse_int_js(raw)
                .filter(|n| (1..=100).contains(n))
                .ok_or(MediaError::InvalidQuality)?,
        ),
        None => None,
    };
    let fit = match fit {
        None | Some("") => None,
        Some("cover") => Some(ResizeFit::Cover),
        Some("contain") => Some(ResizeFit::Contain),
        Some("fill") => Some(ResizeFit::Fill),
        Some("inside") => Some(ResizeFit::Inside),
        Some("outside") => Some(ResizeFit::Outside),
        Some(_) => return Err(MediaError::InvalidFit),
    };
    if version.is_some_and(|v| v.chars().count() > 200) {
        return Err(MediaError::InvalidVersion);
    }
    Ok(ResizeParams {
        path: path.to_string(),
        width,
        height,
        quality,
        fit,
        version: version.map(str::to_string),
    })
}

/// If-None-Match match: `*`, exact, or weak W/ form (Node).
#[must_use]
pub fn is_not_modified(if_none_match: Option<&str>, etag: &str) -> bool {
    let Some(value) = if_none_match else {
        return false;
    };
    value
        .split(',')
        .map(str::trim)
        .any(|c| c == "*" || c == etag || c == format!("W/{etag}"))
}
