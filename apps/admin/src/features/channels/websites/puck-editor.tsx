import { useMemo } from 'react'
import { Puck, type Config, type Data } from '@puckeditor/core'
// No-external bundle: Puck's default CSS pulls external font
// packages; EcoMate is Anek Bangla self-hosted only.
import '@puckeditor/core/no-external.css'
import {
  addableDefs, canvasDefs, fieldLabel, fromPuckData, puckField, toPuckData,
  type EditorLang,
} from './editor-adapter'
import type { PageId, ThemeDocument } from './theme-schema'

/**
 * Puck editor shell (plan §12) — admin-only, lazy-loaded by
 * theme-editor.tsx so the shell chunk downloads only when the
 * builder gate is on and the editor opens; never storefront.
 * Registry/schema/document/draft-publish stay EcoMate's; canvas
 * sections render their real layout in the template palette;
 * catalogue data itself shows in the signed storefront Preview.
 * Puck's header button is relabelled Preview and wired to that
 * real preview — publishing keeps its preview-first gate there.
 */

const BN_DICTIONARY: Record<string, string> = {
  'header-publish': 'প্রিভিউ',
  'header-undo': 'ফেরত',
  'header-redo': 'আবার',
  'header-toggle-leftsidebar': 'বাম প্যানেল',
  'header-toggle-rightsidebar': 'ডান প্যানেল',
  'header-toggle-menubar': 'মেনু',
  'action-selectparent': 'উপরে যান',
  'action-drag': 'টেনে সাজান',
  'action-duplicate': 'কপি করুন',
  'action-delete': 'মুছুন',
  'label-page': 'পেজ',
  'label-component': 'সেকশন',
  'outline-empty': 'কিছু নেই',
  'outline-header-title': 'সেকশন',
  'outline-header-collapseall': 'সব গুটান',
  'outline-item-collapse': 'গুটান',
  'outline-item-expand': 'খুলুন',
  'outline-item-duplicate': 'কপি করুন',
  'outline-item-delete': 'মুছুন',
  'drawer-category-collapse': '{title} গুটান',
  'drawer-category-expand': '{title} খুলুন',
  'drawer-category-other': 'অন্যান্য',
  'canvas-noconfig': '{type} নেই',
  'field-readonly': 'শুধু দেখা যাবে',
  'field-arrayitem-summary': 'আইটেম #{index}',
  'field-arrayitem-duplicate': 'কপি করুন',
  'field-arrayitem-delete': 'মুছুন',
  'viewport-zoom-in': 'বড় করুন',
  'viewport-zoom-out': 'ছোট করুন',
  'viewport-zoom-auto': '{zoom}% (অটো)',
  'viewport-toggle-menu': 'ভিউপোর্ট মেনু',
  'viewport-switch': '{label} ভিউ',
  'viewport-switch-default': 'ভিউ বদলান',
  'plugin-blocks': 'সেকশন',
  'plugin-outline': 'তালিকা',
  'plugin-fields': 'সেটিংস',
  'plugin-components': 'সেকশন',
  'layout-maximize': 'বড় করুন',
  'layout-minimize': 'ছোট করুন',
  'loader-loading': 'লোড হচ্ছে',
}

const PALETTES: Record<string, {primary:string;bg:string;ink:string;radius:number}> = {
  food: { primary: '#FBBB14', bg: '#F6F6F6', ink: '#2A1205', radius: 8 },
  gur: { primary: '#AB3819', bg: '#F4EEE3', ink: '#462615', radius: 8 },
  essential: { primary: '#1446CB', bg: '#ffffff', ink: '#18181b', radius: 4 },
  classic: { primary: '#1446CB', bg: '#ffffff', ink: '#18181b', radius: 4 },
}

/** A5 editor-canvas demo seed: real-looking names/prices so the
 *  merchant sees the template look before adding products.
 *  Canvas-only ghost — never written into the document, and the
 *  signed Preview shows the same seed labelled ডেমো. */
const DEMO: Record<string, { cats: string[]; products: { name: string; weight: string; price: string }[]; badge: string }> = {
  food: { badge: 'ডেমো',
    cats: ['মধু', 'গুড়', 'তেল', 'আচার', 'মসলা', 'চাল ও ডাল'],
    products: [
      { name: 'সুন্দরবনের খাঁটি মধু', weight: '১ কেজি', price: '৳৯৫০' },
      { name: 'খেজুরের পাটালি গুড়', weight: '১ কেজি', price: '৳৬৫০' },
      { name: 'ঘানির সরিষার তেল', weight: '৫ লিটার', price: '৳১,৪৫০' },
      { name: 'আমের টক-ঝাল আচার', weight: '৫০০ গ্রাম', price: '৳৩৮০' },
    ] },
  gur: { badge: 'ডেমো',
    cats: ['গুড়', 'মধু', 'তেল', 'আচার', 'মসলা', 'চাল ও ডাল'],
    products: [
      { name: 'খেজুরের পাটালি গুড়', weight: '১ কেজি', price: '৳৬৫০' },
      { name: 'সুন্দরবনের খাঁটি মধু', weight: '১ কেজি', price: '৳৯৫০' },
      { name: 'ঘানির সরিষার তেল', weight: '৫ লিটার', price: '৳১,৪৫০' },
      { name: 'আমের টক-ঝাল আচার', weight: '৫০০ গ্রাম', price: '৳৩৮০' },
    ] },
}
const DEMO_GENERIC = { badge: 'Demo',
  cats: ['Category one', 'Category two', 'Category three', 'Category four'],
  products: [0, 1, 2, 3].map(() => ({ name: 'Sample product', weight: '', price: '৳৯৯০' })) }

/** Real-layout canvas render (Boss 2026-12-29: canvas was
 *  schematic strips that read as loading). Each section draws
 *  its actual layout shape in the template palette with the
 *  merchant's own heading/blocks; catalogue rows themselves
 *  come from live config in the signed Preview. */
function SectionPreview({ type, label, props, templateId }: {
  type: string; label: string
  props: Record<string, unknown>; templateId: string
}) {
  const pal = PALETTES[templateId] ?? PALETTES.classic
  const demo = DEMO[templateId] ?? DEMO_GENERIC
  const heading = typeof props.heading === 'string' ? props.heading : ''
  const sub = typeof props.subheading === 'string' ? props.subheading : ''
  const blocks = Array.isArray(props.blocks) ? props.blocks as Record<string, unknown>[] : []
  const card = (i: number) => {
    const d = demo.products[i % demo.products.length]
    return (
    <div key={i} style={{ background: '#fff', borderRadius: pal.radius, overflow: 'hidden', border: '1px dashed #d8c9ae' }}>
      <div style={{ height: 90, background: `linear-gradient(135deg, ${pal.primary}55, ${pal.primary}18)`,
        display: 'flex', alignItems: 'flex-end', padding: 8 }}>
        <span style={{ background: 'rgba(42,18,5,.85)', color: pal.primary, borderRadius: 999,
          padding: '2px 10px', fontSize: 11, fontWeight: 800 }}>{demo.badge}</span>
      </div>
      <div style={{ padding: 10 }}>
        <div style={{ fontSize: 13, fontWeight: 700, color: pal.ink }}>{d.name}</div>
        {d.weight && <div style={{ fontSize: 11, fontWeight: 700, opacity: .65, marginTop: 2 }}>{d.weight}</div>}
        <div style={{ fontSize: 15, fontWeight: 900, color: pal.ink, marginTop: 6 }}>{d.price}</div>
        <div style={{ height: 34, background: pal.primary, borderRadius: pal.radius, marginTop: 8,
          display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 800, fontSize: 12, color: pal.ink }}>
          {demo.badge === 'ডেমো' ? 'কার্টে যোগ করুন' : 'Add to cart'}
        </div>
      </div>
    </div>
    )
  }
  const head = heading ? (
    <div style={{ fontSize: 22, fontWeight: 800, color: pal.ink, marginBottom: 12 }}>{heading}</div>
  ) : null
  let body: React.ReactNode
  if (type === 'hero') {
    body = (
      <div style={{ background: pal.ink, borderRadius: pal.radius, padding: '48px 32px', color: '#fff' }}>
        <div style={{ fontSize: 34, fontWeight: 800, maxWidth: 520 }}>{heading || label}</div>
        {sub && <div style={{ marginTop: 10, opacity: .85 }}>{sub}</div>}
        <div style={{ display: 'inline-block', marginTop: 18, background: pal.primary, color: pal.ink,
          fontWeight: 700, padding: '10px 22px', borderRadius: pal.radius }}>
          {typeof props.ctaLabel === 'string' && props.ctaLabel ? props.ctaLabel : 'Shop now'}
        </div>
      </div>
    )
  } else if (type === 'category' || type === 'brand-row') {
    body = <>{head}<div style={{ display: 'flex', gap: 16, overflow: 'hidden' }}>
      {demo.cats.map((name) => (
        <div key={name} style={{ textAlign: 'center' }}>
          <div style={{ width: 96, height: 96, borderRadius: pal.radius,
            background: `linear-gradient(135deg, ${pal.primary}44, ${pal.primary}11)`,
            border: '1px dashed #d8c9ae', display: 'flex', alignItems: 'center', justifyContent: 'center',
            fontSize: 30, fontWeight: 800, color: pal.ink }}>{name.trim().charAt(0)}</div>
          <div style={{ fontSize: 12, fontWeight: 700, color: pal.ink, marginTop: 8 }}>{name}</div>
        </div>))}
    </div></>
  } else if (type === 'product-rail' || type === 'combo-deals') {
    body = <>{head}<div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 14 }}>
      {[0,1,2,3].map(card)}</div></>
  } else if (type === 'banner') {
    body = <div style={{ height: 180, borderRadius: pal.radius,
      background: `linear-gradient(90deg, ${pal.primary}, ${pal.primary}88)`,
      display: 'flex', alignItems: 'center', padding: '0 32px' }}>
      <div style={{ fontSize: 26, fontWeight: 800, color: pal.ink }}>{heading || label}</div></div>
  } else if (type === 'faq' || type === 'testimonials' || type === 'rich-text') {
    const items = blocks.length ? blocks : [{}, {}, {}]
    body = <>{head}{items.slice(0, 4).map((b, i) => (
      <div key={i} style={{ background: '#fff', border: '1px solid #e4e4e7', borderRadius: pal.radius,
        padding: '14px 18px', marginBottom: 10, color: pal.ink }}>
        <div style={{ fontWeight: 700 }}>{String(b.question ?? b.heading ?? b.name ?? label)}</div>
        {(b.answer ?? b.body) != null && <div style={{ marginTop: 6, opacity: .8 }}>{String(b.answer ?? b.body)}</div>}
      </div>))}</>
  } else {
    body = <>{head}<div style={{ background: '#fff', border: '1px solid #e4e4e7',
      borderRadius: pal.radius, padding: 24, color: pal.ink }}>{sub || label}</div></>
  }
  return (
    <section style={{ background: pal.bg, padding: '20px 24px',
      opacity: props.enabled === false ? 0.45 : 1,
      fontFamily: "'Anek Bangla', sans-serif" }}>
      {body}
    </section>
  )
}

function buildConfig(
  docType: 'theme' | 'landing', lang: EditorLang, templateId: string, page: PageId,
): Config {
  const components: Record<string, unknown> = {}
  // Canvas renders addable types plus the page engine main;
  // the drawer (categories below) lists addable types only, so
  // the engine main can be reordered, never added/deleted here
  // (adapter restores it regardless).
  for (const def of canvasDefs(docType, page)) {
    const fields: Record<string, unknown> = {
      variant: {
        type: 'select',
        label: fieldLabel('variant', lang),
        options: def.variants.map((v) => ({ label: v, value: v })),
      },
      enabled: puckField('enabled', { kind: 'bool' }, lang),
    }
    for (const [name, kind] of Object.entries(def.settings)) {
      fields[name] = puckField(name, kind, lang)
    }
    if (def.blockSettings) {
      const arrayFields: Record<string, unknown> = {}
      // A6: reusable theme block — type chosen from the section's
      // accepted block types; fields validate per block type.
      if (def.acceptsBlocks?.length) {
        arrayFields.type = {
          type: 'select',
          label: fieldLabel('type', lang),
          options: def.acceptsBlocks.map((v) => ({ label: v, value: v })),
        }
      }
      for (const [name, kind] of Object.entries(def.blockSettings)) {
        arrayFields[name] = puckField(name, kind, lang)
      }
      fields.blocks = {
        type: 'array',
        label: fieldLabel('blocks', lang),
        arrayFields,
        getItemSummary: (item: Record<string, unknown>, i?: number) =>
          String(item.heading ?? item.question ?? `#${(i ?? 0) + 1}`),
      }
    }
    components[def.type] = {
      label: def.label[lang],
      fields,
      defaultProps: { variant: def.variants[0], enabled: true },
      render: (props: Record<string, unknown>) => (
        <SectionPreview type={def.type} label={def.label[lang]} props={props} templateId={templateId} />
      ),
    }
  }
  return {
    components,
    categories: {
      sections: {
        title: lang === 'bn' ? 'সেকশন' : 'Sections',
        components: addableDefs(docType, page).map((d) => d.type),
      },
    },
    root: {
      label: lang === 'bn' ? 'পেজ' : 'Page',
      render: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
    },
  } as Config
}

export default function PuckEditor({ doc, lang, page, onChange, onPreview }: {
  doc: ThemeDocument
  lang: EditorLang
  page: PageId
  onChange: (doc: ThemeDocument) => void
  onPreview: () => void
}) {
  // Puck data is initial-only; parent remounts (key) on template
  // switch / page switch / discard / rollback / conflict reload.
  const data = useMemo(() => toPuckData(doc, page) as unknown as Data, []) // eslint-disable-line react-hooks/exhaustive-deps
  const config = useMemo(
    () => buildConfig(doc.docType, lang, doc.templateId, page),
    [doc.docType, lang, doc.templateId, page],
  )
  return (
    <Puck
      config={config}
      data={data}
      height='100%'
      headerTitle={lang === 'bn' ? 'কাস্টমাইজ' : 'Customize'}
      dictionary={lang === 'bn' ? BN_DICTIONARY : { 'header-publish': 'Preview' }}
      viewports={[
        { width: 1440, label: lang === 'bn' ? 'ডেস্কটপ' : 'Desktop' },
        { width: 834, label: lang === 'bn' ? 'ট্যাবলেট' : 'Tablet' },
        { width: 390, label: lang === 'bn' ? 'মোবাইল' : 'Mobile' },
      ]}
      iframe={{ syncHostStyles: false }}
      onChange={(next) => onChange(fromPuckData(next as never, page))}
      onPublish={() => onPreview()}
    />
  )
}
