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
    // Gur Lover (Boss 2026-12-29/30): landing-page template matching
    // the original mangolover.com.bd/khejurer-gur composition —
    // pack fan hero + offer strip, media strip, five-flavour box,
    // gur journey timeline, uses, pitha asor, nutritionist quote,
    // recipe chips, closing line, product picker, memo order form,
    // delivery policy, sign-off. `layout` picks the Gur composition
    // in the storefront renderer; every copy/image stays in the
    // standard editable fields (title/subtitle/image/images/items)
    // so the merchant edits it all in the landing editor. Products
    // and prices are tenant config (featured-grid productIds).
    id: 'gur',
    label: 'Gur Lover',
    thumbnail: [
      { kind: 'hero', tone: '#ab3819' },
      { kind: 'grid', tone: '#fbd772' },
      { kind: 'list', tone: '#495322' },
      { kind: 'form', tone: '#462615' },
    ],
    sections: [
      { type: 'hero', variant: 'gur', layout: 'fan', title: 'খেজুরের গুড়', subtitle: 'যে কোনো ৪ কেজি গুড়ের সাথে ৫০০ গ্রাম ঝোলা গুড় ফ্রি', image: 'https://www.mangolover.com.bd/new-khejurer-gur/basket.webp', images: ['https://www.mangolover.com.bd/new-khejurer-gur/pack-foil.webp', 'https://www.mangolover.com.bd/new-khejurer-gur/pack-brick.webp', 'https://www.mangolover.com.bd/new-khejurer-gur/pack-jhola.webp', 'https://www.mangolover.com.bd/new-khejurer-gur/pack-bij.webp'], items: [{ title: 'ফয়েল পাটালি', text: '' }, { title: 'ইট পাটালি', text: '' }, { title: 'ঝোলা গুড়', text: '' }, { title: 'বীজ গুড়', text: '' }], ctaText: 'এখনই অর্ডার করুন', badgeText: 'ম্যাংগো লাভার · রাজশাহী', offerEndsAt: '', stockCount: 0 },
      // Media strip: original outlet names as text wordmarks;
      // merchant may replace with uploaded logos (images win).
      { type: 'trust-badges', variant: 'gur', layout: 'media', title: 'সংবাদমাধ্যমে ম্যাংগো লাভার', images: [], items: [{ text: 'কালের কণ্ঠ' }, { text: 'ডিবিসি নিউজ' }, { text: 'দৈনিক ইত্তেফাক' }, { text: 'জিটিভি' }, { text: 'যুগান্তর' }, { text: 'সময় টিভি' }, { text: 'আরটিভি' }] },
      { type: 'product-info', variant: 'gur', layout: 'flavours', title: 'এক বাক্সে পাঁচ স্বাদ', subtitle: 'প্রতিটি ৫০০ গ্রাম · সারা দেশে ডেলিভারি ফ্রি', image: 'https://www.mangolover.com.bd/new-khejurer-gur/wheel.webp', images: ['https://www.mangolover.com.bd/new-khejurer-gur/jar-jhola.webp', 'https://www.mangolover.com.bd/new-khejurer-gur/jar-bij.webp', 'https://www.mangolover.com.bd/new-khejurer-gur/bowl-danadar.webp', 'https://www.mangolover.com.bd/new-khejurer-gur/patali-round.webp', 'https://www.mangolover.com.bd/new-khejurer-gur/patali-foil.webp'], items: [{ title: 'ঝোলা গুড়', text: 'গরম চিতই পিঠা ডুবিয়ে খেতে' }, { title: 'বীজ গুড়', text: 'মুড়ি আর নারকেলের সঙ্গে মেখে খেতে' }, { title: 'দানাদার গুড়', text: 'পিঠা, পায়েস ও দুধে সহজে মিশিয়ে দিতে' }, { title: 'গোল পাটালি', text: 'ভেঙে পায়েসে মিশিয়ে দিতে' }, { title: 'ফয়েল পাটালি', text: 'নারকেলের সঙ্গে জ্বাল দিয়ে পাটিসাপটার পুর বানাতে' }] },
      { type: 'image-gallery', variant: 'gur', layout: 'journey', title: 'গুড়ের যাত্রা', images: ['https://www.mangolover.com.bd/new-khejurer-gur/tree-still.webp', 'https://www.mangolover.com.bd/new-khejurer-gur/village.webp', 'https://www.mangolover.com.bd/new-khejurer-gur/boil-still.webp'], items: [{ title: 'ভোর ৪টা', text: 'গাছে ওঠা' }, { title: 'ভোর ৬টা', text: 'রস নিয়ে পথে' }, { title: 'সকাল ৮টা', text: 'উঠোনে রস জ্বাল' }] },
      { type: 'image-gallery', variant: 'gur', layout: 'album', title: '', images: ['https://www.mangolover.com.bd/new-khejurer-gur/basket.webp', 'https://www.mangolover.com.bd/new-khejurer-gur/tree-still.webp', 'https://www.mangolover.com.bd/new-khejurer-gur/village.webp', 'https://www.mangolover.com.bd/new-khejurer-gur/boil-still.webp', 'https://www.mangolover.com.bd/new-khejurer-gur/uses-jhola.webp', 'https://www.mangolover.com.bd/khejurer-gur/uthon/village.webp', 'https://www.mangolover.com.bd/new-khejurer-gur/wheel.webp', 'https://www.mangolover.com.bd/new-khejurer-gur/jar-jhola.webp', 'https://www.mangolover.com.bd/new-khejurer-gur/jar-bij.webp', 'https://www.mangolover.com.bd/khejurer-gur/gachhi.webp'], items: [{ title: 'ঝুড়ি ভরা গুড়' }, { title: 'গাছে রসের হাঁড়ি' }, { title: 'গ্রামের উঠোন' }, { title: 'উঠোনে রস জ্বাল' }, { title: 'ঝোলা গুড়ে চিতই' }, { title: 'খেজুরতলায় পিঠার আসর' }, { title: 'এক বাক্সে পাঁচ স্বাদ' }, { title: 'ঝোলা গুড়ের জার' }, { title: 'বীজ গুড়ের জার' }, { title: 'গাছি' }] },
      { type: 'product-info', variant: 'gur', layout: 'uses', title: 'কোন গুড় কিসে জমে?', subtitle: 'ঝোলা গুড়', image: 'https://www.mangolover.com.bd/new-khejurer-gur/uses-jhola.webp', images: ['https://www.mangolover.com.bd/new-khejurer-gur/uses-jhola.webp', 'https://www.mangolover.com.bd/new-khejurer-gur/jar-bij.webp', 'https://www.mangolover.com.bd/new-khejurer-gur/patali-foil.webp', 'https://www.mangolover.com.bd/new-khejurer-gur/card-brick.webp'], items: [{ title: 'চিতই পিঠা', text: 'ডুবিয়ে' }, { title: 'ভাপা পিঠা', text: 'ওপরে ঢেলে' }, { title: 'রুটি-পরোটা', text: 'ছিঁড়ে ডুবিয়ে' }] },
      { type: 'cta-footer', variant: 'gur', layout: 'asor', title: 'খেজুরতলায় পিঠার আসর', subtitle: 'কেউ পিঠা গড়ছেন, কেউ বসে পড়েছেন গরম পিঠা আর ঝোলা গুড় নিয়ে।', image: 'https://www.mangolover.com.bd/khejurer-gur/uthon/village.webp', ctaText: 'অর্ডার করুন', badgeText: '২.৫ কেজি কম্বো · ডেলিভারি ফ্রি — ৳৯৯০', offerEndsAt: '', stockCount: 0 },
      { type: 'testimonials', variant: 'gur', layout: 'nutrition', title: 'খেজুরের গুড় নিয়ে পুষ্টিবিদের কথা', subtitle: 'দায়িত্বশীল তথ্য', image: 'https://www.mangolover.com.bd/khejurer-gur/gachhi.webp', items: [{ name: 'পুষ্টিবিদ মুরাদ পারভেজ', text: 'খেজুরের গুড় শুধু মিষ্টি নয়, এটি বাঙালির শীতকালীন ঐতিহ্যের এক অবিচ্ছেদ্য অংশ। ভাপা পিঠা, পায়েস কিংবা পাটিসাপটার স্বাদে এর জুড়ি নেই। তবে প্রাকৃতিক উৎস থেকে তৈরি হলেও গুড় মূলত চিনিসমৃদ্ধ একটি খাবার। তাই স্বাস্থ্যসচেতন জীবনযাপনে এর আসল স্বাদ উপভোগ করুন পরিমিত পরিমাণে।', rating: 0 }] },
      { type: 'features', variant: 'gur', layout: 'chips', title: 'গুড় দিয়ে যা বানাবেন', subtitle: 'ডায়াবেটিস থাকলে চিকিৎসকের পরামর্শ মেনে চলুন', items: [{ icon: '', text: 'ভাপা পিঠা' }, { icon: '', text: 'পাটিসাপটা' }, { icon: '', text: 'চিতই' }, { icon: '', text: 'মোয়া' }, { icon: '', text: 'রসগোল্লা' }] },
      { type: 'cta-footer', variant: 'gur', layout: 'closing', title: 'শিশির ভেজা ভোর, গুড়ের মিঠে ঘোর', subtitle: 'গাছ থেকে হাঁড়ি, হাঁড়ি থেকে বাড়ি — ম্যাংগো লাভারের খেজুরের গুড় এবার আপনার দোরগোড়ায়।', image: 'https://www.mangolover.com.bd/khejurer-gur/mango-mark.webp', ctaText: 'অর্ডার করুন', badgeText: '', offerEndsAt: '', stockCount: 0 },
      { type: 'featured-grid', variant: 'gur', layout: 'picker', title: 'গুড় বেছে নিন', subtitle: 'একাধিক নিতে পারেন', badgeText: 'ম্যাংগো লাভার · রাজশাহী', productIds: [], images: ['https://www.mangolover.com.bd/new-khejurer-gur/card-combo.webp', 'https://www.mangolover.com.bd/new-khejurer-gur/card-family.webp', 'https://www.mangolover.com.bd/new-khejurer-gur/card-brick.webp', 'https://www.mangolover.com.bd/new-khejurer-gur/card-jhola.webp', 'https://www.mangolover.com.bd/new-khejurer-gur/card-bij.webp', 'https://www.mangolover.com.bd/new-khejurer-gur/card-foil.webp'] },
      { type: 'checkout-form', variant: 'gur', title: '', subtitle: '', submitText: 'অর্ডার নিশ্চিত করুন', productId: '', freeDelivery: true },
      { type: 'faq', variant: 'gur', title: 'ডেলিভারি ও ফেরত নীতি', items: [{ question: 'পেমেন্ট শুধু ক্যাশ অন ডেলিভারি।', answer: '' }, { question: 'ঢাকায় ১–২ দিন, ঢাকার বাইরে ২–৩ দিনে ডেলিভারি।', answer: '' }, { question: 'পণ্যে সমস্যা হলে ডেলিভারির ২৪ ঘণ্টার মধ্যে জানান।', answer: '' }] },
      { type: 'trust-badges', variant: 'gur', layout: 'signoff', image: 'https://www.mangolover.com.bd/khejurer-gur/mango-mark.webp', title: 'বিশ্বাসের সঙ্গে, ম্যাংগো লাভার', subtitle: 'নওহাটা, পবা, রাজশাহী', items: [{ icon: '', text: 'প্রেরক · ম্যাংগো লাভার' }, { icon: '', text: 'গুড় হাতে পেয়ে কেমন লাগল, জানাবেন আমাদের।' }, { icon: '', text: 'কল করুন: ০১৩০১-৬৩৬৪৬১' }] },
    ],
  },
  {
    // Food Lover landing: reference identity/content/images
    // (mangolover.com.bd), Bangla — never an English empty starter.
    id: 'food',
    label: 'Food Lover',
    thumbnail: [
      { kind: 'hero', tone: '#fbbb14' },
      { kind: 'grid', tone: '#f28c1b' },
      { kind: 'form', tone: '#2a1205' },
    ],
    sections: [
      { type: 'hero', variant: 'food', title: 'খেজুরের খাঁটি গুড়', subtitle: 'শীতের ভোরের রস, মাটির চুলায় জ্বাল।', image: 'https://www.mangolover.com.bd/hero-stories/village.webp', images: ['https://www.mangolover.com.bd/curated-edit-bg-mobile.webp', 'https://www.mangolover.com.bd/essentials-bg-mobile.webp'], ctaText: 'অর্ডার করুন', badgeText: 'ম্যাংগো লাভার', offerEndsAt: '', stockCount: 0 },
      { type: 'featured-grid', variant: 'food', title: 'BEST SELLERS-সবচেয়ে জনপ্রিয়', productIds: [], images: ['https://www.mangolover.com.bd/new-khejurer-gur/card-bij.webp', 'https://www.mangolover.com.bd/new-khejurer-gur/card-jhola.webp', 'https://www.mangolover.com.bd/new-khejurer-gur/card-brick.webp'] },
      { type: 'features', variant: 'food', title: 'আমাদের ক্যাটাগরিসমূহ', items: [{ text: 'Fresh Mango-ফ্রেশ আম', icon: '' }, { text: 'Homemade-হোমমেড', icon: '' }, { text: 'Functional Food-ফাংশনাল ফুড', icon: '' }, { text: 'Honey-মধু', icon: '' }, { text: 'Oil & Ghee-তেল ও ঘি', icon: '' }, { text: 'Jaggery-গুড়', icon: '' }, { text: 'Semai-সেমাই', icon: '' }, { text: 'Nuts & Seeds-বাদাম ও বীজ', icon: '' }] },
      { type: 'faq', variant: 'food', title: 'ডেলিভারি ও ফেরত নীতি', items: [{ question: 'পেমেন্ট শুধু ক্যাশ অন ডেলিভারি।', answer: '' }, { question: 'ঢাকায় ১–২ দিন, ঢাকার বাইরে ২–৩ দিনে ডেলিভারি।', answer: '' }] },
      { type: 'checkout-form', variant: 'food', title: 'অর্ডার করুন', submitText: 'অর্ডার নিশ্চিত করুন', productId: '' },
    ],
  },
]

/** Deep copy: editing seeded sections must never mutate the preset. */
export function presetSections(preset: LandingTemplatePreset): Record<string, any>[] {
  return JSON.parse(JSON.stringify(preset.sections))
}
