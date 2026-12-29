/**
 * A5 demo content (template architecture plan §3.1/§4): every
 * template ships preview seed content so a merchant sees the
 * template's real look before their catalogue exists.
 *
 * HARD RULE — ghost only: this data renders ONLY behind the
 * signed theme-preview token (gallery preview / editor Preview)
 * and in the admin editor canvas. Live surfaces never read it:
 * absent tenant data stays hidden (config-truth). Demo items are
 * labelled, non-interactive (no cart, no links to fake products)
 * and carry no image URLs — panels are template-token gradients,
 * so no licensed/bundled asset is implied. Merchant replaces
 * them by adding real slides/categories/products; the ghost then
 * disappears section by section.
 */

export interface DemoSlide { title: string; subtitle: string }
export interface DemoCategory { name: string }
export interface DemoProduct { name: string; weight: string; price: number; originalPrice: number }

export interface TemplateDemo {
  slides: DemoSlide[];
  categories: DemoCategory[];
  products: DemoProduct[];
  /** Badge shown on ghost content, in the template's language. */
  badge: string;
}

const FOOD_DEMO: TemplateDemo = {
  badge: "ডেমো",
  slides: [
    { title: "খাঁটি মধু", subtitle: "সরাসরি মৌয়ালের কাছ থেকে সংগ্রহ করা" },
    { title: "খেজুরের গুড়", subtitle: "শীতের সকালে টাটকা রসের গুড়" },
    { title: "সরিষার তেল", subtitle: "ঘানিতে ভাঙানো, ঝাঁঝে ভরপুর" },
    { title: "আমের আচার", subtitle: "ঘরোয়া স্বাদ, কোনো প্রিজারভেটিভ নয়" },
  ],
  categories: [
    { name: "মধু" }, { name: "গুড়" }, { name: "তেল" },
    { name: "আচার" }, { name: "মসলা" }, { name: "চাল ও ডাল" },
  ],
  products: [
    { name: "সুন্দরবনের খাঁটি মধু", weight: "১ কেজি", price: 950, originalPrice: 1200 },
    { name: "খেজুরের পাটালি গুড়", weight: "১ কেজি", price: 650, originalPrice: 800 },
    { name: "ঘানির সরিষার তেল", weight: "৫ লিটার", price: 1450, originalPrice: 1700 },
    { name: "আমের টক-ঝাল আচার", weight: "৫০০ গ্রাম", price: 380, originalPrice: 450 },
  ],
};

const GENERIC_DEMO: TemplateDemo = {
  badge: "Demo",
  slides: [
    { title: "New collection", subtitle: "Your hero slide appears here" },
    { title: "Best sellers", subtitle: "Add slides in store settings" },
  ],
  categories: [
    { name: "Category one" }, { name: "Category two" },
    { name: "Category three" }, { name: "Category four" },
  ],
  products: [
    { name: "Sample product", weight: "", price: 990, originalPrice: 1290 },
    { name: "Sample product", weight: "", price: 1490, originalPrice: 1890 },
    { name: "Sample product", weight: "", price: 790, originalPrice: 990 },
    { name: "Sample product", weight: "", price: 1990, originalPrice: 2490 },
  ],
};

/** Demo seed for a template; unknown ids get the generic seed. */
export function demoContentFor(templateId: string | undefined): TemplateDemo {
  return templateId === "food" || templateId === "gur" ? FOOD_DEMO : GENERIC_DEMO;
}
