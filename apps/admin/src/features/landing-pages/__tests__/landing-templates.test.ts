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

  it('seeded sections are a deep copy, preset stays pristine', () => {
    const eid = LANDING_TEMPLATES.find((t) => t.id === 'eid-sale')!
    const sections = presetSections(eid)
    sections[0].title = 'Changed'
    expect(eid.sections[0].title).toBe('Eid Sale')
  })
})
