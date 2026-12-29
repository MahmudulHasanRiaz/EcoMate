import { describe, expect, it } from 'vitest'
import { addableDefs, canvasDefs, fromPuckData, puckField, toPuckData } from './editor-adapter'
import {
  defaultThemeDocument,
  validateThemeDocument,
  type ThemeDocument,
} from './theme-schema'

/** Plan §12 proof: EcoMate schema -> Puck -> EcoMate schema is
 *  lossless, so the editor shell stays replaceable with no data
 *  migration. */
describe('editor-adapter round-trip', () => {
  it('Classic and Essential defaults round-trip exactly', () => {
    for (const t of ['classic', 'essential']) {
      const doc = defaultThemeDocument(t)
      expect(fromPuckData(toPuckData(doc))).toEqual(doc)
    }
  })

  it('tokens, pinned groups, disabled, blocks, BN text survive', () => {
    const doc: ThemeDocument = {
      schema: 1,
      docType: 'theme',
      templateId: 'classic',
      templateVersion: '1.0.0',
      revision: 7,
      tokens: { primary: '#1446cb', radiusCardPx: 4, density: 'compact', fontFamily: 'Anek Bangla' },
      header: { variant: 'mega-menu', settings: { showSearch: true, sticky: false } },
      footer: { variant: 'mega-links', settings: { showContact: true } },
      productCard: { variant: 'badge-heavy', settings: { showBadge: true } },
      publishedAt: '2026-12-28T00:00:00Z',
      publishedBy: 'owner',
      sections: [
        {
          id: 'hero', type: 'hero', variant: 'split', enabled: true,
          settings: { heading: 'খেজুরের গুড়', ctaLabel: 'অর্ডার করুন', ctaHref: '/products' },
        },
        { id: 'hidden', type: 'banner', variant: 'strip', enabled: false, settings: {}, blocks: [] },
        {
          id: 'faq', type: 'faq', variant: 'accordion', enabled: true,
          settings: { heading: 'জিজ্ঞাসা' },
          blocks: [{ question: 'ডেলিভারি?', answer: '২-৩ দিন' }],
        },
      ],
    }
    const back = fromPuckData(toPuckData(doc))
    expect(back).toEqual(doc)
    expect(validateThemeDocument(back)).toEqual([])
  })

  it('landing order-form round-trips; theme canvas excludes it', () => {
    const doc: ThemeDocument = {
      schema: 1, docType: 'landing', templateId: 'classic',
      templateVersion: '1.0.0', revision: 0,
      sections: [
        { id: 'hero', type: 'hero', variant: 'split', enabled: true, settings: {} },
        {
          id: 'order', type: 'order-form', variant: 'cod', enabled: true,
          settings: { productId: 'p1', showNote: true },
        },
      ],
    }
    expect(fromPuckData(toPuckData(doc))).toEqual(doc)
    expect(addableDefs('theme').map((d) => d.type)).not.toContain('order-form')
    expect(addableDefs('theme').map((d) => d.type)).not.toContain('header')
    expect(addableDefs('landing').map((d) => d.type)).toContain('order-form')
  })

  it('Puck edits map back: reorder, variant, cleared field, duplicate id kept', () => {
    const doc = defaultThemeDocument('classic')
    const data = toPuckData(doc)
    data.content.reverse()
    data.content[0].props.variant = 'cards'
    data.content[0].props.heading = undefined
    const back = fromPuckData(data)
    expect(back.sections[0].type).toBe('testimonials')
    expect(back.sections[0].variant).toBe('cards')
    expect('heading' in back.sections[0].settings).toBe(false)
    expect(back.templateId).toBe('classic')
    expect(back.header?.variant).toBe('classic-bar')
  })

  it('page documents round-trip per page; other pages untouched', () => {
    const doc = defaultThemeDocument('classic')
    for (const page of ['product', 'category', 'cart'] as const) {
      expect(fromPuckData(toPuckData(doc, page), page)).toEqual(doc)
    }
    const data = toPuckData(doc, 'product')
    data.content.push({
      type: 'faq',
      props: { id: 'faq', variant: 'accordion', enabled: true, heading: 'জিজ্ঞাসা' },
    })
    const back = fromPuckData(data, 'product')
    expect(back.pages?.product?.sections.map((s) => s.type))
      .toEqual(['product-main', 'faq'])
    expect(back.pages?.cart).toEqual(doc.pages?.cart)
    expect(back.sections).toEqual(doc.sections)
    expect(validateThemeDocument(back)).toEqual([])
  })

  it('engine main cannot be deleted, duplicated or disabled in canvas', () => {
    const doc = defaultThemeDocument('classic')
    const deleted = toPuckData(doc, 'cart')
    deleted.content = []
    const restored = fromPuckData(deleted, 'cart')
    expect(restored.pages?.cart?.sections).toEqual([
      { id: 'cart-main', type: 'cart-main', variant: 'classic', enabled: true, settings: {} },
    ])
    const dup = toPuckData(doc, 'product')
    dup.content.push({ ...dup.content[0], props: { ...dup.content[0].props, enabled: false } })
    dup.content[0].props.enabled = false
    const guarded = fromPuckData(dup, 'product')
    expect(guarded.pages?.product?.sections).toHaveLength(1)
    expect(guarded.pages?.product?.sections[0].enabled).toBe(true)
    expect(validateThemeDocument(guarded)).toEqual([])
  })

  it('addable defs follow enabled_on per page', () => {
    const product = addableDefs('theme', 'product').map((d) => d.type)
    expect(product).toContain('product-rail')
    expect(product).not.toContain('hero')
    expect(product).not.toContain('product-main')
    expect(canvasDefs('theme', 'product').map((d) => d.type)).toContain('product-main')
    expect(addableDefs('theme', 'cart').map((d) => d.type)).not.toContain('category')
    expect(addableDefs('theme', 'home').map((d) => d.type)).toContain('hero')
  })

  it('field mapping never yields a code/html field', () => {
    const kinds = [
      { kind: 'text', max: 120 }, { kind: 'text', max: 2000 },
      { kind: 'bool' }, { kind: 'range', min: 1, max: 24 },
      { kind: 'enum', values: ['a'] }, { kind: 'color' },
      { kind: 'href' }, { kind: 'imageRef' }, { kind: 'ref' },
    ] as const
    for (const k of kinds) {
      expect(['text', 'textarea', 'radio', 'number', 'select'])
        .toContain(puckField('heading', k, 'bn').type)
    }
    expect(puckField('heading', { kind: 'text', max: 10 }, 'bn').label).toBe('শিরোনাম')
  })
})
