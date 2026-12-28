//! Theme/section-builder document (Builder S1, dark/gated).
//!
//! Declarative JSON only: a document names EcoMate-owned section
//! types + variants and typed settings. No merchant JS/CSS/HTML
//! can enter — unknown types, variants, settings or keys are
//! rejected here (server-side allowlist) and never rendered.
//! Checkout/cart/account are token-only forever: they are not
//! section types and a document naming them is rejected.
//!
//! Caps are the speed guarantee (Shopify OS2 evidence: 25
//! sections/50 blocks; EcoMate tightens): 20 sections/page,
//! 12 blocks/section, nesting cap 2 (section -> block; a block
//! may not contain blocks), document <= 64 KiB.
//!
//! The TypeScript mirror is
//! `apps/storefront/lib/design-templates/builder-schema.ts`
//! (editor form generation + render-time defence in depth);
//! this Rust validator is the authority on save/publish.

use serde_json::{Map, Value, json};

/// Max sections in one composition.
pub const MAX_SECTIONS: usize = 20;
/// Max blocks inside one section.
pub const MAX_BLOCKS: usize = 12;
/// Max serialized document size.
pub const MAX_DOCUMENT_BYTES: usize = 64 * 1024;
/// Published revisions kept for rollback.
pub const MAX_REVISIONS: usize = 5;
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
}

use SettingKind::{Bool, Color, Enum, Href, ImageRef, Range, Ref, Text};

const HEADING: &[(&str, SettingKind)] = &[("heading", Text(120))];

/// The section registry. Adding a variant here + a renderer +
/// the TS mirror is the whole cost of a new look; templates are
/// data (tokens + variant choice + composition), never code.
pub const SECTION_DEFS: &[SectionDef] = &[
    SectionDef {
        kind: "header",
        variants: &[
            "classic-bar",
            "search-first",
            "minimal-center",
            "mega-menu",
            "food-bar",
        ],
        settings: &[
            ("showSearch", Bool),
            ("showCategories", Bool),
            ("sticky", Bool),
        ],
        block_settings: &[],
        landing: false,
    },
    SectionDef {
        kind: "footer",
        variants: &["classic", "compact-contact", "mega-links", "food"],
        settings: &[("showContact", Bool), ("showSocial", Bool)],
        block_settings: &[],
        landing: false,
    },
    SectionDef {
        kind: "hero",
        variants: &[
            "slideshow",
            "split",
            "search-hero",
            "banner-strip",
            "none",
            "timeline",
        ],
        settings: &[
            ("heading", Text(120)),
            ("subheading", Text(240)),
            ("ctaLabel", Text(60)),
            ("ctaHref", Href),
            ("imageRef", ImageRef),
        ],
        block_settings: &[],
        landing: true,
    },
    SectionDef {
        kind: "category",
        variants: &[
            "image-row",
            "grid-icons",
            "chips-scroll",
            "mega-grid",
            "snap-row",
        ],
        settings: &[("heading", Text(120)), ("limit", Range(1, 24))],
        block_settings: &[],
        landing: true,
    },
    SectionDef {
        kind: "product-rail",
        variants: &[
            "carousel",
            "grid",
            "list-compact",
            "featured-large",
            "food-grid",
        ],
        settings: &[
            ("heading", Text(120)),
            (
                "source",
                Enum(&["featured", "new_arrivals", "popular", "category"]),
            ),
            ("categoryId", Ref),
            ("limit", Range(1, 24)),
            ("columns", Range(2, 5)),
        ],
        block_settings: &[],
        landing: true,
    },
    SectionDef {
        kind: "product-card",
        variants: &[
            "fashion-large",
            "compact-price",
            "list-row",
            "badge-heavy",
            "food",
        ],
        settings: &[("showBadge", Bool), ("showRating", Bool)],
        block_settings: &[],
        landing: false,
    },
    SectionDef {
        kind: "banner",
        variants: &["full-bleed", "split-2", "strip"],
        settings: &[
            ("heading", Text(120)),
            ("imageRef", ImageRef),
            ("href", Href),
        ],
        block_settings: &[
            ("heading", Text(120)),
            ("imageRef", ImageRef),
            ("href", Href),
        ],
        landing: true,
    },
    SectionDef {
        kind: "brand-row",
        variants: &["classic-brands", "logo-strip"],
        settings: HEADING,
        block_settings: &[],
        landing: false,
    },
    SectionDef {
        kind: "combo-deals",
        variants: &["classic-combo", "grid"],
        settings: HEADING,
        block_settings: &[],
        landing: false,
    },
    SectionDef {
        kind: "testimonials",
        variants: &["classic", "cards"],
        settings: HEADING,
        block_settings: &[],
        landing: true,
    },
    SectionDef {
        kind: "faq",
        variants: &["accordion", "list"],
        settings: HEADING,
        block_settings: &[("question", Text(200)), ("answer", Text(1000))],
        landing: true,
    },
    SectionDef {
        kind: "rich-text",
        variants: &["plain", "centered"],
        settings: &[("heading", Text(120)), ("body", Text(2000))],
        block_settings: &[],
        landing: true,
    },
    SectionDef {
        kind: "newsletter",
        variants: &["inline", "card"],
        settings: &[("heading", Text(120)), ("buttonLabel", Text(60))],
        block_settings: &[],
        landing: false,
    },
    // Landing-only engine block (S5): COD order form stays an
    // EcoMate component; settings are declarative refs/toggles,
    // payment logic is never document-controlled.
    SectionDef {
        kind: "order-form",
        variants: &["cod"],
        settings: &[("productId", Ref), ("showNote", Bool), ("showEmail", Bool)],
        block_settings: &[],
        landing: true,
    },
];

/// Section def by type name.
#[must_use]
pub fn section_def(kind: &str) -> Option<&'static SectionDef> {
    SECTION_DEFS.iter().find(|d| d.kind == kind)
}

const TOKEN_KEYS: &[(&str, SettingKind)] = &[
    ("primary", Color),
    ("primaryDark", Color),
    ("accent", Color),
    ("text", Color),
    ("bg", Color),
    ("border", Color),
    ("radiusCardPx", Range(0, 24)),
    ("density", Enum(&["comfortable", "compact"])),
    // Bangla face is Anek Bangla for every template (Boss
    // 2026-12-27); any other value is rejected, never rendered.
    ("fontFamily", Enum(&["Anek Bangla"])),
];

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
        Text(max) => value.as_str().is_some_and(|s| plain_text_ok(s, max)),
        Bool => value.is_boolean(),
        Range(min, max) => value.as_i64().is_some_and(|n| (min..=max).contains(&n)),
        Enum(allowed) => value.as_str().is_some_and(|s| allowed.contains(&s)),
        Color => value.as_str().is_some_and(color_ok),
        Href => value.as_str().is_some_and(href_ok),
        ImageRef => value.as_str().is_some_and(image_ref_ok),
        Ref => value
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

/// Validate one section object (`{id,type,variant,enabled,
/// settings,blocks?}`) against the registry.
fn check_section(path: &str, section: &Value, landing: bool, errors: &mut Vec<String>) {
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
    // Checkout/cart/account: token-only, never builder sections.
    if ["checkout", "cart", "account"].contains(&kind) {
        errors.push(format!("{path}.type: {kind} is token-only"));
        return;
    }
    let Some(def) = section_def(kind) else {
        errors.push(format!("{path}.type: unknown section type {kind:?}"));
        return;
    };
    if landing && !def.landing {
        errors.push(format!("{path}.type: {kind} not allowed on landing"));
    }
    if !landing && kind == "order-form" {
        errors.push(format!("{path}.type: order-form is landing-only"));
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
            if def.block_settings.is_empty() {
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
                    .filter(|(k, _)| k.as_str() != "id")
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect();
                check_settings(&bp, def.block_settings, &settings, errors);
            }
        }
        Some(_) => errors.push(format!("{path}.blocks: must be an array")),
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
            "sections",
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
    if !["classic", "essential", "food", "gur"].contains(&template) {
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
    for group in ["header", "footer", "productCard"] {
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
            check_section(group, &with_id, false, &mut errors);
        }
    }
    match obj.get("sections") {
        Some(Value::Array(sections)) => {
            if sections.len() > MAX_SECTIONS {
                errors.push(format!("sections: over {MAX_SECTIONS} sections"));
            }
            let mut ids: Vec<&str> = Vec::new();
            let mut order_forms = 0;
            for (i, section) in sections.iter().enumerate() {
                check_section(&format!("sections[{i}]"), section, landing, &mut errors);
                if let Some(id) = section.get("id").and_then(Value::as_str) {
                    if ids.contains(&id) {
                        errors.push(format!("sections[{i}].id: duplicate id {id:?}"));
                    }
                    ids.push(id);
                }
                if section.get("type").and_then(Value::as_str) == Some("order-form") {
                    order_forms += 1;
                }
            }
            if order_forms > 1 {
                errors.push("sections: at most one order-form".into());
            }
        }
        _ => errors.push("sections: must be an array".into()),
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors)
    }
}

/// Default composition for a template (Classic = today's home,
/// zero visual change; Essential = category grid first).
#[must_use]
pub fn default_theme_document(template_id: &str) -> Value {
    if template_id == "food" || template_id == "gur" {
        // Food Lover website / Gur Lover composition (Boss
        // 2026-12-29): timeline hero, snap categories, food rails.
        // Mirror of builder-schema.ts defaultThemeDocument.
        json!({
            "schema": 1, "docType": "theme",
            "templateId": template_id, "templateVersion": "1.0.0",
            "revision": 0,
            "tokens": { "density": "comfortable", "fontFamily": "Anek Bangla" },
            "header": { "variant": "food-bar",
              "settings": { "showSearch": true, "showCategories": true, "sticky": true } },
            "footer": { "variant": "food",
              "settings": { "showContact": true, "showSocial": true } },
            "productCard": { "variant": "food", "settings": { "showBadge": true } },
            "sections": [
                { "id": "hero", "type": "hero", "variant": "timeline",
                  "enabled": true, "settings": {} },
                { "id": "categories", "type": "category", "variant": "snap-row",
                  "enabled": true, "settings": { "limit": 12 } },
                { "id": "best-sellers", "type": "product-rail", "variant": "food-grid",
                  "enabled": true,
                  "settings": { "heading": "Best Sellers", "source": "popular", "limit": 8, "columns": 4 } },
                { "id": "banner", "type": "banner", "variant": "full-bleed",
                  "enabled": true, "settings": {} },
                { "id": "new-arrivals", "type": "product-rail", "variant": "food-grid",
                  "enabled": true,
                  "settings": { "heading": "Newly Added", "source": "new_arrivals", "limit": 8, "columns": 4 } },
                { "id": "featured", "type": "product-rail", "variant": "food-grid",
                  "enabled": true,
                  "settings": { "heading": "Featured Products", "source": "featured", "limit": 8, "columns": 4 } },
                { "id": "reviews", "type": "testimonials", "variant": "cards",
                  "enabled": true, "settings": {} },
                { "id": "faq", "type": "faq", "variant": "accordion",
                  "enabled": true, "settings": {} }
            ]
        })
    } else if template_id == "essential" {
        json!({
            "schema": 1, "docType": "theme",
            "templateId": "essential", "templateVersion": "1.0.0",
            "revision": 0,
            "tokens": { "density": "compact", "fontFamily": "Anek Bangla" },
            "header": { "variant": "search-first", "settings": { "showSearch": true } },
            "footer": { "variant": "classic", "settings": {} },
            "productCard": { "variant": "compact-price", "settings": {} },
            "sections": [
                { "id": "categories", "type": "category", "variant": "grid-icons",
                  "enabled": true, "settings": { "limit": 12 } },
                { "id": "featured", "type": "product-rail", "variant": "grid",
                  "enabled": true,
                  "settings": { "heading": "Featured Products", "source": "featured", "limit": 10, "columns": 5 } },
                { "id": "hero", "type": "hero", "variant": "slideshow",
                  "enabled": true, "settings": {} },
                { "id": "combos", "type": "combo-deals", "variant": "classic-combo",
                  "enabled": true, "settings": {} }
            ]
        })
    } else {
        json!({
            "schema": 1, "docType": "theme",
            "templateId": "classic", "templateVersion": "1.0.0",
            "revision": 0,
            "tokens": { "density": "comfortable", "fontFamily": "Anek Bangla" },
            "header": { "variant": "classic-bar", "settings": { "showSearch": true } },
            "footer": { "variant": "classic", "settings": {} },
            "productCard": { "variant": "fashion-large", "settings": {} },
            "sections": [
                { "id": "hero", "type": "hero", "variant": "slideshow",
                  "enabled": true, "settings": {} },
                { "id": "categories", "type": "category", "variant": "image-row",
                  "enabled": true, "settings": {} },
                { "id": "featured", "type": "product-rail", "variant": "grid",
                  "enabled": true,
                  "settings": { "heading": "Featured Products", "source": "featured", "limit": 4, "columns": 4 } },
                { "id": "brands", "type": "brand-row", "variant": "classic-brands",
                  "enabled": true, "settings": {} },
                { "id": "new-arrivals", "type": "product-rail", "variant": "grid",
                  "enabled": true,
                  "settings": { "heading": "New Arrivals", "source": "new_arrivals", "limit": 4, "columns": 4 } },
                { "id": "combos", "type": "combo-deals", "variant": "classic-combo",
                  "enabled": true, "settings": {} },
                { "id": "popular", "type": "product-rail", "variant": "grid",
                  "enabled": true,
                  "settings": { "heading": "Popular Items", "source": "popular", "limit": 4, "columns": 4 } },
                { "id": "reviews", "type": "testimonials", "variant": "classic",
                  "enabled": true, "settings": {} }
            ]
        })
    }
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
            errors.iter().any(|e| e.contains("token-only")),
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
