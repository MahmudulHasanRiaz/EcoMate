import { useMemo } from 'react'
import { Puck, type Config, type Data } from '@puckeditor/core'
// No-external bundle: Puck's default CSS pulls external font
// packages; EcoMate is Anek Bangla self-hosted only.
import '@puckeditor/core/no-external.css'
import {
  addableDefs, fieldLabel, fromPuckData, puckField, toPuckData,
  type EditorLang,
} from './editor-adapter'
import type { ThemeDocument } from './theme-schema'

/**
 * Puck editor shell (plan §12) — admin-only, lazy-loaded by
 * theme-editor.tsx so the shell chunk downloads only when the
 * builder gate is on and the editor opens; never storefront.
 * Registry/schema/document/draft-publish stay EcoMate's; canvas
 * wrappers below are schematic admin previews, while the real
 * preview is the signed storefront iframe in theme-editor.tsx.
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

function buildConfig(docType: 'theme' | 'landing', lang: EditorLang): Config {
  const components: Record<string, unknown> = {}
  for (const def of addableDefs(docType)) {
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
        <div
          style={{
            border: '1px solid #d4d4d8',
            borderRadius: 4,
            padding: '14px 16px',
            margin: '8px 0',
            opacity: props.enabled === false ? 0.45 : 1,
            fontFamily: "'Anek Bangla', sans-serif",
            background: '#fff',
            color: '#18181b',
          }}
        >
          <div style={{ fontSize: 13, fontWeight: 700 }}>
            {def.label[lang]}
            <span style={{ fontWeight: 400, color: '#71717a' }}>
              {' · '}{String(props.variant ?? def.variants[0])}
            </span>
          </div>
          {typeof props.heading === 'string' && props.heading && (
            <div style={{ fontSize: 16, marginTop: 4 }}>{props.heading}</div>
          )}
        </div>
      ),
    }
  }
  return {
    components,
    categories: {
      sections: {
        title: lang === 'bn' ? 'সেকশন' : 'Sections',
        components: addableDefs(docType).map((d) => d.type),
      },
    },
    root: {
      label: lang === 'bn' ? 'পেজ' : 'Page',
      render: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
    },
  } as Config
}

export default function PuckEditor({ doc, lang, onChange, onPreview }: {
  doc: ThemeDocument
  lang: EditorLang
  onChange: (doc: ThemeDocument) => void
  onPreview: () => void
}) {
  // Puck data is initial-only; parent remounts (key) on template
  // switch / discard / rollback / conflict reload.
  const data = useMemo(() => toPuckData(doc) as unknown as Data, []) // eslint-disable-line react-hooks/exhaustive-deps
  const config = useMemo(() => buildConfig(doc.docType, lang), [doc.docType, lang])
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
      onChange={(next) => onChange(fromPuckData(next as never))}
      onPublish={() => onPreview()}
    />
  )
}
