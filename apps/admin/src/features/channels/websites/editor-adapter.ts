/**
 * Thin editor-adapter (plan §12): EcoMate theme document <-> Puck
 * data. The document format is EcoMate's own schema
 * (theme-schema.ts / Rust theme_document.rs) — never Puck's.
 * Puck is only the editor shell; if it is replaced, this file is
 * the only mapping that changes and no stored data migrates.
 *
 * Mapping:
 * - sections[] -> Puck content[] ({ type, props: { id, variant,
 *   enabled, ...settings, blocks? } }); settings flatten into
 *   props so Puck fields edit them directly. No setting key in
 *   the registry collides with id/variant/enabled/blocks.
 * - everything else (schema, docType, template, revision, tokens,
 *   header/footer/productCard/checkout groups, publish stamps) rides in
 *   root.props.ecomate untouched — header/footer/card are pinned
 *   groups edited outside the canvas, never canvas sections.
 *
 * Round-trip is lossless for valid documents (enabled omitted is
 * normalised to explicit true — same meaning, validator-equal).
 * Pure functions, no Puck import: unit-testable and leak-free.
 */
import {
  SECTION_DEFS,
  type SectionDef,
  type SettingKind,
  type ThemeDocument,
  type ThemeSection,
} from './theme-schema'

export interface PuckContentItem {
  type: string
  props: Record<string, unknown> & { id: string }
}

export interface PuckDataLike {
  content: PuckContentItem[]
  root: { props: { ecomate: Record<string, unknown> } }
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T

export function toPuckData(doc: ThemeDocument): PuckDataLike {
  const { sections, ...rest } = doc
  return {
    content: sections.map((s) => ({
      type: s.type,
      props: {
        id: s.id,
        variant: s.variant,
        enabled: s.enabled ?? true,
        ...clone(s.settings ?? {}),
        ...(s.blocks !== undefined ? { blocks: clone(s.blocks) } : {}),
      },
    })),
    root: { props: { ecomate: clone(rest) as Record<string, unknown> } },
  }
}

export function fromPuckData(data: PuckDataLike): ThemeDocument {
  const sections: ThemeSection[] = (data.content ?? []).map((item) => {
    const { id, variant, enabled, blocks, ...settings } = item.props ?? {}
    // Puck may leave cleared fields as undefined; EcoMate schema
    // treats absent = unset, so drop undefined rather than store it.
    for (const k of Object.keys(settings)) {
      if (settings[k] === undefined) delete settings[k]
    }
    const section: ThemeSection = {
      id: String(id ?? ''),
      type: item.type,
      variant: String(variant ?? ''),
      enabled: enabled !== false,
      settings,
    }
    if (blocks !== undefined) {
      section.blocks = (Array.isArray(blocks) ? blocks : []).map((b) => {
        const block = { ...(b as Record<string, unknown>) }
        for (const k of Object.keys(block)) {
          if (block[k] === undefined) delete block[k]
        }
        return block
      })
    }
    return section
  })
  return {
    ...(clone(data.root?.props?.ecomate ?? {}) as Omit<ThemeDocument, 'sections'>),
    sections,
  } as ThemeDocument
}

/** Canvas-addable section types: pinned groups (header/footer/
 *  product-card), newsletter (no subscribe endpoint yet) and
 *  order-form (landing-only) never enter the theme canvas. */
export function addableDefs(docType: 'theme' | 'landing'): SectionDef[] {
  return SECTION_DEFS.filter((d) =>
    docType === 'landing'
      ? d.landing
      : !['header', 'footer', 'product-card', 'checkout', 'order-form', 'newsletter'].includes(d.type),
  )
}

export type EditorLang = 'en' | 'bn'

const FIELD_LABELS: Record<string, { en: string; bn: string }> = {
  variant: { en: 'Style', bn: 'স্টাইল' },
  enabled: { en: 'Show', bn: 'দেখান' },
  heading: { en: 'Heading', bn: 'শিরোনাম' },
  subheading: { en: 'Subheading', bn: 'উপ-শিরোনাম' },
  body: { en: 'Text', bn: 'লেখা' },
  ctaLabel: { en: 'Button', bn: 'বাটন' },
  ctaHref: { en: 'Button link', bn: 'বাটনের লিংক' },
  href: { en: 'Link', bn: 'লিংক' },
  imageRef: { en: 'Image', bn: 'ছবি' },
  limit: { en: 'Count', bn: 'সংখ্যা' },
  columns: { en: 'Columns', bn: 'কলাম' },
  source: { en: 'Source', bn: 'উৎস' },
  categoryId: { en: 'Category', bn: 'ক্যাটাগরি' },
  productId: { en: 'Product', bn: 'পণ্য' },
  question: { en: 'Question', bn: 'প্রশ্ন' },
  answer: { en: 'Answer', bn: 'উত্তর' },
  buttonLabel: { en: 'Button', bn: 'বাটন' },
  showSearch: { en: 'Search', bn: 'সার্চ' },
  showCategories: { en: 'Categories', bn: 'ক্যাটাগরি' },
  showContact: { en: 'Contact', bn: 'যোগাযোগ' },
  showSocial: { en: 'Social', bn: 'সোশ্যাল' },
  showBadge: { en: 'Badge', bn: 'ব্যাজ' },
  showRating: { en: 'Rating', bn: 'রেটিং' },
  showNote: { en: 'Note', bn: 'নোট' },
  showEmail: { en: 'Email', bn: 'ইমেইল' },
  sticky: { en: 'Sticky', bn: 'স্টিকি' },
  blocks: { en: 'Items', bn: 'আইটেম' },
  type: { en: 'Block type', bn: 'ব্লকের ধরন' },
  label: { en: 'Button', bn: 'বাটন' },
  popup: { en: 'Popup checkout', bn: 'পপআপ চেকআউট' },
}

export function fieldLabel(name: string, lang: EditorLang): string {
  return FIELD_LABELS[name]?.[lang] ?? name.replace(/([a-z])([A-Z])/g, '$1 $2')
}

/** EcoMate setting kind -> Puck field descriptor (plain data;
 *  puck-editor.tsx attaches renderers). No merchant JS/CSS/HTML
 *  field exists by construction: kinds come from the registry. */
export function puckField(name: string, kind: SettingKind, lang: EditorLang) {
  const label = fieldLabel(name, lang)
  switch (kind.kind) {
    case 'bool':
      return {
        type: 'radio' as const,
        label,
        options: [
          { label: lang === 'bn' ? 'হ্যাঁ' : 'Yes', value: true },
          { label: lang === 'bn' ? 'না' : 'No', value: false },
        ],
      }
    case 'range':
      return { type: 'number' as const, label, min: kind.min, max: kind.max }
    case 'enum':
      return {
        type: 'select' as const,
        label,
        options: kind.values.map((v) => ({ label: v, value: v })),
      }
    case 'text':
      return kind.max > 200
        ? { type: 'textarea' as const, label }
        : { type: 'text' as const, label }
    default:
      // href / imageRef / ref / color: plain text ref, validated
      // by the EcoMate schema mirror + Rust on save.
      return { type: 'text' as const, label }
  }
}
