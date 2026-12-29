//! Theme/section-builder document (Builder S1, dark/gated).
//!
//! Declarative JSON only: a document names EcoMate-owned section
//! types + variants and typed settings. No merchant JS/CSS/HTML
//! can enter — unknown types, variants, settings or keys are
//! rejected here (server-side allowlist) and never rendered.
//! A4 (Boss 2026-12-29, WooCommerce model): checkout is a pinned
//! template group with full design variants (page + popup);
//! fields, validation, totals and payment logic stay 100%
//! engine-owned — a variant only rearranges/restyles engine
//! regions, it can never add/remove/reorder fields. Checkout is
//! still never a canvas section; cart/account are not section
//! types. A6: blocks are reusable theme blocks (BLOCK_DEFS)
//! accepted by named sections; legacy untyped faq/banner
//! blocks migrate by inference, never break. Page documents (A2):
//! home is the top-level `sections`; product/category/cart
//! compositions live in `pages.<page>.sections`, each carrying
//! exactly one engine main section (`product-main` /
//! `category-main` / `cart-main`) whose logic stays the engine's.
//! Section types declare enabled_on `pages` in the registry.
//!
//! Caps are the speed guarantee (Shopify OS2 evidence: 25
//! sections/50 blocks; EcoMate tightens): 20 sections/page,
//! 12 blocks/section, nesting cap 2 (section -> block; a block
//! may not contain blocks), document <= 64 KiB.
//!
//! Single source (A1): registry data lives in
//! `packages/theme-schema/schema.json`; the tables below are
//! generated (`theme_schema_generated.rs`) together with the
//! admin/storefront TypeScript copies. This Rust validator is
//! the authority on save/publish.

use serde_json::{Map, Value, json};

use super::theme_schema_generated::{
    BLOCK_DEFS, DEFAULT_DOCUMENTS_JSON, LEGACY_BLOCK_TYPES, MAX_BLOCKS, MAX_DOCUMENT_BYTES,
    MAX_SECTIONS, SECTION_DEFS, SUB_PAGE_IDS, TEMPLATE_IDS, TOKEN_KEYS,
};
/// WebsiteSetting key: published document (whole-blob, class B).
pub const THEME_DOCUMENT_KEY: &str = "theme_document";
/// WebsiteSetting key: draft document.
pub const THEME_DOCUMENT_DRAFT_KEY: &str = "theme_document_draft";
/// WebsiteSetting key: JSON array of previous published docs.
pub const THEME_DOCUMENT_REVISIONS_KEY: &str = "theme_document_revisions";

/// One typed setting in a section schema.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum SettingKind {
    /// Plain text, max chars. Markup characters rejected.
    Text(usize),
    /// Boolean toggle.
    Bool,
    /// Integer in [min, max].
    Range(i64, i64),
    /// One of the listed values.
    Enum(&'static [&'static str]),
    /// `#rrggbb` colour token value.
    Color,
    /// Internal path (`/...`) or https URL.
    Href,
    /// Media-library reference / image URL (no script schemes).
    ImageRef,
    /// Product/category reference id (dynamic source, not a copy).
    Ref,
}

/// One section type: allowed variants + typed settings + blocks.
pub struct SectionDef {
    /// Section type name.
    pub kind: &'static str,
    /// Allowed variant names.
    pub variants: &'static [&'static str],
    /// Typed settings allowlist.
    pub settings: &'static [(&'static str, SettingKind)],
    /// Block settings allowlist; empty = blocks not allowed.
    pub block_settings: &'static [(&'static str, SettingKind)],
    /// Usable in a landing composition (S5, same registry).
    pub landing: bool,
    /// A6: reusable theme-block types this section accepts.
    pub accepts_blocks: &'static [&'static str],
    /// enabled_on: pages this type may sit on (empty = pinned
    /// group or landing-only).
    pub pages: &'static [&'static str],
    /// Engine main section: exactly one per page document,
    /// never disableable, logic stays the engine's.
    pub engine: bool,
}

/// Section def by type name.
#[must_use]
pub fn section_def(kind: &str) -> Option<&'static SectionDef> {
    SECTION_DEFS.iter().find(|d| d.kind == kind)
}

/// One reusable theme block (A6, Shopify theme-block model,
/// bounded): one definition, usable in every section that
/// accepts it.
pub struct BlockDef {
    /// Block type name.
    pub kind: &'static str,
    /// Typed settings allowlist.
    pub settings: &'static [(&'static str, SettingKind)],
}

/// Theme-block def by type name.
#[must_use]
pub fn block_def(kind: &str) -> Option<&'static BlockDef> {
    BLOCK_DEFS.iter().find(|d| d.kind == kind)
}

/// Legacy untyped blocks (pre-A6) infer type from the section.
#[must_use]
pub fn legacy_block_type(section_kind: &str) -> Option<&'static str> {
    LEGACY_BLOCK_TYPES
        .iter()
        .find(|(section, _)| *section == section_kind)
        .map(|(_, block)| *block)
}

fn is_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn plain_text_ok(s: &str, max: usize) -> bool {
    s.chars().count() <= max
        && !s.contains(['<', '>', '`'])
        && !s.to_ascii_lowercase().contains("javascript:")
        && !s.chars().any(|c| c.is_control() && c != '\n')
}

fn href_ok(s: &str) -> bool {
    s.len() <= 500
        && (s.starts_with('/') && !s.starts_with("//") || s.starts_with("https://"))
        && !s.contains(['<', '>', '"', '\'', ' ', '\\'])
}

fn image_ref_ok(s: &str) -> bool {
    s.len() <= 1000
        && (s.starts_with('/') || s.starts_with("https://") || !s.contains(':'))
        && !s.contains(['<', '>', '"', '\'', ' ', '\\'])
        && !s.to_ascii_lowercase().starts_with("data:")
}

fn color_ok(s: &str) -> bool {
    s.len() == 7 && s.starts_with('#') && s[1..].bytes().all(|b| b.is_ascii_hexdigit())
}

fn check_setting(path: &str, kind: SettingKind, value: &Value, errors: &mut Vec<String>) {
    let ok = match kind {
        SettingKind::Text(max) => value.as_str().is_some_and(|s| plain_text_ok(s, max)),
        SettingKind::Bool => value.is_boolean(),
        SettingKind::Range(min, max) => value.as_i64().is_some_and(|n| (min..=max).contains(&n)),
        SettingKind::Enum(allowed) => value.as_str().is_some_and(|s| allowed.contains(&s)),
        SettingKind::Color => value.as_str().is_some_and(color_ok),
        SettingKind::Href => value.as_str().is_some_and(href_ok),
        SettingKind::ImageRef => value.as_str().is_some_and(image_ref_ok),
        SettingKind::Ref => value
            .as_str()
            .is_some_and(|s| !s.is_empty() && s.len() <= 128 && !s.contains(['<', '>', ' '])),
    };
    if !ok {
        errors.push(format!("{path}: invalid value"));
    }
}

fn check_settings(
    path: &str,
    defs: &[(&str, SettingKind)],
    settings: &Map<String, Value>,
    errors: &mut Vec<String>,
) {
    for (key, value) in settings {
        match defs.iter().find(|(k, _)| k == key) {
            Some((_, kind)) => check_setting(&format!("{path}.{key}"), *kind, value, errors),
            None => errors.push(format!("{path}.{key}: unknown setting")),
        }
    }
}

/// Where a section sits: a page composition, a landing, or a
/// pinned group (header/footer/product-card).
#[derive(Clone, Copy, PartialEq)]
enum SectionContext<'a> {
    Page(&'a str),
    Landing,
    Group,
}

/// Validate one section object (`{id,type,variant,enabled,
/// settings,blocks?}`) against the registry.
fn check_section(
    path: &str,
    section: &Value,
    context: SectionContext<'_>,
    errors: &mut Vec<String>,
) {
    let Some(obj) = section.as_object() else {
        errors.push(format!("{path}: must be an object"));
        return;
    };
    for key in obj.keys() {
        if !["id", "type", "variant", "enabled", "settings", "blocks"].contains(&key.as_str()) {
            errors.push(format!("{path}.{key}: unknown key"));
        }
    }
    if !obj.get("id").and_then(Value::as_str).is_some_and(is_id) {
        errors.push(format!("{path}.id: invalid id"));
    }
    let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
    // Checkout design lives in the pinned group (A4); it is
    // never a canvas section. Cart/account are not sections.
    if ["cart", "account"].contains(&kind)
        || (kind == "checkout" && context != SectionContext::Group)
    {
        errors.push(format!("{path}.type: {kind} is not a section"));
        return;
    }
    let Some(def) = section_def(kind) else {
        errors.push(format!("{path}.type: unknown section type {kind:?}"));
        return;
    };
    match context {
        SectionContext::Landing => {
            if !def.landing {
                errors.push(format!("{path}.type: {kind} not allowed on landing"));
            }
        }
        SectionContext::Page(page) => {
            if kind == "order-form" {
                errors.push(format!("{path}.type: order-form is landing-only"));
            } else if !def.pages.contains(&page) {
                errors.push(format!("{path}.type: {kind} not allowed on {page} page"));
            }
        }
        SectionContext::Group => {}
    }
    let variant = obj.get("variant").and_then(Value::as_str).unwrap_or("");
    if !def.variants.contains(&variant) {
        errors.push(format!(
            "{path}.variant: unknown variant {variant:?} for {kind}"
        ));
    }
    if let Some(enabled) = obj.get("enabled")
        && !enabled.is_boolean()
    {
        errors.push(format!("{path}.enabled: must be boolean"));
    }
    if def.engine && obj.get("enabled").and_then(Value::as_bool) == Some(false) {
        errors.push(format!("{path}.enabled: {kind} cannot be disabled"));
    }
    match obj.get("settings") {
        None => {}
        Some(Value::Object(settings)) => {
            check_settings(&format!("{path}.settings"), def.settings, settings, errors);
        }
        Some(_) => errors.push(format!("{path}.settings: must be an object")),
    }
    match obj.get("blocks") {
        None => {}
        Some(Value::Array(blocks)) => {
            if def.accepts_blocks.is_empty() {
                errors.push(format!("{path}.blocks: {kind} takes no blocks"));
            }
            if blocks.len() > MAX_BLOCKS {
                errors.push(format!("{path}.blocks: over {MAX_BLOCKS} blocks"));
            }
            for (i, block) in blocks.iter().enumerate() {
                let bp = format!("{path}.blocks[{i}]");
                let Some(bobj) = block.as_object() else {
                    errors.push(format!("{bp}: must be an object"));
                    continue;
                };
                // Nesting cap 2: section -> block, never deeper.
                if bobj.contains_key("blocks") || bobj.contains_key("sections") {
                    errors.push(format!("{bp}: nesting deeper than 2"));
                }
                let settings: Map<String, Value> = bobj
                    .iter()
                    .filter(|(k, _)| k.as_str() != "id" && k.as_str() != "type")
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect();
                // A6: typed block validates against its own def
                // and must be accepted here; legacy untyped
                // blocks infer from the section (migration).
                let resolved = bobj
                    .get("type")
                    .and_then(Value::as_str)
                    .or_else(|| legacy_block_type(kind));
                match resolved {
                    None => errors.push(format!("{bp}.type: block type required")),
                    Some(bt) => match block_def(bt) {
                        None => errors.push(format!("{bp}.type: unknown block type {bt:?}")),
                        Some(_bdef) if !def.accepts_blocks.contains(&bt) => {
                            errors.push(format!("{bp}.type: {bt} not accepted by {kind}"));
                        }
                        Some(bdef) => {
                            check_settings(&bp, bdef.settings, &settings, errors);
                        }
                    },
                }
            }
        }
        Some(_) => errors.push(format!("{path}.blocks: must be an array")),
    }
}

/// Validate one page/landing composition: caps, duplicate ids,
/// at most one order-form, and (sub-pages) exactly one engine
/// main section.
fn check_section_list(
    path: &str,
    sections: Option<&Value>,
    context: SectionContext<'_>,
    errors: &mut Vec<String>,
) {
    let Some(Value::Array(sections)) = sections else {
        errors.push(format!("{path}: must be an array"));
        return;
    };
    if sections.len() > MAX_SECTIONS {
        errors.push(format!("{path}: over {MAX_SECTIONS} sections"));
    }
    let mut ids: Vec<&str> = Vec::new();
    let mut order_forms = 0;
    let mut engine_count = 0;
    let engine_type = match context {
        SectionContext::Page(page) => format!("{page}-main"),
        _ => String::new(),
    };
    for (i, section) in sections.iter().enumerate() {
        check_section(&format!("{path}[{i}]"), section, context, errors);
        if let Some(id) = section.get("id").and_then(Value::as_str) {
            if ids.contains(&id) {
                errors.push(format!("{path}[{i}].id: duplicate id {id:?}"));
            }
            ids.push(id);
        }
        if section.get("type").and_then(Value::as_str) == Some("order-form") {
            order_forms += 1;
        }
        if let SectionContext::Page(page) = context
            && page != "home"
            && section.get("type").and_then(Value::as_str) == Some(engine_type.as_str())
        {
            engine_count += 1;
        }
    }
    if order_forms > 1 {
        errors.push(format!("{path}: at most one order-form"));
    }
    if let SectionContext::Page(page) = context
        && page != "home"
        && engine_count != 1
    {
        errors.push(format!("{path}: exactly one {page}-main section required"));
    }
}

/// WCAG contrast ratio for `#rrggbb` pairs (publish gate: AA).
#[must_use]
pub fn contrast_ratio(fg: &str, bg: &str) -> f64 {
    let lum = |hex: &str| {
        let mut total = 0.0;
        for (i, weight) in [(1usize, 0.2126), (3, 0.7152), (5, 0.0722)] {
            let v = u8::from_str_radix(&hex[i..i + 2], 16).unwrap_or(0) as f64 / 255.0;
            let lin = if v <= 0.03928 {
                v / 12.92
            } else {
                ((v + 0.055) / 1.055).powf(2.4)
            };
            total += weight * lin;
        }
        total
    };
    if !color_ok(fg) || !color_ok(bg) {
        return 0.0;
    }
    let (hi, lo) = {
        let (a, b) = (lum(fg), lum(bg));
        if a >= b { (a, b) } else { (b, a) }
    };
    (hi + 0.05) / (lo + 0.05)
}

/// Validate a whole theme/landing document. Returns every
/// problem found (editor shows them all), never just the first.
pub fn validate_theme_document(doc: &Value) -> Result<(), Vec<String>> {
    let mut errors = Vec::new();
    let serialized = doc.to_string();
    if serialized.len() > MAX_DOCUMENT_BYTES {
        errors.push(format!("document over {MAX_DOCUMENT_BYTES} bytes"));
    }
    let Some(obj) = doc.as_object() else {
        return Err(vec!["document must be an object".into()]);
    };
    for key in obj.keys() {
        if ![
            "schema",
            "docType",
            "templateId",
            "templateVersion",
            "revision",
            "tokens",
            "header",
            "footer",
            "productCard",
            "checkout",
            "sections",
            "pages",
            "publishedAt",
            "publishedBy",
        ]
        .contains(&key.as_str())
        {
            // customJs/customCss/customHtml land here: rejected.
            errors.push(format!("{key}: unknown key"));
        }
    }
    if obj.get("schema").and_then(Value::as_i64) != Some(1) {
        errors.push("schema: must be 1".into());
    }
    let doc_type = obj
        .get("docType")
        .and_then(Value::as_str)
        .unwrap_or("theme");
    if !["theme", "landing"].contains(&doc_type) {
        errors.push("docType: must be theme or landing".into());
    }
    let landing = doc_type == "landing";
    let template = obj.get("templateId").and_then(Value::as_str).unwrap_or("");
    if !TEMPLATE_IDS.contains(&template) {
        errors.push(format!("templateId: unknown template {template:?}"));
    }
    if let Some(v) = obj.get("templateVersion") {
        let ok = v.as_str().is_some_and(|s| {
            s.len() <= 32
                && s.split('.').count() == 3
                && s.split('.')
                    .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
        });
        if !ok {
            errors.push("templateVersion: must be semver".into());
        }
    }
    if let Some(r) = obj.get("revision")
        && r.as_u64().is_none()
    {
        errors.push("revision: must be a non-negative integer".into());
    }
    if let Some(tokens) = obj.get("tokens") {
        match tokens.as_object() {
            Some(map) => {
                check_settings("tokens", TOKEN_KEYS, map, &mut errors);
                if let (Some(text), Some(bg)) = (
                    map.get("text").and_then(Value::as_str),
                    map.get("bg").and_then(Value::as_str),
                ) && contrast_ratio(text, bg) < 4.5
                {
                    errors.push("tokens: text/bg contrast below AA 4.5".into());
                }
            }
            None => errors.push("tokens: must be an object".into()),
        }
    }
    // Pinned groups (theme only; landing has no header/footer).
    for group in ["header", "footer", "productCard", "checkout"] {
        if let Some(section) = obj.get(group) {
            if landing {
                errors.push(format!("{group}: not allowed on landing"));
            }
            let mut with_id = section.clone();
            if let Some(map) = with_id.as_object_mut() {
                map.entry("id").or_insert_with(|| {
                    json!(if group == "productCard" {
                        "product-card"
                    } else {
                        group
                    })
                });
                map.entry("type").or_insert_with(|| {
                    json!(if group == "productCard" {
                        "product-card"
                    } else {
                        group
                    })
                });
            }
            check_section(group, &with_id, SectionContext::Group, &mut errors);
        }
    }
    check_section_list(
        "sections",
        obj.get("sections"),
        if landing {
            SectionContext::Landing
        } else {
            SectionContext::Page("home")
        },
        &mut errors,
    );
    // Page documents (A2): product/category/cart compositions.
    // Absent on pre-A2 documents = template default page docs.
    if let Some(pages) = obj.get("pages") {
        if landing {
            errors.push("pages: not allowed on landing".into());
        }
        match pages.as_object() {
            Some(map) => {
                for (page, page_doc) in map {
                    if !SUB_PAGE_IDS.contains(&page.as_str()) {
                        errors.push(format!("pages.{page}: unknown page"));
                        continue;
                    }
                    match page_doc.as_object() {
                        Some(page_obj) => {
                            for key in page_obj.keys() {
                                if key != "sections" {
                                    errors.push(format!("pages.{page}.{key}: unknown key"));
                                }
                            }
                            check_section_list(
                                &format!("pages.{page}.sections"),
                                page_obj.get("sections"),
                                SectionContext::Page(page),
                                &mut errors,
                            );
                        }
                        None => errors.push(format!("pages.{page}: must be an object")),
                    }
                }
            }
            None => errors.push("pages: must be an object".into()),
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors)
    }
}

/// Default composition for a template (Classic = today's
/// pages, zero visual change; Essential = category grid first).
/// Data is generated from the canonical schema (A1) so the
/// server default can never drift from the editor/storefront.
#[must_use]
pub fn default_theme_document(template_id: &str) -> Value {
    let json = DEFAULT_DOCUMENTS_JSON
        .iter()
        .find(|(id, _)| *id == template_id)
        .or_else(|| {
            DEFAULT_DOCUMENTS_JSON
                .iter()
                .find(|(id, _)| *id == "classic")
        })
        .map(|(_, doc)| *doc)
        .unwrap_or("{}");
    // Generated from schema.json and covered by defaults_validate;
    // a parse failure yields an empty object that validation
    // rejects loudly rather than a silently wrong composition.
    serde_json::from_str(json).unwrap_or_else(|_| json!({}))
}

/// S1 migration: legacy `homepage_sections` rows become
/// product-rail sections in a Classic document (dual-read: the
/// legacy key stays until a document is published).
#[must_use]
pub fn migrate_homepage_sections(legacy: &Value, template_id: &str) -> Value {
    let mut doc = default_theme_document(template_id);
    let Some(rows) = legacy.as_array() else {
        return doc;
    };
    let mut sections = vec![
        json!({ "id": "hero", "type": "hero", "variant": "slideshow",
                "enabled": true, "settings": {} }),
        json!({ "id": "categories", "type": "category",
                "variant": if template_id == "essential" { "grid-icons" } else { "image-row" },
                "enabled": true, "settings": {} }),
    ];
    for (i, row) in rows.iter().take(MAX_SECTIONS - 2).enumerate() {
        let source = row
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("featured");
        if !["featured", "new_arrivals", "popular", "category"].contains(&source) {
            continue;
        }
        let mut settings = json!({
            "heading": row.get("title").and_then(Value::as_str).unwrap_or("Products"),
            "source": source,
            "limit": row.get("limit").and_then(Value::as_i64).unwrap_or(4).clamp(1, 24),
            "columns": 4,
        });
        if let Some(cat) = row.get("categoryId").and_then(Value::as_str) {
            settings["categoryId"] = json!(cat);
        }
        sections.push(json!({
            "id": format!("rail-{}", i + 1),
            "type": "product-rail", "variant": "grid",
            "enabled": row.get("enabled").and_then(Value::as_bool).unwrap_or(true),
            "settings": settings,
        }));
    }
    doc["sections"] = json!(sections);
    doc
}

/// Signed draft-preview token: `exp.revision.mac` where mac is
/// HMAC-SHA256(secret, website_id.exp.revision), hex. The
/// storefront only forwards it; verification stays server-side.
#[must_use]
pub fn sign_preview_token(
    secret: &str,
    website_id: &str,
    revision: u64,
    expires_at: u64,
) -> String {
    use hmac::{Hmac, KeyInit, Mac};
    // HMAC accepts any key length; new_from_slice cannot fail.
    #[allow(clippy::expect_used)] // HMAC accepts any key length
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes())
        .expect("hmac accepts any key length");
    mac.update(format!("{website_id}.{expires_at}.{revision}").as_bytes());
    let tag = mac.finalize().into_bytes();
    let hex: String = tag.iter().map(|b| format!("{b:02x}")).collect();
    format!("{expires_at}.{revision}.{hex}")
}

/// Verify a preview token for one website at `now` (unix secs).
#[must_use]
pub fn verify_preview_token(secret: &str, website_id: &str, token: &str, now: u64) -> Option<u64> {
    let mut parts = token.split('.');
    let expires_at: u64 = parts.next()?.parse().ok()?;
    let revision: u64 = parts.next()?.parse().ok()?;
    if parts.next().is_none() || parts.next().is_some() || expires_at < now {
        return None;
    }
    let expected = sign_preview_token(secret, website_id, revision, expires_at);
    use subtle::ConstantTimeEq;
    if expected.as_bytes().ct_eq(token.as_bytes()).into() {
        Some(revision)
    } else {
        None
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn defaults_validate() {
        validate_theme_document(&default_theme_document("classic")).unwrap();
        validate_theme_document(&default_theme_document("essential")).unwrap();
        validate_theme_document(&default_theme_document("food")).unwrap();
        validate_theme_document(&default_theme_document("gur")).unwrap();
    }

    #[test]
    fn rejects_unknown_and_merchant_code() {
        let mut doc = default_theme_document("classic");
        doc["customJs"] = json!("alert(1)");
        doc["sections"][0]["variant"] = json!("evil");
        doc["sections"][0]["settings"]["onclick"] = json!("x");
        let errors = validate_theme_document(&doc).unwrap_err();
        assert_eq!(errors.len(), 3, "{errors:?}");
    }

    #[test]
    fn rejects_checkout_and_deep_nesting_and_caps() {
        let mut doc = default_theme_document("classic");
        doc["sections"] = json!([
            { "id": "c", "type": "checkout", "variant": "x", "enabled": true, "settings": {} },
            { "id": "f", "type": "faq", "variant": "accordion", "enabled": true,
              "settings": {}, "blocks": [{ "question": "q", "answer": "a", "blocks": [] }] }
        ]);
        let errors = validate_theme_document(&doc).unwrap_err();
        assert!(
            errors.iter().any(|e| e.contains("not a section")),
            "{errors:?}"
        );
        assert!(errors.iter().any(|e| e.contains("nesting")), "{errors:?}");
        let many: Vec<Value> = (0..21)
            .map(|i| {
                json!({ "id": format!("s{i}"), "type": "rich-text",
                             "variant": "plain", "enabled": true, "settings": {} })
            })
            .collect();
        doc["sections"] = json!(many);
        assert!(
            validate_theme_document(&doc)
                .unwrap_err()
                .iter()
                .any(|e| e.contains("over 20"))
        );
    }

    #[test]
    fn rejects_bad_font_contrast_and_href() {
        let mut doc = default_theme_document("classic");
        doc["tokens"] = json!({ "fontFamily": "Hind Siliguri",
                                "text": "#aaaaaa", "bg": "#ffffff" });
        doc["sections"][0]["settings"]["ctaHref"] = json!("javascript:alert(1)");
        let errors = validate_theme_document(&doc).unwrap_err();
        assert_eq!(errors.len(), 3, "{errors:?}");
    }

    #[test]
    fn landing_subset_and_order_form() {
        let doc = json!({
            "schema": 1, "docType": "landing", "templateId": "classic",
            "templateVersion": "1.0.0", "revision": 0,
            "sections": [
                { "id": "hero", "type": "hero", "variant": "split",
                  "enabled": true, "settings": { "heading": "Offer" } },
                { "id": "order", "type": "order-form", "variant": "cod",
                  "enabled": true, "settings": { "showNote": true } }
            ]
        });
        validate_theme_document(&doc).unwrap();
        let mut bad = doc.clone();
        bad["header"] = json!({ "variant": "classic-bar", "settings": {} });
        assert!(validate_theme_document(&bad).is_err());
    }

    #[test]
    fn page_documents_validate_and_engine_rules() {
        // Defaults carry engine-only page docs (zero visual change).
        let doc = default_theme_document("classic");
        assert_eq!(
            doc["pages"]["product"]["sections"][0]["type"],
            json!("product-main")
        );
        validate_theme_document(&doc).unwrap();
        // Pre-A2 document without pages still validates.
        let mut old = doc.clone();
        old.as_object_mut().unwrap().remove("pages");
        validate_theme_document(&old).unwrap();
        // Composable section around the engine core is fine.
        let mut ok = doc.clone();
        ok["pages"]["product"]["sections"]
            .as_array_mut()
            .unwrap()
            .push(
                json!({ "id": "rel", "type": "product-rail", "variant": "grid",
                          "enabled": true,
                          "settings": { "heading": "Related", "source": "popular",
                                        "limit": 4, "columns": 4 } }),
            );
        validate_theme_document(&ok).unwrap();
        // enabled_on: hero is home-only.
        let mut bad = doc.clone();
        bad["pages"]["product"]["sections"]
            .as_array_mut()
            .unwrap()
            .push(json!({ "id": "h", "type": "hero", "variant": "split",
                          "enabled": true, "settings": {} }));
        assert!(
            validate_theme_document(&bad)
                .unwrap_err()
                .iter()
                .any(|e| e.contains("not allowed on product page"))
        );
        // Engine main is required exactly once and cannot disable.
        let mut bad = doc.clone();
        bad["pages"]["cart"]["sections"] = json!([]);
        assert!(
            validate_theme_document(&bad)
                .unwrap_err()
                .iter()
                .any(|e| e.contains("exactly one cart-main"))
        );
        let mut bad = doc.clone();
        bad["pages"]["product"]["sections"][0]["enabled"] = json!(false);
        assert!(
            validate_theme_document(&bad)
                .unwrap_err()
                .iter()
                .any(|e| e.contains("cannot be disabled"))
        );
        // Unknown page + landing pages rejected.
        let mut bad = doc.clone();
        bad["pages"]["checkout"] = json!({ "sections": [] });
        assert!(validate_theme_document(&bad).is_err());
    }

    #[test]
    fn migration_maps_legacy_sections() {
        let legacy = json!([
            { "id": "1", "title": "Featured", "type": "featured", "limit": 8, "enabled": true },
            { "id": "2", "title": "Cats", "type": "category", "categoryId": "abc", "limit": 4, "enabled": false },
            { "id": "3", "title": "Junk", "type": "nope", "limit": 4, "enabled": true }
        ]);
        let doc = migrate_homepage_sections(&legacy, "classic");
        validate_theme_document(&doc).unwrap();
        assert_eq!(doc["sections"].as_array().unwrap().len(), 4);
    }

    #[test]
    fn preview_token_roundtrip_and_expiry() {
        let token = sign_preview_token("s3cret", "web-1", 7, 2000);
        assert_eq!(
            verify_preview_token("s3cret", "web-1", &token, 1999),
            Some(7)
        );
        assert_eq!(verify_preview_token("s3cret", "web-1", &token, 2001), None);
        assert_eq!(verify_preview_token("s3cret", "web-2", &token, 1999), None);
        assert_eq!(verify_preview_token("wrong", "web-1", &token, 1999), None);
    }
}
