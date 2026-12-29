/**
 * Section-builder schema (Builder S3 editor copy) — mirror of
 * the Rust authority
 * `rust/crates/ecomate-domain/src/settings/theme_document.rs`.
 * Rust validates on save/publish; this mirror generates the
 * this editor form; the storefront copy re-checks at render time so an
 * invalid document can never render (defence in depth: invalid
 * = Classic path, zero visual change).
 *
 * Declarative only: no merchant JS/CSS/HTML, nesting cap 2
 * (section -> block), 20 sections, 12 blocks, Anek Bangla only.
 * A4 (Boss 2026-12-29, WooCommerce model): checkout is a pinned
 * template group with full design variants (page + popup);
 * fields, validation, totals and payment logic stay 100%
 * engine-owned — a variant only rearranges/restyles engine
 * regions, it can never add/remove/reorder fields. Checkout is
 * still never a canvas section; cart/account stay token-only.
 * A6: blocks are reusable theme blocks (BLOCK_DEFS) accepted by
 * named sections; legacy untyped faq/banner blocks migrate by
 * inference (normalizeThemeDocument), never break.
 */

export type SettingKind =
  | { kind: "text"; max: number }
  | { kind: "bool" }
  | { kind: "range"; min: number; max: number }
  | { kind: "enum"; values: readonly string[] }
  | { kind: "color" }
  | { kind: "href" }
  | { kind: "imageRef" }
  | { kind: "ref" };

export interface SectionDef {
  type: string;
  variants: readonly string[];
  settings: Readonly<Record<string, SettingKind>>;
  blockSettings?: Readonly<Record<string, SettingKind>>;
  /** A6: reusable theme-block types this section accepts. */
  acceptsBlocks?: readonly string[];
  landing: boolean;
  label: { en: string; bn: string };
}

/** A6 reusable theme block (Shopify theme-block model, bounded):
 *  one definition, usable in every section that accepts it. */
export interface BlockDef {
  type: string;
  settings: Readonly<Record<string, SettingKind>>;
  label: { en: string; bn: string };
}

const text = (max: number): SettingKind => ({ kind: "text", max });
const bool: SettingKind = { kind: "bool" };
const range = (min: number, max: number): SettingKind => ({ kind: "range", min, max });
const en = (values: readonly string[]): SettingKind => ({ kind: "enum", values });
const href: SettingKind = { kind: "href" };
const imageRef: SettingKind = { kind: "imageRef" };
const ref: SettingKind = { kind: "ref" };

export const MAX_SECTIONS = 20;
export const MAX_BLOCKS = 12;
export const MAX_DOCUMENT_BYTES = 64 * 1024;

export const SECTION_DEFS: readonly SectionDef[] = [
  { type: "header", variants: ["classic-bar", "search-first", "minimal-center", "mega-menu", "food-bar"],
    settings: { showSearch: bool, showCategories: bool, sticky: bool }, landing: false,
    label: { en: "Header", bn: "হেডার" } },
  { type: "footer", variants: ["classic", "compact-contact", "mega-links", "food"],
    settings: { showContact: bool, showSocial: bool }, landing: false,
    label: { en: "Footer", bn: "ফুটার" } },
  { type: "hero", variants: ["slideshow", "split", "search-hero", "banner-strip", "none", "timeline"],
    settings: { heading: text(120), subheading: text(240), ctaLabel: text(60), ctaHref: href, imageRef },
    landing: true, label: { en: "Hero", bn: "হিরো" } },
  { type: "category", variants: ["image-row", "grid-icons", "chips-scroll", "mega-grid", "snap-row"],
    settings: { heading: text(120), limit: range(1, 24) }, landing: true,
    label: { en: "Categories", bn: "ক্যাটাগরি" } },
  { type: "product-rail", variants: ["carousel", "grid", "list-compact", "featured-large", "food-grid"],
    settings: { heading: text(120), source: en(["featured", "new_arrivals", "popular", "category"]),
      categoryId: ref, limit: range(1, 24), columns: range(2, 5) }, landing: true,
    label: { en: "Products", bn: "পণ্য" } },
  { type: "product-card", variants: ["fashion-large", "compact-price", "list-row", "badge-heavy", "food"],
    settings: { showBadge: bool, showRating: bool }, landing: false,
    label: { en: "Product card", bn: "পণ্যের কার্ড" } },
  { type: "banner", variants: ["full-bleed", "split-2", "strip"],
    settings: { heading: text(120), imageRef, href },
    blockSettings: { heading: text(120), imageRef, href },
    acceptsBlocks: ["banner-tile"], landing: true,
    label: { en: "Banner", bn: "ব্যানার" } },
  { type: "brand-row", variants: ["classic-brands", "logo-strip"],
    settings: { heading: text(120) }, landing: false, label: { en: "Brands", bn: "ব্র্যান্ড" } },
  { type: "combo-deals", variants: ["classic-combo", "grid"],
    settings: { heading: text(120) }, landing: false, label: { en: "Combos", bn: "কম্বো" } },
  { type: "testimonials", variants: ["classic", "cards"],
    settings: { heading: text(120) }, landing: true, label: { en: "Reviews", bn: "রিভিউ" } },
  { type: "faq", variants: ["accordion", "list"],
    settings: { heading: text(120) },
    blockSettings: { question: text(200), answer: text(1000) },
    acceptsBlocks: ["faq-item"], landing: true,
    label: { en: "FAQ", bn: "জিজ্ঞাসা" } },
  { type: "rich-text", variants: ["plain", "centered"],
    settings: { heading: text(120), body: text(2000) },
    // Editor field union for accepted blocks; validation is per
    // block type against BLOCK_DEFS, never this union.
    blockSettings: { heading: text(120), body: text(2000),
      question: text(200), answer: text(1000), label: text(60), href },
    acceptsBlocks: ["text-block", "cta-block", "faq-item"], landing: true,
    label: { en: "Text", bn: "লেখা" } },
  { type: "newsletter", variants: ["inline", "card"],
    settings: { heading: text(120), buttonLabel: text(60) }, landing: false,
    label: { en: "Newsletter", bn: "নিউজলেটার" } },
  { type: "order-form", variants: ["cod"],
    settings: { productId: ref, showNote: bool, showEmail: bool }, landing: true,
    label: { en: "Order form", bn: "অর্ডার ফর্ম" } },
  // A4 pinned group only (never a canvas section): full checkout
  // design variants, engine fields/logic untouched. `popup` styles
  // the payment popup checkout surface the same way.
  { type: "checkout", variants: ["classic-split", "single-column", "summary-first"],
    settings: { popup: en(["center", "bottom-sheet", "full-screen"]) }, landing: false,
    label: { en: "Checkout", bn: "চেকআউট" } },
];

export const BLOCK_DEFS: readonly BlockDef[] = [
  { type: "faq-item", settings: { question: text(200), answer: text(1000) },
    label: { en: "Question", bn: "প্রশ্ন" } },
  { type: "banner-tile", settings: { heading: text(120), imageRef, href },
    label: { en: "Banner tile", bn: "ব্যানার টাইল" } },
  { type: "text-block", settings: { heading: text(120), body: text(2000) },
    label: { en: "Text block", bn: "লেখা ব্লক" } },
  { type: "cta-block", settings: { label: text(60), href },
    label: { en: "Button", bn: "বাটন" } },
];

export function blockDef(type: string): BlockDef | undefined {
  return BLOCK_DEFS.find((d) => d.type === type);
}

/** Legacy untyped blocks (pre-A6) infer their type from the section. */
export const LEGACY_BLOCK_TYPE: Readonly<Record<string, string>> = {
  faq: "faq-item",
  banner: "banner-tile",
};

export function sectionDef(type: string): SectionDef | undefined {
  return SECTION_DEFS.find((d) => d.type === type);
}

export interface ThemeSection {
  id: string;
  type: string;
  variant: string;
  enabled: boolean;
  settings: Record<string, unknown>;
  blocks?: ThemeBlock[];
}

/** A6 theme block: typed, reusable; legacy blocks may omit type. */
export interface ThemeBlock {
  id?: string;
  type?: string;
  [key: string]: unknown;
}

export interface ThemeDocument {
  schema: 1;
  docType: "theme" | "landing";
  templateId: string;
  templateVersion: string;
  revision: number;
  tokens?: Record<string, unknown>;
  header?: { variant: string; settings: Record<string, unknown> };
  footer?: { variant: string; settings: Record<string, unknown> };
  productCard?: { variant: string; settings: Record<string, unknown> };
  /** A4 pinned checkout design (variant + popup style). */
  checkout?: { variant: string; settings: Record<string, unknown> };
  sections: ThemeSection[];
  publishedAt?: string;
  publishedBy?: string;
}

const TOKEN_KINDS: Record<string, SettingKind> = {
  primary: { kind: "color" }, primaryDark: { kind: "color" },
  accent: { kind: "color" }, text: { kind: "color" },
  bg: { kind: "color" }, border: { kind: "color" },
  radiusCardPx: range(0, 24),
  density: en(["comfortable", "compact"]),
  fontFamily: en(["Anek Bangla"]),
};

function settingOk(kind: SettingKind, value: unknown): boolean {
  switch (kind.kind) {
    case "text":
      return typeof value === "string" && value.length <= kind.max
        && !/[<>`]/.test(value) && !/javascript:/i.test(value);
    case "bool": return typeof value === "boolean";
    case "range":
      return typeof value === "number" && Number.isInteger(value)
        && value >= kind.min && value <= kind.max;
    case "enum": return typeof value === "string" && kind.values.includes(value);
    case "color": return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value);
    case "href":
      return typeof value === "string" && value.length <= 500
        && ((value.startsWith("/") && !value.startsWith("//")) || value.startsWith("https://"))
        && !/[<>"' \\]/.test(value);
    case "imageRef":
      return typeof value === "string" && value.length <= 1000
        && (value.startsWith("/") || value.startsWith("https://") || !value.includes(":"))
        && !/[<>"' \\]/.test(value) && !/^data:/i.test(value);
    case "ref":
      return typeof value === "string" && value.length > 0 && value.length <= 128
        && !/[<> ]/.test(value);
  }
}

function checkSettings(
  path: string,
  defs: Readonly<Record<string, SettingKind>>,
  settings: Record<string, unknown>,
  errors: string[],
): void {
  for (const [key, value] of Object.entries(settings)) {
    const kind = defs[key];
    if (!kind) errors.push(`${path}.${key}: unknown setting`);
    else if (!settingOk(kind, value)) errors.push(`${path}.${key}: invalid value`);
  }
}

function checkSection(path: string, section: any, landing: boolean, errors: string[], pinned = false): void {
  if (!section || typeof section !== "object" || Array.isArray(section)) {
    errors.push(`${path}: must be an object`);
    return;
  }
  for (const key of Object.keys(section)) {
    if (!["id", "type", "variant", "enabled", "settings", "blocks"].includes(key)) {
      errors.push(`${path}.${key}: unknown key`);
    }
  }
  if (typeof section.id !== "string" || !/^[a-z0-9-]{1,64}$/.test(section.id)) {
    errors.push(`${path}.id: invalid id`);
  }
  const type = typeof section.type === "string" ? section.type : "";
  if (["cart", "account"].includes(type) || (type === "checkout" && !pinned)) {
    // Checkout design lives in the pinned group (A4); it is never
    // a canvas section, so fields/logic cannot be rearranged away.
    errors.push(`${path}.type: ${type} is not a section`);
    return;
  }
  const def = sectionDef(type);
  if (!def) {
    errors.push(`${path}.type: unknown section type ${JSON.stringify(type)}`);
    return;
  }
  if (landing && !def.landing) errors.push(`${path}.type: ${type} not allowed on landing`);
  if (!landing && type === "order-form") errors.push(`${path}.type: order-form is landing-only`);
  if (!def.variants.includes(section.variant)) {
    errors.push(`${path}.variant: unknown variant ${JSON.stringify(section.variant)} for ${type}`);
  }
  if (section.enabled !== undefined && typeof section.enabled !== "boolean") {
    errors.push(`${path}.enabled: must be boolean`);
  }
  if (section.settings !== undefined) {
    if (!section.settings || typeof section.settings !== "object" || Array.isArray(section.settings)) {
      errors.push(`${path}.settings: must be an object`);
    } else {
      checkSettings(`${path}.settings`, def.settings, section.settings, errors);
    }
  }
  if (section.blocks !== undefined) {
    if (!Array.isArray(section.blocks)) {
      errors.push(`${path}.blocks: must be an array`);
    } else {
      if (!def.acceptsBlocks?.length) errors.push(`${path}.blocks: ${type} takes no blocks`);
      if (section.blocks.length > MAX_BLOCKS) errors.push(`${path}.blocks: over ${MAX_BLOCKS} blocks`);
      section.blocks.forEach((block: any, i: number) => {
        const bp = `${path}.blocks[${i}]`;
        if (!block || typeof block !== "object") {
          errors.push(`${bp}: must be an object`);
          return;
        }
        if ("blocks" in block || "sections" in block) {
          errors.push(`${bp}: nesting deeper than 2`);
        }
        const { id: _id, blocks: _b, sections: _s, type: blockType, ...rest } = block;
        // A6: typed block validates against its own definition and
        // must be accepted by this section; legacy untyped blocks
        // infer from the section (migration, never a break).
        const resolved = typeof blockType === "string" ? blockType : LEGACY_BLOCK_TYPE[type];
        if (!resolved) {
          errors.push(`${bp}.type: block type required`);
        } else if (!blockDef(resolved)) {
          errors.push(`${bp}.type: unknown block type ${JSON.stringify(resolved)}`);
        } else if (!def.acceptsBlocks?.includes(resolved)) {
          errors.push(`${bp}.type: ${resolved} not accepted by ${type}`);
        } else {
          checkSettings(bp, blockDef(resolved)!.settings, rest, errors);
        }
      });
    }
  }
}

/** Validate a document; returns every problem (empty = valid). */
export function validateThemeDocument(doc: unknown): string[] {
  const errors: string[] = [];
  if (JSON.stringify(doc ?? null).length > MAX_DOCUMENT_BYTES) {
    errors.push(`document over ${MAX_DOCUMENT_BYTES} bytes`);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return ["document must be an object"];
  }
  const obj = doc as Record<string, any>;
  for (const key of Object.keys(obj)) {
    if (!["schema", "docType", "templateId", "templateVersion", "revision", "tokens",
      "header", "footer", "productCard", "checkout", "sections", "publishedAt", "publishedBy"].includes(key)) {
      errors.push(`${key}: unknown key`);
    }
  }
  if (obj.schema !== 1) errors.push("schema: must be 1");
  const docType = obj.docType ?? "theme";
  if (!["theme", "landing"].includes(docType)) errors.push("docType: must be theme or landing");
  const landing = docType === "landing";
  if (!["classic", "essential", "food", "gur"].includes(obj.templateId)) {
    errors.push(`templateId: unknown template ${JSON.stringify(obj.templateId)}`);
  }
  if (obj.tokens !== undefined) {
    if (!obj.tokens || typeof obj.tokens !== "object") errors.push("tokens: must be an object");
    else checkSettings("tokens", TOKEN_KINDS, obj.tokens, errors);
  }
  for (const group of ["header", "footer", "productCard", "checkout"] as const) {
    if (obj[group] !== undefined) {
      if (landing) errors.push(`${group}: not allowed on landing`);
      const type = group === "productCard" ? "product-card" : group;
      checkSection(group, { id: type, type, ...obj[group] }, false, errors, true);
    }
  }
  if (!Array.isArray(obj.sections)) {
    errors.push("sections: must be an array");
  } else {
    if (obj.sections.length > MAX_SECTIONS) errors.push(`sections: over ${MAX_SECTIONS} sections`);
    const ids = new Set<string>();
    let orderForms = 0;
    obj.sections.forEach((section: any, i: number) => {
      checkSection(`sections[${i}]`, section, landing, errors);
      if (typeof section?.id === "string") {
        if (ids.has(section.id)) errors.push(`sections[${i}].id: duplicate id ${JSON.stringify(section.id)}`);
        ids.add(section.id);
      }
      if (section?.type === "order-form") orderForms += 1;
    });
    if (orderForms > 1) errors.push("sections: at most one order-form");
  }
  return errors;
}

/** Valid document or null (render-time gate: null = Classic path). */
export function parseThemeDocument(doc: unknown): ThemeDocument | null {
  return validateThemeDocument(doc).length === 0 ? (doc as ThemeDocument) : null;
}

/** Default composition; Classic mirrors today's home exactly. */
export function defaultThemeDocument(templateId: string): ThemeDocument {
  if (templateId === "food" || templateId === "gur") {
    // Food Lover website / Gur Lover landing composition (Boss
    // 2026-12-29): timeline hero, snap categories, food rails.
    // Content is tenant config (hero slides, catalogue, brand);
    // absent config hides the section, never a placeholder.
    return {
      schema: 1, docType: "theme", templateId, templateVersion: "1.0.0",
      revision: 0, tokens: { density: "comfortable", fontFamily: "Anek Bangla" },
      header: { variant: "food-bar", settings: { showSearch: true, showCategories: true, sticky: true } },
      footer: { variant: "food", settings: { showContact: true, showSocial: true } },
      productCard: { variant: "food", settings: { showBadge: true } },
      checkout: { variant: "single-column", settings: { popup: "bottom-sheet" } },
      sections: [
        { id: "hero", type: "hero", variant: "timeline", enabled: true,
          settings: { heading: "খাঁটি খাবার, সরাসরি আপনার ঘরে",
            subheading: "ভেজালমুক্ত ও নিরাপদ খাবার প্রতিটি ঘরে পৌঁছে দেওয়াই আমাদের লক্ষ্য। ক্যাশ অন ডেলিভারিতে সারাদেশে অর্ডার করুন।",
            ctaLabel: "এখনই অর্ডার করুন", ctaHref: "/products" } },
        { id: "categories", type: "category", variant: "snap-row", enabled: true,
          settings: { heading: "ক্যাটাগরি থেকে বেছে নিন", limit: 12 } },
        { id: "best-sellers", type: "product-rail", variant: "food-grid", enabled: true,
          settings: { heading: "সবচেয়ে জনপ্রিয়", source: "popular", limit: 8, columns: 4 } },
        { id: "banner", type: "banner", variant: "full-bleed", enabled: true,
          settings: { heading: "সরাসরি উৎস থেকে, মাঝখানে কেউ নেই", href: "/products" } },
        { id: "new-arrivals", type: "product-rail", variant: "food-grid", enabled: true,
          settings: { heading: "নতুন এসেছে", source: "new_arrivals", limit: 8, columns: 4 } },
        { id: "editorial", type: "rich-text", variant: "centered", enabled: true,
          settings: { heading: "কেন আমাদের খাবার?",
            body: "আমরা নিজেরা উৎস থেকে সংগ্রহ করি, যাচাই করে প্যাক করি, তারপর আপনার দরজায় পৌঁছে দিই। কোনো ভেজাল নয়, কোনো লুকোচুরি নয় — যা দেখছেন, ঠিক সেটাই পাবেন।" } },
        { id: "featured", type: "product-rail", variant: "food-grid", enabled: true,
          settings: { heading: "বিশেষ সংগ্রহ", source: "featured", limit: 8, columns: 4 } },
        { id: "reviews", type: "testimonials", variant: "cards", enabled: true,
          settings: { heading: "ক্রেতারা যা বলছেন" } },
        { id: "faq", type: "faq", variant: "accordion", enabled: true,
          settings: { heading: "সাধারণ জিজ্ঞাসা" },
          blocks: [
            { question: "ডেলিভারি পেতে কতদিন লাগবে?",
              answer: "ঢাকার ভিতরে সাধারণত ১–২ দিন, ঢাকার বাইরে ২–৩ দিন। অর্ডারের পর আমরা ফোনে নিশ্চিত করে পাঠিয়ে দিই।" },
            { question: "পেমেন্ট কীভাবে করব?",
              answer: "ক্যাশ অন ডেলিভারি — পণ্য হাতে পেয়ে মূল্য পরিশোধ করুন।" },
            { question: "পণ্যে সমস্যা থাকলে কী হবে?",
              answer: "ডেলিভারির সময় পণ্য যাচাই করে নিন। কোনো সমস্যা থাকলে সঙ্গে সঙ্গে আমাদের জানান, আমরা সমাধান করে দেব।" },
          ] },
      ],
    };
  }
  if (templateId === "essential") {
    return {
      schema: 1, docType: "theme", templateId: "essential", templateVersion: "1.0.0",
      revision: 0, tokens: { density: "compact", fontFamily: "Anek Bangla" },
      header: { variant: "search-first", settings: { showSearch: true } },
      footer: { variant: "classic", settings: {} },
      productCard: { variant: "compact-price", settings: {} },
      checkout: { variant: "classic-split", settings: { popup: "center" } },
      sections: [
        { id: "categories", type: "category", variant: "grid-icons", enabled: true, settings: { limit: 12 } },
        { id: "featured", type: "product-rail", variant: "grid", enabled: true,
          settings: { heading: "Featured Products", source: "featured", limit: 10, columns: 5 } },
        { id: "hero", type: "hero", variant: "slideshow", enabled: true, settings: {} },
        { id: "combos", type: "combo-deals", variant: "classic-combo", enabled: true, settings: {} },
      ],
    };
  }
  return {
    schema: 1, docType: "theme", templateId: "classic", templateVersion: "1.0.0",
    revision: 0, tokens: { density: "comfortable", fontFamily: "Anek Bangla" },
    header: { variant: "classic-bar", settings: { showSearch: true } },
    footer: { variant: "classic", settings: {} },
    productCard: { variant: "fashion-large", settings: {} },
    checkout: { variant: "classic-split", settings: { popup: "center" } },
    sections: [
      { id: "hero", type: "hero", variant: "slideshow", enabled: true, settings: {} },
      { id: "categories", type: "category", variant: "image-row", enabled: true, settings: {} },
      { id: "featured", type: "product-rail", variant: "grid", enabled: true,
        settings: { heading: "Featured Products", source: "featured", limit: 4, columns: 4 } },
      { id: "brands", type: "brand-row", variant: "classic-brands", enabled: true, settings: {} },
      { id: "new-arrivals", type: "product-rail", variant: "grid", enabled: true,
        settings: { heading: "New Arrivals", source: "new_arrivals", limit: 4, columns: 4 } },
      { id: "combos", type: "combo-deals", variant: "classic-combo", enabled: true, settings: {} },
      { id: "popular", type: "product-rail", variant: "grid", enabled: true,
        settings: { heading: "Popular Items", source: "popular", limit: 4, columns: 4 } },
      { id: "reviews", type: "testimonials", variant: "classic", enabled: true, settings: {} },
    ],
  };
}

/** Enabled sections in document order (empty/disabled = hidden). */
export function enabledSections(doc: ThemeDocument): ThemeSection[] {
  return doc.sections.filter((s) => s.enabled !== false && s.variant !== "none");
}

/** A6 migration: legacy untyped blocks gain their inferred type;
 *  a missing checkout group gains the Classic design. Pure: the
 *  input document is never mutated, stored docs keep validating
 *  with or without this pass. */
export function normalizeThemeDocument(doc: ThemeDocument): ThemeDocument {
  const next: ThemeDocument = JSON.parse(JSON.stringify(doc));
  next.checkout ??= { variant: "classic-split", settings: { popup: "center" } };
  for (const section of next.sections ?? []) {
    for (const block of section.blocks ?? []) {
      block.type ??= LEGACY_BLOCK_TYPE[section.type];
      if (block.type === undefined) delete block.type;
    }
  }
  return next;
}
