//! Message content parsing (Node `inbox-message-content.ts`,
//! `chat-media.ts`): attachments, quick replies, templates,
//! metadata, rich preview labels. Split from rules.rs (size cap).

use serde_json::{Value, json};

use super::errors::InboxRuleError;
use super::rules::{bad, js_len, js_slice};

type RuleResult<T> = Result<T, InboxRuleError>;

// ── Message content (inbox-message-content.ts) ──────────────────────

const MAX_URL: usize = 2000;

fn as_record(v: &Value) -> Option<&serde_json::Map<String, Value>> {
    v.as_object()
}

fn clean_url(v: Option<&Value>) -> Option<String> {
    let url = js_slice(v?.as_str()?.trim(), MAX_URL);
    let lower = url.to_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://") || url.starts_with('/')) {
        return None;
    }
    if url.is_empty() { None } else { Some(url) }
}

fn str_field<'a>(m: &'a serde_json::Map<String, Value>, key: &str) -> Option<&'a str> {
    m.get(key).and_then(Value::as_str)
}

fn trimmed_slice(v: Option<&str>, n: usize) -> Option<String> {
    let s = js_slice(v?.trim(), n);
    if s.is_empty() { None } else { Some(s) }
}

/// Chat-media caps (chat-media.ts): bytes per kind.
fn media_max_bytes(kind: &str) -> Option<u64> {
    match kind {
        "image" | "voice" => Some(5 * 1024 * 1024),
        "video" => Some(10 * 1024 * 1024),
        "file" => Some(16 * 1024 * 1024),
        "sticker" => Some(1024 * 1024),
        _ => None,
    }
}

fn media_too_large_message(kind: &str) -> &'static str {
    match kind {
        "video" => {
            "That video is too large for live chat (max 10 MB and 60 seconds). Please send a shorter clip, or message us on Messenger or WhatsApp instead."
        }
        "voice" => {
            "That voice message is too large for live chat (max 5 MB). Please record a shorter message (up to 2 minutes)."
        }
        "file" => "That file is too large for live chat (max 16 MB). Please send a smaller file.",
        "sticker" => "That sticker is too large for live chat (max 1 MB).",
        _ => "That photo is too large for live chat (max 5 MB). Please send a smaller photo.",
    }
}

/// Per-kind MIME allow-list (chat-media.ts).
fn mime_allowed(kind: &str, mime: &str) -> bool {
    let list: &[&str] = match kind {
        "image" => &[
            "image/jpeg",
            "image/png",
            "image/webp",
            "image/gif",
            "image/avif",
        ],
        "video" => &["video/mp4", "video/webm", "video/quicktime"],
        "voice" => &[
            "audio/webm",
            "audio/ogg",
            "audio/mp4",
            "audio/mpeg",
            "audio/wav",
            "audio/x-m4a",
        ],
        "file" => &[
            "application/pdf",
            "application/msword",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            "application/vnd.ms-excel",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "application/vnd.ms-powerpoint",
            "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            "text/plain",
            "text/csv",
        ],
        "sticker" => &["image/webp", "image/png"],
        _ => &[],
    };
    list.contains(&mime)
}

const UNSUPPORTED_TYPE_MESSAGE: &str = "Only photos (JPG, PNG, WebP, GIF, AVIF), short videos (MP4, WebM, up to 10 MB / 60 seconds), voice messages, documents (PDF, Word, Excel, PowerPoint, TXT, CSV, up to 16 MB) and stickers (WebP/PNG, up to 1 MB) are allowed in live chat.";

/// Node `parseAttachment`: validate + normalise a client attachment.
/// `None` when absent (no kind and no url).
pub fn parse_attachment(raw: Option<&Value>) -> RuleResult<Option<Value>> {
    let Some(v) = raw.and_then(as_record) else {
        return Ok(None);
    };
    let kind_raw = str_field(v, "kind");
    if kind_raw.is_none() && v.get("url").is_none() {
        return Ok(None);
    }
    // Legacy WhatsApp plural normalises to the one internal kind.
    let kind = match kind_raw {
        Some("contacts") => "contact",
        Some(k) => k,
        None => "",
    };
    if ![
        "image", "video", "voice", "file", "sticker", "location", "contact",
    ]
    .contains(&kind)
    {
        return Err(bad(
            "attachment.kind must be image, video, voice, file, sticker, location or contact",
        ));
    }
    let name = trimmed_slice(str_field(v, "name"), 160);
    if kind == "location" {
        let lat = v.get("latitude").and_then(Value::as_f64);
        let lng = v.get("longitude").and_then(Value::as_f64);
        match (lat, lng) {
            (Some(lat), Some(lng))
                if lat.is_finite()
                    && (-90.0..=90.0).contains(&lat)
                    && lng.is_finite()
                    && (-180.0..=180.0).contains(&lng) =>
            {
                return Ok(Some(json!({
                    "kind": kind, "latitude": lat, "longitude": lng,
                    "name": name,
                    "address": trimmed_slice(str_field(v, "address"), 300),
                })));
            }
            _ => {
                return Err(bad(
                    "attachment.latitude/longitude must be valid coordinates",
                ));
            }
        }
    }
    if kind == "contact" {
        return parse_contact_attachment(v, name).map(Some);
    }
    let url = clean_url(v.get("url")).ok_or_else(|| bad("attachment.url is required"))?;
    let mime = str_field(v, "mimeType").map(|m| js_slice(m, 120));
    if let Some(m) = &mime
        && !mime_allowed(kind, m)
    {
        return Err(bad(UNSUPPORTED_TYPE_MESSAGE));
    }
    let size_bytes = v
        .get("sizeBytes")
        .and_then(Value::as_f64)
        .filter(|n| *n > 0.0)
        .map(|n| n.floor() as u64);
    if let (Some(size), Some(max)) = (size_bytes, media_max_bytes(kind))
        && size > max
    {
        return Err(bad(media_too_large_message(kind)));
    }
    let duration = v
        .get("durationSeconds")
        .and_then(Value::as_f64)
        .filter(|n| *n > 0.0)
        .map(|n| n.floor() as u64);
    let max_seconds = match kind {
        "video" => Some(60),
        "voice" => Some(120),
        _ => None,
    };
    if let (Some(d), Some(max)) = (duration, max_seconds)
        && d > max
    {
        return Err(bad(if kind == "video" {
            "Videos in live chat must be 60 seconds or shorter. Please send a shorter clip, or message us on Messenger or WhatsApp instead."
        } else {
            "Voice messages in live chat must be 2 minutes or shorter. Please record a shorter message."
        }));
    }
    let status = match str_field(v, "status") {
        Some(s @ ("expired" | "blocked" | "ok")) => Some(s),
        _ => None,
    };
    Ok(Some(json!({
        "kind": kind, "url": url, "mimeType": mime,
        "sizeBytes": size_bytes, "durationSeconds": duration,
        "name": name,
        "mediaId": trimmed_slice(str_field(v, "mediaId"), 100),
        "status": status,
    })))
}

fn parse_contact_attachment(
    v: &serde_json::Map<String, Value>,
    name: Option<String>,
) -> RuleResult<Value> {
    let empty = serde_json::Map::new();
    let c = v.get("contact").and_then(as_record).unwrap_or(&empty);
    let wa = v
        .get("contacts")
        .and_then(Value::as_array)
        .and_then(|a| a.first())
        .and_then(as_record)
        .unwrap_or(&empty);
    let wa_name = wa.get("name").and_then(as_record).unwrap_or(&empty);
    let wa_phone = wa
        .get("phones")
        .and_then(Value::as_array)
        .and_then(|a| a.first())
        .and_then(as_record)
        .unwrap_or(&empty);
    let wa_email = wa
        .get("emails")
        .and_then(Value::as_array)
        .and_then(|a| a.first())
        .and_then(as_record)
        .unwrap_or(&empty);
    let contact_name = [str_field(c, "name"), str_field(wa_name, "formatted_name")]
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|s| !s.is_empty())
        .map(str::to_string)
        .or(name)
        .unwrap_or_default();
    let phone = [
        str_field(c, "phone"),
        str_field(wa_phone, "phone"),
        str_field(wa_phone, "wa_id"),
    ]
    .into_iter()
    .flatten()
    .find(|s| !s.is_empty())
    .map(|s| js_slice(s.trim(), 40))
    .unwrap_or_default();
    if contact_name.is_empty() || phone.is_empty() {
        return Err(bad("attachment.contact needs name and phone"));
    }
    let email = [str_field(c, "email"), str_field(wa_email, "email")]
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|s| !s.is_empty())
        .map(|s| js_slice(s, 200));
    let organization = trimmed_slice(str_field(c, "organization"), 160).or_else(|| {
        wa.get("org")
            .and_then(as_record)
            .and_then(|o| str_field(o, "company"))
            .and_then(|s| trimmed_slice(Some(s), 160))
    });
    let display = js_slice(&contact_name, 160);
    Ok(json!({
        "kind": "contact", "name": display,
        "contact": { "name": display, "phone": phone,
                     "email": email, "organization": organization },
    }))
}

/// Node `parseQuickReplies`: trimmed, deduped, <=13, each <=80.
pub fn parse_quick_replies(raw: Option<&Value>) -> RuleResult<Option<Vec<String>>> {
    let Some(raw) = raw else { return Ok(None) };
    if raw.is_null() {
        return Ok(None);
    }
    let Some(arr) = raw.as_array() else {
        return Err(bad("quickReplies must be an array"));
    };
    let mut out: Vec<String> = Vec::new();
    for item in arr {
        let s = match item {
            Value::String(s) => s.trim().to_string(),
            Value::Null => String::new(),
            other => other.to_string().trim().to_string(),
        };
        if !s.is_empty() && !out.contains(&s) {
            out.push(s);
        }
    }
    if out.is_empty() {
        return Ok(None);
    }
    if out.len() > 13 {
        return Err(bad("At most 13 quick replies"));
    }
    if out.iter().any(|r| js_len(r) > 80) {
        return Err(bad("Each quick reply must be at most 80 characters"));
    }
    Ok(Some(out))
}

/// Node `parseTemplate`: WhatsApp template name/language/parameters.
pub fn parse_template(raw: Option<&Value>) -> RuleResult<Option<Value>> {
    let Some(raw) = raw else { return Ok(None) };
    if raw.is_null() {
        return Ok(None);
    }
    let empty = serde_json::Map::new();
    let v = as_record(raw).unwrap_or(&empty);
    let name = js_slice(str_field(v, "name").unwrap_or("").trim(), 200);
    let language = js_slice(str_field(v, "language").unwrap_or("").trim(), 20);
    if name.is_empty() || language.is_empty() {
        return Err(bad("template needs name and language"));
    }
    let mut out = json!({ "name": name, "language": language });
    if let Some(params) = v.get("parameters") {
        let Some(arr) = params.as_array().filter(|a| a.len() <= 20) else {
            return Err(bad("template.parameters must be at most 20 strings"));
        };
        let values: Vec<String> = arr
            .iter()
            .map(|p| match p {
                Value::String(s) => js_slice(s, 500),
                Value::Null => String::new(),
                other => js_slice(&other.to_string(), 500),
            })
            .collect();
        out["parameters"] = json!(values);
    }
    Ok(Some(out))
}

/// Node `contentMetadata`: only present keys are stored; empty = None.
pub fn content_metadata(
    client_message_id: Option<&str>,
    attachment: Option<&Value>,
    catalog: Option<&Value>,
    quick_replies: Option<&[String]>,
    template: Option<&Value>,
    auto_reply_rule_id: Option<&str>,
) -> Option<Value> {
    let mut m = serde_json::Map::new();
    if let Some(id) = client_message_id.filter(|s| !s.is_empty()) {
        m.insert("clientMessageId".into(), json!(id));
    }
    if let Some(a) = attachment {
        m.insert("attachment".into(), a.clone());
    }
    if let Some(c) = catalog {
        m.insert("catalog".into(), c.clone());
    }
    if let Some(q) = quick_replies.filter(|q| !q.is_empty()) {
        m.insert("quickReplies".into(), json!(q));
    }
    if let Some(t) = template {
        m.insert("template".into(), t.clone());
    }
    if let Some(id) = auto_reply_rule_id.filter(|s| !s.is_empty()) {
        m.insert("autoReplyRuleId".into(), json!(id));
    }
    if m.is_empty() {
        None
    } else {
        Some(Value::Object(m))
    }
}

/// Node `richPreview`: list-row preview text.
pub fn rich_preview(
    body: &str,
    attachment: Option<&Value>,
    catalog_product_count: Option<usize>,
    template: Option<&Value>,
) -> String {
    let body = body.trim();
    let placeholder = [
        "[image]",
        "[video]",
        "[audio]",
        "[voice]",
        "[file]",
        "[sticker]",
    ]
    .contains(&body.to_lowercase().as_str());
    if !body.is_empty() && !placeholder {
        return js_slice(body, 200);
    }
    if let Some(t) = template {
        let name = t.get("name").and_then(Value::as_str).unwrap_or("");
        return js_slice(&format!("Template · {name}"), 200);
    }
    if let Some(a) = attachment {
        let kind = a.get("kind").and_then(Value::as_str).unwrap_or("");
        let name = a.get("name").and_then(Value::as_str);
        return match kind {
            "image" => "Photo".into(),
            "video" => "Video".into(),
            "voice" => "Voice message".into(),
            "file" => js_slice(
                &format!(
                    "Document{}",
                    name.map(|n| format!(" · {n}")).unwrap_or_default()
                ),
                200,
            ),
            "sticker" => "Sticker".into(),
            "location" => js_slice(
                &format!(
                    "Location{}",
                    name.map(|n| format!(" · {n}")).unwrap_or_default()
                ),
                200,
            ),
            _ => {
                let contact = a
                    .get("contact")
                    .and_then(|c| c.get("name"))
                    .and_then(Value::as_str);
                js_slice(
                    &format!(
                        "Contact{}",
                        contact.map(|n| format!(" · {n}")).unwrap_or_default()
                    ),
                    200,
                )
            }
        };
    }
    if let Some(n) = catalog_product_count {
        return format!("Catalog · {n} products");
    }
    String::new()
}
