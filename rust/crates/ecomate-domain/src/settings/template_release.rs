//! Template gallery + TemplateRelease publication state (T3/S6).
//!
//! Code is the source of truth for which templates exist: the
//! catalog below mirrors the storefront registry
//! (`apps/storefront/lib/design-templates/registry.ts`). The
//! platform DB stores publication state only (DRAFT / PUBLISHED /
//! DEPRECATED per template version) — never design, tokens or
//! composition, so no custom CSS/JS door opens through the DB.
//! A version that is not in this deployed catalog cannot be
//! published (deploy first, publish second), and a template only
//! reaches the tenant gallery after a console publish carrying a
//! passing budget report reference within the manifest caps.
//!
//! Version rules (Boss): patch auto (no notice), minor notice,
//! major never auto. "Auto" never means the system rewrites a
//! live website: applying always goes preview -> draft, and the
//! merchant publishes the draft themselves. Major additionally
//! requires an explicit confirm in the gallery, and the apply
//! endpoint refuses without a signed candidate-preview token, so
//! preview-before-apply is enforced server-side, not by the UI.

use serde_json::{Value, json};

use super::theme_document::{
    contrast_ratio, default_theme_document, section_def, validate_theme_document,
};

/// Per-template delta caps (template plan §7): a release whose
/// measured delta exceeds either cap cannot be published.
pub const MAX_DELTA_JS_KIB_GZIP: f64 = 15.0;
pub const MAX_DELTA_CSS_KIB_GZIP: f64 = 10.0;

/// One deployed template version (code manifest mirror).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CatalogTemplate {
    pub id: &'static str,
    pub version: &'static str,
    pub name_en: &'static str,
    pub name_bn: &'static str,
    pub niche: &'static str,
    /// Palette defaults; tenant brand_* always wins at render.
    pub primary: &'static str,
    pub accent: &'static str,
    pub text: &'static str,
    pub bg: &'static str,
    pub radius_px: u32,
    pub density: &'static str,
}

/// Deployed WEBSITE catalog. Gur Lover is deliberately absent:
/// it is a landing-page template only (admin landing-templates,
/// storefront landing variant "gur"), never a website template
/// (Boss, 2026-12-30) — so it must not appear in the website
/// gallery, console publish list, or apply path. Adding a template = code change here + the
/// storefront registry + theme_document validation, budget gate
/// in CI, staging deploy, then console publish. Anek Bangla is
/// the Bangla face for every template (Boss, 2026-12-27);
/// checkout/cart/account are token-only (no variant) for all.
pub const TEMPLATE_CATALOG: &[CatalogTemplate] = &[
    CatalogTemplate {
        id: "classic",
        version: "1.0.0",
        name_en: "Classic",
        name_bn: "ক্লাসিক",
        niche: "fashion",
        primary: "#1446CB",
        accent: "#E77250",
        text: "#0a0a0a",
        bg: "#FFFFFF",
        radius_px: 4,
        density: "comfortable",
    },
    CatalogTemplate {
        id: "essential",
        version: "1.0.0",
        name_en: "Essential",
        name_bn: "এসেনশিয়াল",
        niche: "general",
        primary: "#0F766E",
        accent: "#F59E0B",
        text: "#111827",
        bg: "#FFFFFF",
        radius_px: 4,
        density: "compact",
    },
    CatalogTemplate {
        id: "food",
        version: "1.0.0",
        name_en: "Food Lover",
        name_bn: "ফুড লাভার",
        niche: "food",
        primary: "#FBBB14",
        accent: "#F28C1B",
        text: "#1A0E04",
        bg: "#F6F6F6",
        radius_px: 8,
        density: "comfortable",
    },
];

#[must_use]
pub fn catalog_template(id: &str, version: &str) -> Option<&'static CatalogTemplate> {
    TEMPLATE_CATALOG
        .iter()
        .find(|t| t.id == id && t.version == version)
}

#[must_use]
pub fn catalog_template_by_id(id: &str) -> Option<&'static CatalogTemplate> {
    TEMPLATE_CATALOG.iter().find(|t| t.id == id)
}

/// Parse strict `x.y.z` semver (no prerelease/build metadata:
/// template versions are release numbers, nothing else).
#[must_use]
pub fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let mut parts = raw.split('.');
    let major: u64 = parts.next()?.parse().ok()?;
    let minor: u64 = parts.next()?.parse().ok()?;
    let patch: u64 = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

/// How a newer published version relates to the pinned one.
/// Patch = auto (no notice), minor = notice, major = never auto.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdatePolicy {
    None,
    AutoPatch,
    NoticeMinor,
    ManualMajor,
}

impl UpdatePolicy {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::AutoPatch => "auto-patch",
            Self::NoticeMinor => "notice-minor",
            Self::ManualMajor => "manual-major",
        }
    }

    /// Minor/major need an explicit confirm after preview;
    /// patch and same-version apply straight from preview.
    #[must_use]
    pub fn needs_confirm(self) -> bool {
        matches!(self, Self::NoticeMinor | Self::ManualMajor)
    }
}

#[must_use]
pub fn update_policy(pinned: &str, available: &str) -> UpdatePolicy {
    let (Some(a), Some(b)) = (parse_semver(pinned), parse_semver(available)) else {
        // Unparseable pinned version: never auto anything.
        return if pinned == available {
            UpdatePolicy::None
        } else {
            UpdatePolicy::ManualMajor
        };
    };
    if b <= a {
        UpdatePolicy::None
    } else if b.0 != a.0 {
        UpdatePolicy::ManualMajor
    } else if b.1 != a.1 {
        UpdatePolicy::NoticeMinor
    } else {
        UpdatePolicy::AutoPatch
    }
}

/// Release lifecycle. Absent row = Draft (never published, hidden
/// from the gallery). Deprecated leaves the gallery for new
/// applies; websites already on it keep running (grandfather).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReleaseStatus {
    Draft,
    Published,
    Deprecated,
}

impl ReleaseStatus {
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "DRAFT" => Some(Self::Draft),
            "PUBLISHED" => Some(Self::Published),
            "DEPRECATED" => Some(Self::Deprecated),
            _ => None,
        }
    }

    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Draft => "DRAFT",
            Self::Published => "PUBLISHED",
            Self::Deprecated => "DEPRECATED",
        }
    }
}

/// Validate a console publish request. Every rule is re-checked
/// here (the console UI hiding the Publish button is not the
/// gate): deployed catalog version only, AA contrast on the
/// palette, measured budget delta within caps, and a budget
/// report reference (CI run / report path) on record.
pub fn validate_publish(
    template_id: &str,
    version: &str,
    budget_report_ref: &str,
    delta_js_kib_gzip: f64,
    delta_css_kib_gzip: f64,
) -> Result<&'static CatalogTemplate, Vec<String>> {
    let mut errors = Vec::new();
    let template = catalog_template(template_id, version);
    if template.is_none() {
        errors.push(format!(
            "template {template_id}@{version} is not in the deployed catalog; \
             deploy it before publishing"
        ));
    }
    if let Some(t) = template {
        if contrast_ratio(t.text, t.bg) < 4.5 {
            errors.push(format!("template {} palette fails WCAG AA contrast", t.id));
        }
        // The catalog default must be a valid builder document,
        // or publishing would offer an unusable template.
        if validate_theme_document(&default_theme_document(t.id)).is_err() {
            errors.push(format!(
                "template {} default document fails builder validation",
                t.id
            ));
        }
    }
    let report = budget_report_ref.trim();
    if report.is_empty() || report.len() > 200 || report.contains(['<', '>', '"', '\'']) {
        errors.push("budgetReportRef is required (CI budget report reference)".into());
    }
    if !delta_js_kib_gzip.is_finite() || !(0.0..=MAX_DELTA_JS_KIB_GZIP).contains(&delta_js_kib_gzip)
    {
        errors.push(format!(
            "deltaJsKiBGzip must be within the {MAX_DELTA_JS_KIB_GZIP} KiB cap"
        ));
    }
    if !delta_css_kib_gzip.is_finite()
        || !(0.0..=MAX_DELTA_CSS_KIB_GZIP).contains(&delta_css_kib_gzip)
    {
        errors.push(format!(
            "deltaCssKiBGzip must be within the {MAX_DELTA_CSS_KIB_GZIP} KiB cap"
        ));
    }
    if errors.is_empty() {
        template.ok_or_else(|| {
            vec![format!(
                "template {template_id}@{version} is not in the deployed catalog; \
                 deploy it before publishing"
            )]
        })
    } else {
        Err(errors)
    }
}

/// Public catalog entry for gallery/console payloads. Names carry
/// both languages; the surface renders exactly one (never mixed).
#[must_use]
pub fn catalog_json(t: &CatalogTemplate) -> Value {
    json!({
        // Library separation: this catalog is WEBSITE templates
        // only. Landing templates live in the admin landing
        // library (kind "landing") and never enter this payload.
        "kind": "website",
        "templateId": t.id,
        "version": t.version,
        "name": { "en": t.name_en, "bn": t.name_bn },
        "niche": t.niche,
        "palette": {
            "primary": t.primary, "accent": t.accent,
            "text": t.text, "bg": t.bg,
        },
        "radiusPx": t.radius_px,
        "density": t.density,
        "fontFamily": "Anek Bangla",
        "previewRequired": true,
        "checkoutVariant": null,
        "budgetCapsKiBGzip": {
            "deltaJs": MAX_DELTA_JS_KIB_GZIP,
            "deltaCss": MAX_DELTA_CSS_KIB_GZIP,
        },
    })
}

/// Build the candidate document for previewing/applying a
/// template: the template default composition, with merchant
/// config preserved — brand token colours, and settings/blocks/
/// enabled state for sections that exist in both documents
/// (same id + type). A variant the merchant explicitly chose in
/// the builder (different from their current template's default
/// variant for that section) also survives: applying Food used
/// to silently reset every builder variant to the Food
/// defaults. A variant that merely equals the old template's
/// default is NOT carried, so applying Classic still restores
/// the Classic anatomy instead of keeping Food variants.
/// Sections only in the old document are
/// parked (dropped from the candidate; the published document
/// and revision history keep them, so rollback restores them).
/// Preview and apply call this same function, so what was
/// previewed is byte-for-byte what lands in the draft.
#[must_use]
pub fn candidate_document(current: Option<&Value>, template_id: &str, version: &str) -> Value {
    let mut doc = default_theme_document(template_id);
    doc["templateVersion"] = json!(version);
    let Some(current) = current else {
        return doc;
    };
    // Merchant brand colours survive a template switch; density
    // and font come from the template.
    if let (Some(old), Some(new)) = (
        current.get("tokens").and_then(Value::as_object),
        doc.get_mut("tokens").and_then(Value::as_object_mut),
    ) {
        for key in ["primary", "primaryDark", "accent", "text", "bg", "border"] {
            if let Some(value) = old.get(key) {
                new.insert(key.to_string(), value.clone());
            }
        }
    }
    // The merchant's current template default: a variant equal
    // to it was never a merchant choice, a different one was.
    let old_default = current
        .get("templateId")
        .and_then(Value::as_str)
        .map(default_theme_document);
    let merchant_variant =
        |kind: &str, old: &Value, default_variant: Option<&str>| -> Option<String> {
            let variant = old.get("variant").and_then(Value::as_str)?;
            if Some(variant) == default_variant {
                return None;
            }
            // Only a variant the schema allows for this type may
            // carry; anything else keeps the new template default.
            section_def(kind)
                .filter(|def| def.variants.contains(&variant))
                .map(|_| variant.to_string())
        };
    let old_sections: Vec<&Value> = current
        .get("sections")
        .and_then(Value::as_array)
        .map(|rows| rows.iter().collect())
        .unwrap_or_default();
    if let Some(sections) = doc.get_mut("sections").and_then(Value::as_array_mut) {
        for section in sections.iter_mut() {
            let (Some(id), Some(kind)) = (
                section
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                section
                    .get("type")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            ) else {
                continue;
            };
            if let Some(old) = old_sections.iter().find(|s| {
                s.get("id").and_then(Value::as_str) == Some(&id)
                    && s.get("type").and_then(Value::as_str) == Some(&kind)
            }) {
                for key in ["settings", "blocks", "enabled"] {
                    if let Some(value) = old.get(key) {
                        section[key] = value.clone();
                    }
                }
                let default_variant = old_default
                    .as_ref()
                    .and_then(|d| d.get("sections"))
                    .and_then(Value::as_array)
                    .and_then(|rows| {
                        rows.iter().find(|s| {
                            s.get("id").and_then(Value::as_str) == Some(&id)
                                && s.get("type").and_then(Value::as_str) == Some(&kind)
                        })
                    })
                    .and_then(|s| s.get("variant"))
                    .and_then(Value::as_str);
                if let Some(variant) = merchant_variant(&kind, old, default_variant) {
                    section["variant"] = json!(variant);
                }
            }
        }
    }
    // Page documents (A2): merchant sections added around the
    // engine main survive a template switch when the new
    // template's page document does not already carry that
    // id+type; the engine main itself always comes from the new
    // template. Sections the merchant disabled stay disabled.
    for page in ["product", "category", "cart"] {
        let old_page_sections: Vec<Value> = current
            .get("pages")
            .and_then(|pages| pages.get(page))
            .and_then(|page_doc| page_doc.get("sections"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if old_page_sections.is_empty() {
            continue;
        }
        if let Some(sections) = doc
            .get_mut("pages")
            .and_then(|pages| pages.get_mut(page))
            .and_then(|page_doc| page_doc.get_mut("sections"))
            .and_then(Value::as_array_mut)
        {
            for old in &old_page_sections {
                let (Some(id), Some(kind)) = (
                    old.get("id").and_then(Value::as_str),
                    old.get("type").and_then(Value::as_str),
                ) else {
                    continue;
                };
                if kind == format!("{page}-main") {
                    continue;
                }
                let exists = sections.iter().any(|s| {
                    s.get("id").and_then(Value::as_str) == Some(id)
                        && s.get("type").and_then(Value::as_str) == Some(kind)
                });
                if !exists && sections.len() < super::theme_schema_generated::MAX_SECTIONS {
                    sections.push(old.clone());
                }
            }
        }
    }
    // Header/footer/card/checkout: a variant the merchant
    // explicitly chose (not their template default) carries
    // with its settings; otherwise the new template's group
    // stands, and settings carry only when the variant is
    // unchanged (a new variant starts from its own defaults —
    // its settings schema may differ).
    for group in ["header", "footer", "productCard", "checkout"] {
        let kind = if group == "productCard" {
            "product-card"
        } else {
            group
        };
        let Some(old_group) = current.get(group) else {
            continue;
        };
        let default_variant = old_default
            .as_ref()
            .and_then(|d| d.get(group))
            .and_then(|g| g.get("variant"))
            .and_then(Value::as_str);
        if let Some(variant) = merchant_variant(kind, old_group, default_variant) {
            doc[group]["variant"] = json!(variant);
            if let Some(settings) = old_group.get("settings") {
                doc[group]["settings"] = settings.clone();
            }
            continue;
        }
        let same_variant = old_group
            .get("variant")
            .and_then(Value::as_str)
            .zip(
                doc.get(group)
                    .and_then(|g| g.get("variant"))
                    .and_then(Value::as_str),
            )
            .is_some_and(|(old, new)| old == new);
        if same_variant && let Some(settings) = old_group.get("settings") {
            doc[group]["settings"] = settings.clone();
        }
    }
    doc
}

/// Signed candidate-preview token:
/// `tpl:<templateId>:<version>:<exp>:<baseRevision>:<mac>`
/// where mac is HMAC-SHA256(secret, website.template.version.
/// baseRevision.exp). Issued when the merchant opens a gallery
/// preview; the apply endpoint requires it, binding apply to the
/// exact template + version + draft revision that was previewed.
#[must_use]
pub fn sign_candidate_preview_token(
    secret: &str,
    website_id: &str,
    template_id: &str,
    version: &str,
    base_revision: u64,
    expires_at: u64,
) -> String {
    use hmac::{Hmac, KeyInit, Mac};
    // HMAC accepts any key length; new_from_slice cannot fail.
    #[allow(clippy::expect_used)]
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes())
        .expect("hmac accepts any key length");
    mac.update(
        format!("tpl.{website_id}.{template_id}.{version}.{base_revision}.{expires_at}").as_bytes(),
    );
    let hex: String = mac
        .finalize()
        .into_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    format!("tpl:{template_id}:{version}:{expires_at}:{base_revision}:{hex}")
}

/// Verify a candidate-preview token for one website/template/
/// version at `now`; returns the bound base revision.
#[must_use]
pub fn verify_candidate_preview_token(
    secret: &str,
    website_id: &str,
    template_id: &str,
    version: &str,
    token: &str,
    now: u64,
) -> Option<u64> {
    let mut parts = token.split(':');
    if parts.next()? != "tpl" || parts.next()? != template_id || parts.next()? != version {
        return None;
    }
    let expires_at: u64 = parts.next()?.parse().ok()?;
    let base_revision: u64 = parts.next()?.parse().ok()?;
    if parts.next().is_none() || parts.next().is_some() || expires_at < now {
        return None;
    }
    let expected = sign_candidate_preview_token(
        secret,
        website_id,
        template_id,
        version,
        base_revision,
        expires_at,
    );
    use subtle::ConstantTimeEq;
    if expected.as_bytes().ct_eq(token.as_bytes()).into() {
        Some(base_revision)
    } else {
        None
    }
}

/// Split a candidate-preview token into (templateId, version)
/// without verifying it; verification stays in
/// `verify_candidate_preview_token`.
#[must_use]
pub fn candidate_preview_target(token: &str) -> Option<(String, String)> {
    let mut parts = token.split(':');
    if parts.next()? != "tpl" {
        return None;
    }
    Some((parts.next()?.to_string(), parts.next()?.to_string()))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn catalog_defaults_are_valid_documents() {
        for t in TEMPLATE_CATALOG {
            assert!(validate_theme_document(&default_theme_document(t.id)).is_ok());
            assert!(contrast_ratio(t.text, t.bg) >= 4.5, "{}", t.id);
            assert_eq!(t.radius_px, if t.id == "food" { 8 } else { 4 });
            assert_eq!(catalog_json(t)["kind"], "website");
        }
    }

    #[test]
    fn version_policy_patch_minor_major() {
        assert_eq!(update_policy("1.0.0", "1.0.0"), UpdatePolicy::None);
        assert_eq!(update_policy("1.0.0", "1.0.1"), UpdatePolicy::AutoPatch);
        assert_eq!(update_policy("1.0.0", "1.1.0"), UpdatePolicy::NoticeMinor);
        assert_eq!(update_policy("1.0.0", "2.0.0"), UpdatePolicy::ManualMajor);
        // Downgrades and garbage never auto-apply.
        assert_eq!(update_policy("2.0.0", "1.0.0"), UpdatePolicy::None);
        assert_eq!(update_policy("x", "1.0.0"), UpdatePolicy::ManualMajor);
        assert!(!UpdatePolicy::AutoPatch.needs_confirm());
        assert!(UpdatePolicy::NoticeMinor.needs_confirm());
        assert!(UpdatePolicy::ManualMajor.needs_confirm());
    }

    #[test]
    fn publish_gate_rejects_undeployed_and_over_budget() {
        assert!(validate_publish("classic", "1.0.0", "ci run 123", 0.0, 0.0).is_ok());
        assert!(validate_publish("essential", "1.0.0", "ci run 123", 0.64, 0.43).is_ok());
        // Not deployed in this build: cannot publish.
        assert!(validate_publish("classic", "2.0.0", "ci run 123", 0.0, 0.0).is_err());
        assert!(validate_publish("nope", "1.0.0", "ci run 123", 0.0, 0.0).is_err());
        // Gur Lover is landing-only: never publishable as a website template.
        assert!(validate_publish("gur", "1.0.0", "ci run 123", 1.4, 1.7).is_err());
        assert!(catalog_template_by_id("gur").is_none());
        // No budget report / over cap: publish blocked.
        assert!(validate_publish("classic", "1.0.0", "", 0.0, 0.0).is_err());
        assert!(validate_publish("classic", "1.0.0", "ci", 15.01, 0.0).is_err());
        assert!(validate_publish("classic", "1.0.0", "ci", 0.0, 10.01).is_err());
        assert!(validate_publish("classic", "1.0.0", "ci", f64::NAN, 0.0).is_err());
    }

    #[test]
    fn candidate_preserves_merchant_config() {
        let mut current = default_theme_document("classic");
        current["tokens"]["primary"] = json!("#123456");
        current["sections"][0]["settings"] = json!({ "heading": "My shop" });
        current["sections"][0]["enabled"] = json!(false);
        let candidate = candidate_document(Some(&current), "essential", "1.0.0");
        assert_eq!(candidate["templateId"], "essential");
        assert_eq!(candidate["tokens"]["primary"], "#123456");
        assert_eq!(candidate["tokens"]["density"], "compact");
        let hero = candidate["sections"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == "hero")
            .unwrap();
        assert_eq!(hero["settings"]["heading"], "My shop");
        assert_eq!(hero["enabled"], false);
        assert!(validate_theme_document(&candidate).is_ok());
        // No current document: plain template default.
        let fresh = candidate_document(None, "classic", "1.0.0");
        assert_eq!(fresh, default_theme_document("classic"));
    }

    #[test]
    fn candidate_keeps_merchant_builder_variants_not_template_defaults() {
        // Merchant on Classic explicitly chose hero "split" and
        // header "minimal-center" in the builder; applying Food
        // must not reset those choices to the Food defaults,
        // while untouched sections take the Food composition.
        let mut current = default_theme_document("classic");
        current["sections"][0]["variant"] = json!("split");
        current["header"]["variant"] = json!("minimal-center");
        let candidate = candidate_document(Some(&current), "food", "1.0.0");
        let hero = candidate["sections"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == "hero")
            .unwrap();
        assert_eq!(hero["variant"], "split");
        assert_eq!(candidate["header"]["variant"], "minimal-center");
        let rail = candidate["sections"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["type"] == "product-rail")
            .unwrap();
        assert_eq!(rail["variant"], "food-grid");
        assert!(validate_theme_document(&candidate).is_ok());

        // Untouched Food defaults are not merchant choices:
        // applying Classic restores the Classic anatomy whole.
        let food = default_theme_document("food");
        let restored = candidate_document(Some(&food), "classic", "1.0.0");
        assert_eq!(restored["sections"][0]["variant"], "slideshow");
        assert_eq!(restored["header"]["variant"], "classic-bar");
        assert_eq!(restored["checkout"]["variant"], "classic-split");
        assert!(validate_theme_document(&restored).is_ok());
    }

    #[test]
    fn candidate_preview_token_binds_template_and_revision() {
        let token = sign_candidate_preview_token("s", "w1", "essential", "1.0.0", 7, 2000);
        assert_eq!(
            verify_candidate_preview_token("s", "w1", "essential", "1.0.0", &token, 1000),
            Some(7)
        );
        // Wrong template, wrong website, expired, draft token shape.
        assert_eq!(
            verify_candidate_preview_token("s", "w1", "classic", "1.0.0", &token, 1000),
            None
        );
        assert_eq!(
            verify_candidate_preview_token("s", "w2", "essential", "1.0.0", &token, 1000),
            None
        );
        assert_eq!(
            verify_candidate_preview_token("s", "w1", "essential", "1.0.0", &token, 2001),
            None
        );
        assert_eq!(
            verify_candidate_preview_token("s", "w1", "essential", "1.0.0", "2000.7.abc", 1000),
            None
        );
    }
}
