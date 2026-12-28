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
  {
    // Gur Lover (Boss 2026-12-29): exact reference composition —
    // cream fan hero, product story, album, notebook facts,
    // memo order form. Sections carry variant:'gur'; the
    // storefront renderer applies the Gur design. All copy,
    // images and products are merchant config in the editor.
    id: 'gur',
    label: 'Gur Lover',
    thumbnail: [
      { kind: 'hero', tone: '#ab3819' },
      { kind: 'grid', tone: '#fbd772' },
      { kind: 'list', tone: '#495322' },
      { kind: 'form', tone: '#462615' },
    ],
    sections: [
      { type: 'hero', variant: 'gur', title: 'খেজুরের গুড়', subtitle: '', image: '', images: [], ctaText: 'অর্ডার করুন', badgeText: '', offerEndsAt: '', stockCount: 0 },
      { type: 'product-info', variant: 'gur', title: 'কেন এই গুড়?', items: [{ title: 'খাঁটি খেজুরের রস', text: '' }, { title: 'কোনো চিনি মেশানো নয়', text: '' }] },
      { type: 'featured-grid', variant: 'gur', title: 'গুড় বেছে নিন', productIds: [] },
      { type: 'image-gallery', variant: 'gur', title: 'উঠোনের গল্প', images: [] },
      { type: 'features', variant: 'gur', title: 'পুষ্টির কথা', items: [{ text: 'প্রাকৃতিক মিষ্টি', icon: '' }, { text: 'শীতে শক্তি', icon: '' }] },
      { type: 'testimonials', variant: 'gur', title: 'ক্রেতাদের কথা', items: [] },
      { type: 'faq', variant: 'gur', title: 'জিজ্ঞাসা', items: [{ question: 'ডেলিভারি কত দিনে?', answer: '' }] },
      { type: 'trust-badges', variant: 'gur', title: '', items: [{ icon: '', label: 'ক্যাশ অন ডেলিভারি' }, { icon: '', label: 'সারাদেশে ডেলিভারি' }] },
      { type: 'checkout-form', variant: 'gur', title: 'অর্ডার করুন', submitText: 'অর্ডার নিশ্চিত করুন', productId: '' },
    ],
  },
  {
    // Food Lover landing: same engine, amber/brown design.
    id: 'food',
    label: 'Food Lover',
    thumbnail: [
      { kind: 'hero', tone: '#fbbb14' },
      { kind: 'grid', tone: '#f28c1b' },
      { kind: 'form', tone: '#2a1205' },
    ],
    sections: [
      { type: 'hero', variant: 'food', title: 'Food Lover', subtitle: '', image: '', images: [], ctaText: 'Order Now', badgeText: '', offerEndsAt: '', stockCount: 0 },
      { type: 'featured-grid', variant: 'food', title: 'Best Sellers', productIds: [] },
      { type: 'features', variant: 'food', title: 'Why Choose Us', items: [{ text: 'Cash on Delivery', icon: '' }, { text: 'Fresh & Pure', icon: '' }] },
      { type: 'faq', variant: 'food', title: 'Questions', items: [{ question: 'Delivery time?', answer: '' }] },
      { type: 'checkout-form', variant: 'food', title: 'Order Now', submitText: 'Place Order', productId: '' },
    ],
  },
]

/** Deep copy: editing seeded sections must never mutate the preset. */
export function presetSections(preset: LandingTemplatePreset): Record<string, any>[] {
  return JSON.parse(JSON.stringify(preset.sections))
}
