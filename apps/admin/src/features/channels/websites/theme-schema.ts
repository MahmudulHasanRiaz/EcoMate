/**
 * Theme/section-builder schema logic — SINGLE SOURCE (A1).
 * Canonical file: `packages/theme-schema/theme-schema.logic.ts`;
 * `scripts/generate-theme-schema.mjs` copies it verbatim to the
 * admin editor (`theme-schema.ts`) and the storefront
 * (`builder-schema.ts`), and generates the registry data
 * (`theme-schema.generated.ts`) from
 * `packages/theme-schema/schema.json` for both, plus the Rust
 * validation tables (`theme_schema_generated.rs`). Rust is the
 * authority on save/publish; this logic generates the editor
 * form and re-checks at render time (invalid = Classic path,
 * zero visual change). Hand-editing a generated copy fails the
 * CI drift check.
 *
 * Page documents (A2, Shopify JSON-template model): home is the
 * top-level `sections`; product/category/cart compositions live
 * in `pages.<page>.sections`. Each page document carries exactly
 * one engine main section (`product-main` / `category-main` /
 * `cart-main`) — the engine core (gallery/buy, grid/filters,
 * cart lines/totals) whose logic is never document-controlled;
 * composable sections sit around it. Section types declare
 * `pages` (enabled_on): a type may only sit on its pages.
 * A4: checkout is a pinned template group with full design
 * variants (page + popup); fields, validation, totals and
 * payment logic stay 100% engine-owned — a variant only
 * rearranges/restyles engine regions. Checkout is never a
 * canvas section; cart/account are not section types.
 * A6: blocks are reusable theme blocks (BLOCK_DEFS) accepted
 * by named sections; legacy untyped faq/banner blocks migrate
 * by inference (normalizeThemeDocument), never break.
 *
 * Declarative only: no merchant JS/CSS/HTML, nesting cap 2
 * (section -> block), 20 sections/page, 12 blocks, Anek Bangla.
 */
import {
  BLOCK_DEFS as RAW_BLOCK_DEFS,
  DEFAULT_DOCUMENTS as RAW_DEFAULT_DOCUMENTS,
  LEGACY_BLOCK_TYPE as RAW_LEGACY_BLOCK_TYPE,
  MAX_BLOCKS,
  MAX_DOCUMENT_BYTES,
  MAX_SECTIONS,
  PAGE_DEFS as RAW_PAGE_DEFS,
  SECTION_DEFS as RAW_SECTION_DEFS,
  TEMPLATE_IDS as RAW_TEMPLATE_IDS,
  TOKEN_KINDS as RAW_TOKEN_KINDS,
} from "./theme-schema.generated";

export { MAX_BLOCKS, MAX_DOCUMENT_BYTES, MAX_SECTIONS };

export type SettingKind =
  | { kind: "text"; max: number }
  | { kind: "bool" }
  | { kind: "range"; min: number; max: number }
  | { kind: "enum"; values: readonly string[] }
  | { kind: "color" }
  | { kind: "href" }
  | { kind: "imageRef" }
  | { kind: "ref" };

export type PageId = "home" | "product" | "category" | "cart";
/** Pages with their own document under `pages` (home = top-level). */
export type SubPageId = Exclude<PageId, "home">;

export interface PageDef {
  id: PageId;
  label: { en: string; bn: string };
  previewPath: string;
}

export interface SectionDef {
  type: string;
  variants: readonly string[];
  settings: Readonly<Record<string, SettingKind>>;
  blockSettings?: Readonly<Record<string, SettingKind>>;
  landing: boolean;
  /** A6: reusable theme-block types this section accepts. */
  acceptsBlocks?: readonly string[];
  /** enabled_on: pages this type may sit on ([] = pinned group
   *  or landing-only, never a page canvas section). */
  pages: readonly PageId[];
  /** Engine main section: exactly one per page document. */
  engine?: boolean;
  label: { en: string; bn: string };
}

/** A6 reusable theme block (Shopify theme-block model, bounded):
 *  one definition, usable in every section that accepts it. */
export interface BlockDef {
  type: string;
  settings: Readonly<Record<string, SettingKind>>;
  label: { en: string; bn: string };
}

export const TEMPLATE_IDS: readonly string[] = RAW_TEMPLATE_IDS;
export const BLOCK_DEFS: readonly BlockDef[] =
  RAW_BLOCK_DEFS as unknown as readonly BlockDef[];
/** Legacy untyped blocks (pre-A6) infer their type from the section. */
export const LEGACY_BLOCK_TYPE: Readonly<Record<string, string>> =
  RAW_LEGACY_BLOCK_TYPE;

export function blockDef(type: string): BlockDef | undefined {
  return BLOCK_DEFS.find((d) => d.type === type);
}
export const PAGE_DEFS: readonly PageDef[] =
  RAW_PAGE_DEFS as unknown as readonly PageDef[];
export const SECTION_DEFS: readonly SectionDef[] =
  RAW_SECTION_DEFS as unknown as readonly SectionDef[];
export const TOKEN_KINDS: Readonly<Record<string, SettingKind>> =
  RAW_TOKEN_KINDS as unknown as Readonly<Record<string, SettingKind>>;
const DEFAULT_DOCUMENTS: Readonly<Record<string, ThemeDocument>> =
  RAW_DEFAULT_DOCUMENTS as unknown as Readonly<Record<string, ThemeDocument>>;

export function sectionDef(type: string): SectionDef | undefined {
  return SECTION_DEFS.find((d) => d.type === type);
}

export function pageDef(page: PageId): PageDef {
  return PAGE_DEFS.find((p) => p.id === page) ?? PAGE_DEFS[0];
}

/** Engine main section type for a sub-page (`product-main`, …). */
export function engineTypeForPage(page: SubPageId): string {
  return `${page}-main`;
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
  /** Home composition. */
  sections: ThemeSection[];
  /** Product/category/cart compositions (A2). Absent on
   *  documents saved before A2 = template default page docs. */
  pages?: Partial<Record<SubPageId, { sections: ThemeSection[] }>>;
  publishedAt?: string;
  publishedBy?: string;
}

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

type SectionContext = PageId | "landing" | "group";

function checkSection(
  path: string,
  section: any,
  context: SectionContext,
  errors: string[],
): void {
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
  if (["cart", "account"].includes(type)
    || (type === "checkout" && context !== "group")) {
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
  if (context === "landing") {
    if (!def.landing) errors.push(`${path}.type: ${type} not allowed on landing`);
  } else if (context !== "group") {
    if (type === "order-form") {
      errors.push(`${path}.type: order-form is landing-only`);
    } else if (!def.pages.includes(context)) {
      errors.push(`${path}.type: ${type} not allowed on ${context} page`);
    }
  }
  if (!def.variants.includes(section.variant)) {
    errors.push(`${path}.variant: unknown variant ${JSON.stringify(section.variant)} for ${type}`);
  }
  if (section.enabled !== undefined && typeof section.enabled !== "boolean") {
    errors.push(`${path}.enabled: must be boolean`);
  }
  if (def.engine && section.enabled === false) {
    errors.push(`${path}.enabled: ${type} cannot be disabled`);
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

function checkSectionList(
  path: string,
  sections: unknown,
  context: SectionContext,
  errors: string[],
): void {
  if (!Array.isArray(sections)) {
    errors.push(`${path}: must be an array`);
    return;
  }
  if (sections.length > MAX_SECTIONS) {
    errors.push(`${path}: over ${MAX_SECTIONS} sections`);
  }
  const ids = new Set<string>();
  let orderForms = 0;
  let engineCount = 0;
  sections.forEach((section: any, i: number) => {
    checkSection(`${path}[${i}]`, section, context, errors);
    if (typeof section?.id === "string") {
      if (ids.has(section.id)) {
        errors.push(`${path}[${i}].id: duplicate id ${JSON.stringify(section.id)}`);
      }
      ids.add(section.id);
    }
    if (section?.type === "order-form") orderForms += 1;
    if (context !== "home" && context !== "landing" && context !== "group"
      && section?.type === engineTypeForPage(context)) {
      engineCount += 1;
    }
  });
  if (orderForms > 1) errors.push(`${path}: at most one order-form`);
  if (context !== "home" && context !== "landing" && context !== "group"
    && engineCount !== 1) {
    errors.push(
      `${path}: exactly one ${engineTypeForPage(context)} section required`,
    );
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
      "header", "footer", "productCard", "checkout", "sections", "pages",
      "publishedAt", "publishedBy"].includes(key)) {
      errors.push(`${key}: unknown key`);
    }
  }
  if (obj.schema !== 1) errors.push("schema: must be 1");
  const docType = obj.docType ?? "theme";
  if (!["theme", "landing"].includes(docType)) errors.push("docType: must be theme or landing");
  const landing = docType === "landing";
  if (!TEMPLATE_IDS.includes(obj.templateId)) {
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
      checkSection(group, { id: type, type, ...obj[group] }, "group", errors);
    }
  }
  checkSectionList("sections", obj.sections, landing ? "landing" : "home", errors);
  if (obj.pages !== undefined) {
    if (landing) errors.push("pages: not allowed on landing");
    if (!obj.pages || typeof obj.pages !== "object" || Array.isArray(obj.pages)) {
      errors.push("pages: must be an object");
    } else {
      for (const [page, pageDoc] of Object.entries(obj.pages as Record<string, any>)) {
        if (!["product", "category", "cart"].includes(page)) {
          errors.push(`pages.${page}: unknown page`);
          continue;
        }
        if (!pageDoc || typeof pageDoc !== "object" || Array.isArray(pageDoc)) {
          errors.push(`pages.${page}: must be an object`);
          continue;
        }
        for (const key of Object.keys(pageDoc)) {
          if (key !== "sections") errors.push(`pages.${page}.${key}: unknown key`);
        }
        checkSectionList(
          `pages.${page}.sections`,
          pageDoc.sections,
          page as SubPageId,
          errors,
        );
      }
    }
  }
  return errors;
}

/** Valid document or null (render-time gate: null = Classic path). */
export function parseThemeDocument(doc: unknown): ThemeDocument | null {
  return validateThemeDocument(doc).length === 0 ? (doc as ThemeDocument) : null;
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Default composition; Classic mirrors today's pages exactly. */
export function defaultThemeDocument(templateId: string): ThemeDocument {
  return clone(DEFAULT_DOCUMENTS[templateId] ?? DEFAULT_DOCUMENTS.classic);
}

/** Sections composing one page. A document saved before page
 *  documents existed falls back to the template default page
 *  composition (engine main only = today's page, unchanged). */
export function pageSections(doc: ThemeDocument, page: PageId): ThemeSection[] {
  if (page === "home") return doc.sections;
  const own = doc.pages?.[page]?.sections;
  if (own) return own;
  return clone(defaultThemeDocument(doc.templateId).pages?.[page]?.sections ?? []);
}

/** New document with one page's composition replaced. */
export function withPageSections(
  doc: ThemeDocument,
  page: PageId,
  sections: ThemeSection[],
): ThemeDocument {
  if (page === "home") return { ...doc, sections };
  return {
    ...doc,
    pages: { ...doc.pages, [page]: { sections } },
  };
}

/** Enabled sections of one page in document order. */
export function enabledSections(
  doc: ThemeDocument,
  page: PageId = "home",
): ThemeSection[] {
  return pageSections(doc, page).filter(
    (s) => s.enabled !== false && s.variant !== "none",
  );
}

/** A6 migration: legacy untyped blocks gain their inferred type;
 *  a missing checkout group gains the Classic design. Pure: the
 *  input document is never mutated, stored docs keep validating
 *  with or without this pass. Page documents included. */
export function normalizeThemeDocument(doc: ThemeDocument): ThemeDocument {
  const next: ThemeDocument = clone(doc);
  next.checkout ??= { variant: "classic-split", settings: { popup: "center" } };
  const lists = [
    next.sections ?? [],
    ...Object.values(next.pages ?? {}).map((p) => p?.sections ?? []),
  ];
  for (const sections of lists) {
    for (const section of sections) {
      for (const block of section.blocks ?? []) {
        block.type ??= LEGACY_BLOCK_TYPE[section.type];
        if (block.type === undefined) delete block.type;
      }
    }
  }
  return next;
}
