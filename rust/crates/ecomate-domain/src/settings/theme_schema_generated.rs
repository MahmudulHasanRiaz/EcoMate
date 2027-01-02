//! GENERATED from `packages/theme-schema/schema.json` by
//! `scripts/generate-theme-schema.mjs` — do not hand-edit.
//! Edit the canonical schema, then run the generator.

use super::theme_document::{BlockDef, SectionDef, SettingKind};

/// Max sections in one page composition.
pub const MAX_SECTIONS: usize = 20;
/// Max blocks inside one section.
pub const MAX_BLOCKS: usize = 12;
/// Max serialized document size.
pub const MAX_DOCUMENT_BYTES: usize = 65536;
/// Published revisions kept for rollback.
pub const MAX_REVISIONS: usize = 5;

/// Known template ids.
#[rustfmt::skip]
pub const TEMPLATE_IDS: &[&str] = &["classic", "essential", "food", "gur"];

/// Page ids with their own document under `pages` (home is the
/// top-level `sections`).
#[rustfmt::skip]
pub const SUB_PAGE_IDS: &[&str] = &["product", "category", "cart"];

/// Token settings allowlist.
#[rustfmt::skip]
pub const TOKEN_KEYS: &[(&str, SettingKind)] = &[("primary", SettingKind::Color), ("primaryDark", SettingKind::Color), ("accent", SettingKind::Color), ("text", SettingKind::Color), ("bg", SettingKind::Color), ("border", SettingKind::Color), ("radiusCardPx", SettingKind::Range(0, 24)), ("density", SettingKind::Enum(&["comfortable", "compact"])), ("fontFamily", SettingKind::Enum(&["Anek Bangla"]))];

/// The section registry (variants, typed settings, landing and
/// enabled_on pages, engine main flags).
#[rustfmt::skip]
pub const SECTION_DEFS: &[SectionDef] = &[
    SectionDef {
        kind: "header",
        variants: &["classic-bar", "search-first", "minimal-center", "mega-menu", "food-bar"],
        settings: &[("showSearch", SettingKind::Bool), ("showCategories", SettingKind::Bool), ("sticky", SettingKind::Bool), ("showContactWidget", SettingKind::Bool)],
        block_settings: &[],
        landing: false,
        accepts_blocks: &[],
        pages: &[],
        engine: false,
    },
    SectionDef {
        kind: "footer",
        variants: &["classic", "compact-contact", "mega-links", "food"],
        settings: &[("showContact", SettingKind::Bool), ("showSocial", SettingKind::Bool)],
        block_settings: &[],
        landing: false,
        accepts_blocks: &[],
        pages: &[],
        engine: false,
    },
    SectionDef {
        kind: "hero",
        variants: &["slideshow", "split", "search-hero", "banner-strip", "none", "timeline"],
        settings: &[("heading", SettingKind::Text(120)), ("subheading", SettingKind::Text(240)), ("ctaLabel", SettingKind::Text(60)), ("ctaHref", SettingKind::Href), ("imageRef", SettingKind::ImageRef)],
        block_settings: &[],
        landing: true,
        accepts_blocks: &[],
        pages: &["home"],
        engine: false,
    },
    SectionDef {
        kind: "category",
        variants: &["image-row", "grid-icons", "chips-scroll", "mega-grid", "snap-row"],
        settings: &[("heading", SettingKind::Text(120)), ("limit", SettingKind::Range(1, 24))],
        block_settings: &[],
        landing: true,
        accepts_blocks: &[],
        pages: &["home", "product", "category"],
        engine: false,
    },
    SectionDef {
        kind: "product-rail",
        variants: &["carousel", "grid", "list-compact", "featured-large", "food-grid"],
        settings: &[("heading", SettingKind::Text(120)), ("source", SettingKind::Enum(&["featured", "new_arrivals", "popular", "category", "manual"])), ("productSlugs", SettingKind::Text(1000)), ("categoryId", SettingKind::Ref), ("limit", SettingKind::Range(1, 24)), ("columns", SettingKind::Range(2, 5)), ("categorySlug", SettingKind::Text(120))],
        block_settings: &[],
        landing: true,
        accepts_blocks: &[],
        pages: &["home", "product", "category", "cart"],
        engine: false,
    },
    SectionDef {
        kind: "product-card",
        variants: &["fashion-large", "compact-price", "list-row", "badge-heavy", "food"],
        settings: &[("showBadge", SettingKind::Bool), ("showRating", SettingKind::Bool)],
        block_settings: &[],
        landing: false,
        accepts_blocks: &[],
        pages: &[],
        engine: false,
    },
    SectionDef {
        kind: "banner",
        variants: &["full-bleed", "split-2", "strip"],
        settings: &[("heading", SettingKind::Text(120)), ("imageRef", SettingKind::ImageRef), ("href", SettingKind::Href), ("subheading", SettingKind::Text(240)), ("imageRefMobile", SettingKind::ImageRef)],
        block_settings: &[("heading", SettingKind::Text(120)), ("imageRef", SettingKind::ImageRef), ("href", SettingKind::Href), ("subheading", SettingKind::Text(240)), ("imageRefMobile", SettingKind::ImageRef)],
        landing: true,
        accepts_blocks: &["banner-tile"],
        pages: &["home", "product", "category", "cart"],
        engine: false,
    },
    SectionDef {
        kind: "brand-row",
        variants: &["classic-brands", "logo-strip"],
        settings: &[("heading", SettingKind::Text(120))],
        block_settings: &[],
        landing: false,
        accepts_blocks: &[],
        pages: &["home", "category"],
        engine: false,
    },
    SectionDef {
        kind: "combo-deals",
        variants: &["classic-combo", "grid"],
        settings: &[("heading", SettingKind::Text(120))],
        block_settings: &[],
        landing: false,
        accepts_blocks: &[],
        pages: &["home", "product", "cart"],
        engine: false,
    },
    SectionDef {
        kind: "testimonials",
        variants: &["classic", "cards"],
        settings: &[("heading", SettingKind::Text(120))],
        block_settings: &[],
        landing: true,
        accepts_blocks: &[],
        pages: &["home", "product", "cart"],
        engine: false,
    },
    SectionDef {
        kind: "faq",
        variants: &["accordion", "list"],
        settings: &[("heading", SettingKind::Text(120))],
        block_settings: &[("question", SettingKind::Text(200)), ("answer", SettingKind::Text(1000))],
        landing: true,
        accepts_blocks: &["faq-item"],
        pages: &["home", "product", "category", "cart"],
        engine: false,
    },
    SectionDef {
        kind: "rich-text",
        variants: &["plain", "centered"],
        settings: &[("heading", SettingKind::Text(120)), ("body", SettingKind::Text(2000))],
        block_settings: &[("heading", SettingKind::Text(120)), ("body", SettingKind::Text(2000)), ("question", SettingKind::Text(200)), ("answer", SettingKind::Text(1000)), ("label", SettingKind::Text(60)), ("href", SettingKind::Href)],
        landing: true,
        accepts_blocks: &["text-block", "cta-block", "faq-item"],
        pages: &["home", "product", "category", "cart"],
        engine: false,
    },
    SectionDef {
        kind: "newsletter",
        variants: &["inline", "card"],
        settings: &[("heading", SettingKind::Text(120)), ("buttonLabel", SettingKind::Text(60))],
        block_settings: &[],
        landing: false,
        accepts_blocks: &[],
        pages: &["home", "category", "cart"],
        engine: false,
    },
    SectionDef {
        kind: "order-form",
        variants: &["cod"],
        settings: &[("productId", SettingKind::Ref), ("showNote", SettingKind::Bool), ("showEmail", SettingKind::Bool)],
        block_settings: &[],
        landing: true,
        accepts_blocks: &[],
        pages: &[],
        engine: false,
    },
    SectionDef {
        kind: "checkout",
        variants: &["classic-split", "single-column", "summary-first"],
        settings: &[("popup", SettingKind::Enum(&["center", "bottom-sheet", "full-screen"])), ("mode", SettingKind::Enum(&["page", "popup"]))],
        block_settings: &[],
        landing: false,
        accepts_blocks: &[],
        pages: &[],
        engine: false,
    },
    SectionDef {
        kind: "product-main",
        variants: &["classic"],
        settings: &[],
        block_settings: &[],
        landing: false,
        accepts_blocks: &[],
        pages: &["product"],
        engine: true,
    },
    SectionDef {
        kind: "category-main",
        variants: &["classic"],
        settings: &[],
        block_settings: &[],
        landing: false,
        accepts_blocks: &[],
        pages: &["category"],
        engine: true,
    },
    SectionDef {
        kind: "cart-main",
        variants: &["classic"],
        settings: &[],
        block_settings: &[],
        landing: false,
        accepts_blocks: &[],
        pages: &["cart"],
        engine: true,
    },
];

/// Reusable theme-block registry (A6).
#[rustfmt::skip]
pub const BLOCK_DEFS: &[BlockDef] = &[
    BlockDef {
        kind: "faq-item",
        settings: &[("question", SettingKind::Text(200)), ("answer", SettingKind::Text(1000))],
    },
    BlockDef {
        kind: "banner-tile",
        settings: &[("heading", SettingKind::Text(120)), ("imageRef", SettingKind::ImageRef), ("href", SettingKind::Href)],
    },
    BlockDef {
        kind: "text-block",
        settings: &[("heading", SettingKind::Text(120)), ("body", SettingKind::Text(2000))],
    },
    BlockDef {
        kind: "cta-block",
        settings: &[("label", SettingKind::Text(60)), ("href", SettingKind::Href)],
    },
];

/// Legacy untyped blocks (pre-A6) infer type from the section.
#[rustfmt::skip]
pub const LEGACY_BLOCK_TYPES: &[(&str, &str)] = &[
    ("faq", "faq-item"),
    ("banner", "banner-tile"),
];

/// Default document per template id, as JSON. Classic mirrors
/// today's pages exactly (zero visual change).
#[rustfmt::skip]
pub const DEFAULT_DOCUMENTS_JSON: &[(&str, &str)] = &[
    ("classic", "{\"schema\":1,\"docType\":\"theme\",\"templateId\":\"classic\",\"templateVersion\":\"1.0.0\",\"revision\":0,\"tokens\":{\"density\":\"comfortable\",\"fontFamily\":\"Anek Bangla\"},\"header\":{\"variant\":\"classic-bar\",\"settings\":{\"showSearch\":true}},\"footer\":{\"variant\":\"classic\",\"settings\":{}},\"productCard\":{\"variant\":\"fashion-large\",\"settings\":{}},\"checkout\":{\"variant\":\"classic-split\",\"settings\":{\"popup\":\"center\",\"mode\":\"page\"}},\"sections\":[{\"id\":\"hero\",\"type\":\"hero\",\"variant\":\"slideshow\",\"enabled\":true,\"settings\":{}},{\"id\":\"categories\",\"type\":\"category\",\"variant\":\"image-row\",\"enabled\":true,\"settings\":{}},{\"id\":\"featured\",\"type\":\"product-rail\",\"variant\":\"grid\",\"enabled\":true,\"settings\":{\"heading\":\"Featured Products\",\"source\":\"featured\",\"limit\":4,\"columns\":4}},{\"id\":\"brands\",\"type\":\"brand-row\",\"variant\":\"classic-brands\",\"enabled\":true,\"settings\":{}},{\"id\":\"new-arrivals\",\"type\":\"product-rail\",\"variant\":\"grid\",\"enabled\":true,\"settings\":{\"heading\":\"New Arrivals\",\"source\":\"new_arrivals\",\"limit\":4,\"columns\":4}},{\"id\":\"combos\",\"type\":\"combo-deals\",\"variant\":\"classic-combo\",\"enabled\":true,\"settings\":{}},{\"id\":\"popular\",\"type\":\"product-rail\",\"variant\":\"grid\",\"enabled\":true,\"settings\":{\"heading\":\"Popular Items\",\"source\":\"popular\",\"limit\":4,\"columns\":4}},{\"id\":\"reviews\",\"type\":\"testimonials\",\"variant\":\"classic\",\"enabled\":true,\"settings\":{}}],\"pages\":{\"product\":{\"sections\":[{\"id\":\"product-main\",\"type\":\"product-main\",\"variant\":\"classic\",\"enabled\":true,\"settings\":{}}]},\"category\":{\"sections\":[{\"id\":\"category-main\",\"type\":\"category-main\",\"variant\":\"classic\",\"enabled\":true,\"settings\":{}}]},\"cart\":{\"sections\":[{\"id\":\"cart-main\",\"type\":\"cart-main\",\"variant\":\"classic\",\"enabled\":true,\"settings\":{}}]}}}"),
    ("essential", "{\"schema\":1,\"docType\":\"theme\",\"templateId\":\"essential\",\"templateVersion\":\"1.0.0\",\"revision\":0,\"tokens\":{\"density\":\"compact\",\"fontFamily\":\"Anek Bangla\"},\"header\":{\"variant\":\"search-first\",\"settings\":{\"showSearch\":true}},\"footer\":{\"variant\":\"classic\",\"settings\":{}},\"productCard\":{\"variant\":\"compact-price\",\"settings\":{}},\"checkout\":{\"variant\":\"classic-split\",\"settings\":{\"popup\":\"center\",\"mode\":\"page\"}},\"sections\":[{\"id\":\"categories\",\"type\":\"category\",\"variant\":\"grid-icons\",\"enabled\":true,\"settings\":{\"limit\":12}},{\"id\":\"featured\",\"type\":\"product-rail\",\"variant\":\"grid\",\"enabled\":true,\"settings\":{\"heading\":\"Featured Products\",\"source\":\"featured\",\"limit\":10,\"columns\":5}},{\"id\":\"hero\",\"type\":\"hero\",\"variant\":\"slideshow\",\"enabled\":true,\"settings\":{}},{\"id\":\"combos\",\"type\":\"combo-deals\",\"variant\":\"classic-combo\",\"enabled\":true,\"settings\":{}}],\"pages\":{\"product\":{\"sections\":[{\"id\":\"product-main\",\"type\":\"product-main\",\"variant\":\"classic\",\"enabled\":true,\"settings\":{}}]},\"category\":{\"sections\":[{\"id\":\"category-main\",\"type\":\"category-main\",\"variant\":\"classic\",\"enabled\":true,\"settings\":{}}]},\"cart\":{\"sections\":[{\"id\":\"cart-main\",\"type\":\"cart-main\",\"variant\":\"classic\",\"enabled\":true,\"settings\":{}}]}}}"),
    ("food", "{\"schema\":1,\"docType\":\"theme\",\"templateId\":\"food\",\"templateVersion\":\"1.0.0\",\"revision\":0,\"tokens\":{\"density\":\"comfortable\",\"fontFamily\":\"Anek Bangla\"},\"header\":{\"variant\":\"food-bar\",\"settings\":{\"showSearch\":true,\"showCategories\":true,\"sticky\":true,\"showContactWidget\":false}},\"footer\":{\"variant\":\"food\",\"settings\":{\"showContact\":false,\"showSocial\":true}},\"productCard\":{\"variant\":\"food\",\"settings\":{\"showBadge\":true}},\"checkout\":{\"variant\":\"single-column\",\"settings\":{\"popup\":\"bottom-sheet\",\"mode\":\"popup\"}},\"sections\":[{\"id\":\"hero\",\"type\":\"hero\",\"variant\":\"timeline\",\"enabled\":true,\"settings\":{\"heading\":\"খেজুরের\\nখাঁটি গুড়\",\"subheading\":\"শীতের ভোরের রস, মাটির চুলায় জ্বাল।\",\"ctaLabel\":\"অর্ডার করুন\",\"ctaHref\":\"/category/jaggery\"}},{\"id\":\"categories\",\"type\":\"category\",\"variant\":\"snap-row\",\"enabled\":true,\"settings\":{\"heading\":\"আমাদের ক্যাটাগরিসমূহ\",\"limit\":8}},{\"id\":\"best-sellers\",\"type\":\"product-rail\",\"variant\":\"food-grid\",\"enabled\":true,\"settings\":{\"heading\":\"BEST SELLERS-সবচেয়ে জনপ্রিয়\",\"source\":\"popular\",\"limit\":6,\"columns\":4}},{\"id\":\"new-arrivals\",\"type\":\"product-rail\",\"variant\":\"food-grid\",\"enabled\":true,\"settings\":{\"heading\":\"NEWLY ADDED-আমাদের নতুন পণ্য\",\"source\":\"new_arrivals\",\"limit\":4,\"columns\":4}},{\"id\":\"cat-homemade\",\"type\":\"product-rail\",\"variant\":\"food-grid\",\"enabled\":true,\"settings\":{\"heading\":\"Homemade-হোমমেড\",\"source\":\"category\",\"limit\":4,\"columns\":4,\"categorySlug\":\"homemade\"}},{\"id\":\"cat-functional-food\",\"type\":\"product-rail\",\"variant\":\"food-grid\",\"enabled\":true,\"settings\":{\"heading\":\"Functional Food-ফাংশনাল ফুড\",\"source\":\"category\",\"limit\":4,\"columns\":4,\"categorySlug\":\"functional-food\"}},{\"id\":\"cat-honey\",\"type\":\"product-rail\",\"variant\":\"food-grid\",\"enabled\":true,\"settings\":{\"heading\":\"Honey-মধু\",\"source\":\"category\",\"limit\":4,\"columns\":4,\"categorySlug\":\"honey\"}},{\"id\":\"banner\",\"type\":\"banner\",\"variant\":\"full-bleed\",\"enabled\":true,\"settings\":{\"heading\":\"PURE GHEE\",\"subheading\":\"উন্নত মানের দুধ থেকে তৈরি, সমৃদ্ধ স্বাদ ও সুগন্ধের খাঁটি ঘি\",\"imageRef\":\"/templates/food/banner-ghee-d.webp\",\"imageRefMobile\":\"/templates/food/banner-ghee-m.webp\",\"href\":\"/products/pure-ghee\"}},{\"id\":\"cat-oil-and-ghee\",\"type\":\"product-rail\",\"variant\":\"food-grid\",\"enabled\":true,\"settings\":{\"heading\":\"Oil & Ghee-তেল ও ঘি\",\"source\":\"category\",\"limit\":4,\"columns\":4,\"categorySlug\":\"oil-and-ghee\"}},{\"id\":\"cat-jaggery\",\"type\":\"product-rail\",\"variant\":\"food-grid\",\"enabled\":true,\"settings\":{\"heading\":\"Jaggery-গুড়\",\"source\":\"category\",\"limit\":4,\"columns\":4,\"categorySlug\":\"jaggery\"}},{\"id\":\"banner-blackseed\",\"type\":\"banner\",\"variant\":\"full-bleed\",\"enabled\":true,\"settings\":{\"heading\":\"BLACK SEED MIX\",\"subheading\":\"প্রাকৃতিক কালোজিরার গুণে তৈরি, অনন্য স্বাদ ও পুষ্টিগুণে ভরপুর স্বাস্থ্যকর মিশ্রণ\",\"imageRef\":\"/templates/food/banner-blackseed-d.webp\",\"imageRefMobile\":\"/templates/food/banner-blackseed-m.webp\",\"href\":\"/products/kalojira-mixed\"}},{\"id\":\"cat-semai\",\"type\":\"product-rail\",\"variant\":\"food-grid\",\"enabled\":true,\"settings\":{\"heading\":\"Semai-সেমাই\",\"source\":\"category\",\"limit\":4,\"columns\":4,\"categorySlug\":\"semai\"}},{\"id\":\"cat-nuts-and-seeds\",\"type\":\"product-rail\",\"variant\":\"food-grid\",\"enabled\":true,\"settings\":{\"heading\":\"Nuts & Seeds-বাদাম ও বীজ\",\"source\":\"category\",\"limit\":4,\"columns\":4,\"categorySlug\":\"nuts-and-seeds\"}}],\"pages\":{\"product\":{\"sections\":[{\"id\":\"product-main\",\"type\":\"product-main\",\"variant\":\"classic\",\"enabled\":true,\"settings\":{}}]},\"category\":{\"sections\":[{\"id\":\"category-main\",\"type\":\"category-main\",\"variant\":\"classic\",\"enabled\":true,\"settings\":{}}]},\"cart\":{\"sections\":[{\"id\":\"cart-main\",\"type\":\"cart-main\",\"variant\":\"classic\",\"enabled\":true,\"settings\":{}}]}}}"),
    ("gur", "{\"schema\":1,\"docType\":\"theme\",\"templateId\":\"gur\",\"templateVersion\":\"1.0.0\",\"revision\":0,\"tokens\":{\"density\":\"comfortable\",\"fontFamily\":\"Anek Bangla\"},\"header\":{\"variant\":\"food-bar\",\"settings\":{\"showSearch\":true,\"showCategories\":true,\"sticky\":true}},\"footer\":{\"variant\":\"food\",\"settings\":{\"showContact\":true,\"showSocial\":true}},\"productCard\":{\"variant\":\"food\",\"settings\":{\"showBadge\":true}},\"checkout\":{\"variant\":\"single-column\",\"settings\":{\"popup\":\"bottom-sheet\",\"mode\":\"page\"}},\"sections\":[{\"id\":\"hero\",\"type\":\"hero\",\"variant\":\"timeline\",\"enabled\":true,\"settings\":{\"heading\":\"খাঁটি খাবার, সরাসরি আপনার ঘরে\",\"subheading\":\"ভেজালমুক্ত ও নিরাপদ খাবার প্রতিটি ঘরে পৌঁছে দেওয়াই আমাদের লক্ষ্য। ক্যাশ অন ডেলিভারিতে সারাদেশে অর্ডার করুন।\",\"ctaLabel\":\"এখনই অর্ডার করুন\",\"ctaHref\":\"/products\"}},{\"id\":\"categories\",\"type\":\"category\",\"variant\":\"snap-row\",\"enabled\":true,\"settings\":{\"heading\":\"ক্যাটাগরি থেকে বেছে নিন\",\"limit\":12}},{\"id\":\"best-sellers\",\"type\":\"product-rail\",\"variant\":\"food-grid\",\"enabled\":true,\"settings\":{\"heading\":\"সবচেয়ে জনপ্রিয়\",\"source\":\"popular\",\"limit\":8,\"columns\":4}},{\"id\":\"banner\",\"type\":\"banner\",\"variant\":\"full-bleed\",\"enabled\":true,\"settings\":{\"heading\":\"সরাসরি উৎস থেকে, মাঝখানে কেউ নেই\",\"href\":\"/products\"}},{\"id\":\"new-arrivals\",\"type\":\"product-rail\",\"variant\":\"food-grid\",\"enabled\":true,\"settings\":{\"heading\":\"নতুন এসেছে\",\"source\":\"new_arrivals\",\"limit\":8,\"columns\":4}},{\"id\":\"editorial\",\"type\":\"rich-text\",\"variant\":\"centered\",\"enabled\":true,\"settings\":{\"heading\":\"কেন আমাদের খাবার?\",\"body\":\"আমরা নিজেরা উৎস থেকে সংগ্রহ করি, যাচাই করে প্যাক করি, তারপর আপনার দরজায় পৌঁছে দিই। কোনো ভেজাল নয়, কোনো লুকোচুরি নয় — যা দেখছেন, ঠিক সেটাই পাবেন।\"}},{\"id\":\"featured\",\"type\":\"product-rail\",\"variant\":\"food-grid\",\"enabled\":true,\"settings\":{\"heading\":\"বিশেষ সংগ্রহ\",\"source\":\"featured\",\"limit\":8,\"columns\":4}},{\"id\":\"reviews\",\"type\":\"testimonials\",\"variant\":\"cards\",\"enabled\":true,\"settings\":{\"heading\":\"ক্রেতারা যা বলছেন\"}},{\"id\":\"faq\",\"type\":\"faq\",\"variant\":\"accordion\",\"enabled\":true,\"settings\":{\"heading\":\"সাধারণ জিজ্ঞাসা\"},\"blocks\":[{\"question\":\"ডেলিভারি পেতে কতদিন লাগবে?\",\"answer\":\"ঢাকার ভিতরে সাধারণত ১–২ দিন, ঢাকার বাইরে ২–৩ দিন। অর্ডারের পর আমরা ফোনে নিশ্চিত করে পাঠিয়ে দিই।\"},{\"question\":\"পেমেন্ট কীভাবে করব?\",\"answer\":\"ক্যাশ অন ডেলিভারি — পণ্য হাতে পেয়ে মূল্য পরিশোধ করুন।\"},{\"question\":\"পণ্যে সমস্যা থাকলে কী হবে?\",\"answer\":\"ডেলিভারির সময় পণ্য যাচাই করে নিন। কোনো সমস্যা থাকলে সঙ্গে সঙ্গে আমাদের জানান, আমরা সমাধান করে দেব।\"}]}],\"pages\":{\"product\":{\"sections\":[{\"id\":\"product-main\",\"type\":\"product-main\",\"variant\":\"classic\",\"enabled\":true,\"settings\":{}}]},\"category\":{\"sections\":[{\"id\":\"category-main\",\"type\":\"category-main\",\"variant\":\"classic\",\"enabled\":true,\"settings\":{}}]},\"cart\":{\"sections\":[{\"id\":\"cart-main\",\"type\":\"cart-main\",\"variant\":\"classic\",\"enabled\":true,\"settings\":{}}]}}}"),
];
