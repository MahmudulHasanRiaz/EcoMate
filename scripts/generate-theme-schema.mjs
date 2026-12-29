#!/usr/bin/env node
/**
 * Theme schema single-source generator (A1).
 *
 * Canonical inputs:
 *   packages/theme-schema/schema.json          (registry data)
 *   packages/theme-schema/theme-schema.logic.ts (validation logic)
 * Generated outputs (never hand-edit; CI drift check):
 *   apps/admin/src/features/channels/websites/theme-schema.generated.ts
 *   apps/admin/src/features/channels/websites/theme-schema.ts (logic copy)
 *   apps/storefront/lib/design-templates/theme-schema.generated.ts
 *   apps/storefront/lib/design-templates/builder-schema.ts (logic copy)
 *   rust/crates/ecomate-domain/src/settings/theme_schema_generated.rs
 *
 * Usage: node scripts/generate-theme-schema.mjs [--check] [--root <dir>]
 * --check exits 1 listing drifted files instead of writing.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const check = args.includes("--check");
const rootIdx = args.indexOf("--root");
const root = rootIdx >= 0
  ? args[rootIdx + 1]
  : join(dirname(fileURLToPath(import.meta.url)), "..");

const schema = JSON.parse(
  readFileSync(join(root, "packages/theme-schema/schema.json"), "utf8"),
);
const logic = readFileSync(
  join(root, "packages/theme-schema/theme-schema.logic.ts"),
  "utf8",
);

const GENERATED_HEADER = `/**
 * GENERATED from packages/theme-schema/schema.json by
 * scripts/generate-theme-schema.mjs — do not hand-edit.
 * Edit the canonical schema, then run the generator.
 */
`;

function tsData() {
  const j = (v) => JSON.stringify(v, null, 2);
  return `${GENERATED_HEADER}
export const MAX_SECTIONS = ${schema.limits.maxSections};
export const MAX_BLOCKS = ${schema.limits.maxBlocks};
export const MAX_DOCUMENT_BYTES = ${schema.limits.maxDocumentBytes};

export const TEMPLATE_IDS = ${j(schema.templates)} as const;

export const PAGE_DEFS = ${j(schema.pages)} as const;

export const TOKEN_KINDS = ${j(schema.tokens)} as const;

export const SECTION_DEFS = ${j(schema.sections)} as const;

export const BLOCK_DEFS = ${j(schema.blocks)} as const;

export const LEGACY_BLOCK_TYPE = ${j(schema.legacyBlockType)} as const;

export const DEFAULT_DOCUMENTS = ${j(schema.defaults)} as const;
`;
}

function rustStr(s) {
  return JSON.stringify(s);
}

function rustSetting(kind) {
  switch (kind.kind) {
    case "text": return `SettingKind::Text(${kind.max})`;
    case "bool": return "SettingKind::Bool";
    case "range": return `SettingKind::Range(${kind.min}, ${kind.max})`;
    case "enum":
      return `SettingKind::Enum(&[${kind.values.map(rustStr).join(", ")}])`;
    case "color": return "SettingKind::Color";
    case "href": return "SettingKind::Href";
    case "imageRef": return "SettingKind::ImageRef";
    case "ref": return "SettingKind::Ref";
    default: throw new Error(`unknown setting kind ${kind.kind}`);
  }
}

function rustSettings(settings) {
  const entries = Object.entries(settings ?? {});
  if (entries.length === 0) return "&[]";
  const inner = entries
    .map(([k, v]) => `(${rustStr(k)}, ${rustSetting(v)})`)
    .join(", ");
  return `&[${inner}]`;
}

function rustData() {
  const sections = schema.sections.map((s) => `    SectionDef {
        kind: ${rustStr(s.type)},
        variants: &[${s.variants.map(rustStr).join(", ")}],
        settings: ${rustSettings(s.settings)},
        block_settings: ${rustSettings(s.blockSettings)},
        landing: ${s.landing},
        accepts_blocks: &[${(s.acceptsBlocks ?? []).map(rustStr).join(", ")}],
        pages: &[${(s.pages ?? []).map(rustStr).join(", ")}],
        engine: ${s.engine === true},
    },`).join("\n");
  const blocks = schema.blocks.map((b) => `    BlockDef {
        kind: ${rustStr(b.type)},
        settings: ${rustSettings(b.settings)},
    },`).join("\n");
  const legacy = Object.entries(schema.legacyBlockType)
    .map(([k, v]) => `    (${rustStr(k)}, ${rustStr(v)}),`)
    .join("\n");
  const defaults = Object.entries(schema.defaults)
    .map(([id, doc]) => `    (${rustStr(id)}, ${rustStr(JSON.stringify(doc))}),`)
    .join("\n");
  const subPages = schema.pages.map((p) => p.id).filter((id) => id !== "home");
  return `//! GENERATED from \`packages/theme-schema/schema.json\` by
//! \`scripts/generate-theme-schema.mjs\` — do not hand-edit.
//! Edit the canonical schema, then run the generator.

use super::theme_document::{BlockDef, SectionDef, SettingKind};

/// Max sections in one page composition.
pub const MAX_SECTIONS: usize = ${schema.limits.maxSections};
/// Max blocks inside one section.
pub const MAX_BLOCKS: usize = ${schema.limits.maxBlocks};
/// Max serialized document size.
pub const MAX_DOCUMENT_BYTES: usize = ${schema.limits.maxDocumentBytes};
/// Published revisions kept for rollback.
pub const MAX_REVISIONS: usize = ${schema.limits.maxRevisions};

/// Known template ids.
#[rustfmt::skip]
pub const TEMPLATE_IDS: &[&str] = &[${schema.templates.map(rustStr).join(", ")}];

/// Page ids with their own document under \`pages\` (home is the
/// top-level \`sections\`).
#[rustfmt::skip]
pub const SUB_PAGE_IDS: &[&str] = &[${subPages.map(rustStr).join(", ")}];

/// Token settings allowlist.
#[rustfmt::skip]
pub const TOKEN_KEYS: &[(&str, SettingKind)] = ${rustSettings(schema.tokens)};

/// The section registry (variants, typed settings, landing and
/// enabled_on pages, engine main flags).
#[rustfmt::skip]
pub const SECTION_DEFS: &[SectionDef] = &[
${sections}
];

/// Reusable theme-block registry (A6).
#[rustfmt::skip]
pub const BLOCK_DEFS: &[BlockDef] = &[
${blocks}
];

/// Legacy untyped blocks (pre-A6) infer type from the section.
#[rustfmt::skip]
pub const LEGACY_BLOCK_TYPES: &[(&str, &str)] = &[
${legacy}
];

/// Default document per template id, as JSON. Classic mirrors
/// today's pages exactly (zero visual change).
#[rustfmt::skip]
pub const DEFAULT_DOCUMENTS_JSON: &[(&str, &str)] = &[
${defaults}
];
`;
}

const outputs = new Map([
  ["apps/admin/src/features/channels/websites/theme-schema.generated.ts", tsData()],
  ["apps/admin/src/features/channels/websites/theme-schema.ts", logic],
  ["apps/storefront/lib/design-templates/theme-schema.generated.ts", tsData()],
  ["apps/storefront/lib/design-templates/builder-schema.ts", logic],
  ["rust/crates/ecomate-domain/src/settings/theme_schema_generated.rs", rustData()],
]);

let drift = 0;
for (const [rel, content] of outputs) {
  const path = join(root, rel);
  const current = existsSync(path) ? readFileSync(path, "utf8") : null;
  if (current === content) continue;
  if (check) {
    drift += 1;
    console.error(`theme schema drift: ${rel} (run: node scripts/generate-theme-schema.mjs)`);
  } else {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    console.log(`generated ${rel}`);
  }
}
if (check && drift > 0) process.exit(1);
if (check) console.log("theme schema: no drift");
