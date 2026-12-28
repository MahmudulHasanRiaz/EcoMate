/**
 * Landing template gallery presets (defect 4): the gallery was a
 * single-option dropdown with no thumbnails, and choosing a
 * template seeded no sections — a new "Eid Sale" page created
 * with 0 sections. Each preset carries its starter sections;
 * applying it seeds a deep copy so Create persists them.
 * Section shapes match SECTION_TYPES defaults in index.tsx and
 * the storefront TemplateRenderer types.
 */
export interface LandingTemplatePreset {
  id: string
  label: string
  /** Schematic thumbnail blocks (not a fake screenshot). */
  thumbnail: { kind: 'hero' | 'grid' | 'list' | 'form'; tone: string }[]
  sections: Record<string, any>[]
}

export const LANDING_TEMPLATES: LandingTemplatePreset[] = [
  {
    id: 'clothing',
    label: 'Clothing Sales Page',
    thumbnail: [
      { kind: 'hero', tone: '#3730a3' },
      { kind: 'list', tone: '#c7d2fe' },
      { kind: 'grid', tone: '#e0e7ff' },
      { kind: 'form', tone: '#3730a3' },
    ],
    sections: [
      { type: 'hero', title: 'Premium Collection', subtitle: '', image: '', ctaText: 'Shop Now', badgeText: '', offerEndsAt: '', stockCount: 0 },
      { type: 'features', title: 'Why Choose Us', items: [{ text: 'Feature 1', icon: '' }, { text: 'Feature 2', icon: '' }, { text: 'Feature 3', icon: '' }] },
      { type: 'featured-grid', title: 'Our Products', productIds: [] },
      { type: 'checkout-form', title: 'Order Now', submitText: 'Place Order', productId: '' },
    ],
  },
  {
    id: 'eid-sale',
    label: 'Eid Sale',
    thumbnail: [
      { kind: 'hero', tone: '#047857' },
      { kind: 'grid', tone: '#a7f3d0' },
      { kind: 'form', tone: '#047857' },
    ],
    sections: [
      { type: 'hero', title: 'Eid Sale', subtitle: '', image: '', ctaText: 'Shop Now', badgeText: 'Eid Offer', offerEndsAt: '', stockCount: 0 },
      { type: 'featured-grid', title: 'Eid Collection', productIds: [] },
      { type: 'checkout-form', title: 'Order Now', submitText: 'Place Order', productId: '' },
    ],
  },
  {
    id: 'product-launch',
    label: 'Product Launch',
    thumbnail: [
      { kind: 'hero', tone: '#b45309' },
      { kind: 'list', tone: '#fde68a' },
      { kind: 'form', tone: '#b45309' },
    ],
    sections: [
      { type: 'hero', title: 'New Arrival', subtitle: '', image: '', ctaText: 'Order Now', badgeText: 'Just Launched', offerEndsAt: '', stockCount: 0 },
      { type: 'trust-badges', title: 'Why Shop With Us', items: [{ icon: '', label: 'Free Delivery' }, { icon: '', label: 'Cash on Delivery' }, { icon: '', label: 'Easy Returns' }, { icon: '', label: 'Secure Payment' }] },
      { type: 'checkout-form', title: 'Order Now', submitText: 'Place Order', productId: '' },
    ],
  },
]

/** Deep copy: editing seeded sections must never mutate the preset. */
export function presetSections(preset: LandingTemplatePreset): Record<string, any>[] {
  return JSON.parse(JSON.stringify(preset.sections))
}
