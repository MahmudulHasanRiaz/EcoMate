import { describe, it, expect } from 'vitest'
import { LANDING_TEMPLATES, presetSections } from '../landing-templates'
import { buildSavePayload } from '../helpers'

describe('landing template gallery presets', () => {
  it('every preset has a thumbnail and starter sections', () => {
    for (const t of LANDING_TEMPLATES) {
      expect(t.thumbnail.length).toBeGreaterThan(0)
      expect(t.sections.length).toBeGreaterThan(0)
    }
  })

  it('Eid Sale seeds exactly 3 sections and Create payload keeps all 3', () => {
    const eid = LANDING_TEMPLATES.find((t) => t.id === 'eid-sale')!
    const sections = presetSections(eid)
    expect(sections.map((s) => s.type)).toEqual(['hero', 'featured-grid', 'checkout-form'])
    const payload = buildSavePayload({
      title: 'Eid Sale', slug: 'eid-sale', pageType: 'template',
      templateId: eid.id, sections, customHtml: '', customCss: '',
      customJs: '', productIds: [], primaryColor: '#047857',
    })
    expect(payload.sections).toHaveLength(3)
  })

  it('Gur Lover seeds the original khejurer-gur composition in order', () => {
    const gur = LANDING_TEMPLATES.find((t) => t.id === 'gur')!
    const sections = presetSections(gur)
    expect(sections).toHaveLength(14)
    expect(sections.every((s) => s.variant === 'gur')).toBe(true)
    expect(sections.map((s) => s.layout || s.type)).toEqual([
      'fan', 'media', 'flavours', 'journey', 'album', 'uses', 'asor',
      'nutrition', 'chips', 'closing', 'picker', 'checkout-form',
      'faq', 'signoff',
    ])
    // Original copy, not starter placeholders.
    expect(sections[0].title).toBe('খেজুরের গুড়')
    expect(sections[0].subtitle).toContain('৫০০ গ্রাম ঝোলা গুড় ফ্রি')
    expect(sections[0].images).toHaveLength(3)
    expect(sections[2].items.map((i: any) => i.title)).toEqual([
      'গুড়ের ২.৫ কেজি কম্বো', 'ঝোলা গুড়', 'বীজ গুড় / চকলেট গুড়', 'ইট পাটালি গুড়', 'ফয়েল পাটালি গুড়',
    ])
    expect(sections[3].items.map((i: any) => i.title)).toEqual([
      'ভোর ৪টা', 'ভোর ৬টা', 'সকাল ৮টা',
    ])
    expect(sections[7].items[0].name).toContain('মুরাদ পারভেজ')
    // Products/prices stay tenant config, never seeded ids.
    expect(sections[10].productIds).toEqual([])
    expect(sections[11].type).toBe('checkout-form')
    // Media strip seeds no logos: hidden until merchant uploads.
    expect(sections[1].images).toEqual([])
    // Every flavour carries its original line; order heading lives
    // on the picker so picker+checkout read as one memo block.
    expect(sections[2].items.every((i: any) => i.text.length > 0)).toBe(true)
    expect(sections[10].badgeText).toContain('রাজশাহী')
    // Picker card-image seed aligned to original order; sign-off identity mark.
    // Picker carries no template images: product photo is
    // product data (seeded into the product row / upload).
    expect(sections[10].images).toEqual([])
    expect(sections[13].image).toContain('mango-mark.webp')
    expect(sections[0].ctaText).toBe('এখনই অর্ডার করুন')
    expect(sections[4].images).toHaveLength(10)
    expect(sections[4].items).toHaveLength(10)
    expect(sections[5].images).toHaveLength(4)
    expect(sections[11].title).toBe('')
    // Original offer: home delivery free (combo/family cards + bill).
    expect(sections[11].freeDelivery).toBe(true)
  })

  it('Food Lover seeds 5 food-variant sections with reference identity/content/images', () => {
    const food = LANDING_TEMPLATES.find((t) => t.id === 'food')!
    const sections = presetSections(food)
    expect(sections).toHaveLength(5)
    expect(food.sections.every((s) => s.variant === 'food')).toBe(true)
    expect(sections[0].title).toBe('খেজুরের খাঁটি গুড়')
    expect(sections[0].badgeText).toBe('ম্যাংগো লাভার')
    expect(sections[0].image).toContain('hero-stories/village.webp')
    expect(sections[1].title).toContain('BEST SELLERS')
    expect(sections[2].items).toHaveLength(8)
    expect(JSON.stringify(sections)).not.toContain('Why Choose Us')
  })

  it('seeded sections are a deep copy, preset stays pristine', () => {
    const eid = LANDING_TEMPLATES.find((t) => t.id === 'eid-sale')!
    const sections = presetSections(eid)
    sections[0].title = 'Changed'
    expect(eid.sections[0].title).toBe('Eid Sale')
  })
})
