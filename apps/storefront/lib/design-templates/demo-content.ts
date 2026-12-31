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
 * Food/Gur seed carries the reference identity/content/images
 * (Boss 2026-12-30: template must read 100% same as the
 * original before merchant data exists); generic seed stays
 * gradient-only. Merchant replaces
 * them by adding real slides/categories/products; the ghost then
 * disappears section by section.
 */

export interface DemoSlide { title: string; subtitle: string; image?: string; time?: string; step?: string; caption?: string; at?: number }
export interface DemoCategory { name: string; image?: string }
export interface DemoProduct { name: string; weight: string; price: number; originalPrice: number; image?: string }

export interface TemplateDemo {
  /** Reference identity shown in preview/editor ghost only. */
  identity: { name: string; logo?: string };
  slides: DemoSlide[];
  categories: DemoCategory[];
  products: DemoProduct[];
  /** Badge shown on ghost content, in the template's language. */
  badge: string;
}

const FOOD_DEMO: TemplateDemo = {
  badge: "ডেমো",
  identity: {
    name: "ফুড লাভার",
    logo: "/templates/food/logo.webp",
  },
  // Space HERO verbatim (time/step/title/caption/at + files).
  slides: [
    { title: "শীতের প্রথম ব্যাচ", subtitle: "গ্রামের গাছিদের হাতে বানানো খেজুরের গুড়", caption: "গ্রামের গাছিদের হাতে বানানো খেজুরের গুড়", time: "ভোর ৪টা", step: "রস নামানো", at: 0, image: "/templates/food/hero-1.webp" },
    { title: "ঝোলা গুড়", subtitle: "রুটি, মুড়ি আর পায়েসে এক চামচ", caption: "রুটি, মুড়ি আর পায়েসে এক চামচ", time: "সকাল ৮টা", step: "ঝোলা গুড়", at: 50, image: "/templates/food/hero-2.webp" },
    { title: "বীজ গুড়", subtitle: "দানাদার আর ঘন, পিঠার জন্য সেরা", caption: "দানাদার আর ঘন, পিঠার জন্য সেরা", time: "সকাল ১০টা", step: "বীজ গুড়", at: 75, image: "/templates/food/hero-3.webp" },
    { title: "পাটালি", subtitle: "ভেতরে দানাদার, শীতের সকালের সঙ্গী", caption: "ভেতরে দানাদার, শীতের সকালের সঙ্গী", time: "দুপুর ১২টা", step: "পাটালি", at: 100, image: "/templates/food/hero-4.webp" },
  ],
  // Space CATS (8 non-empty) with the shipped category tiles.
  categories: [
    { name: "Fresh Mango-ফ্রেশ আম", image: "/templates/food/cat-fresh-mango.webp" },
    { name: "Homemade-হোমমেড", image: "/templates/food/cat-homemade.webp" },
    { name: "Functional Food-ফাংশনাল ফুড", image: "/templates/food/cat-functional-food.webp" },
    { name: "Honey-মধু", image: "/templates/food/cat-honey.webp" },
    { name: "Oil & Ghee-তেল ও ঘি", image: "/templates/food/cat-oil-and-ghee.webp" },
    { name: "Jaggery-গুড়", image: "/templates/food/cat-jaggery.webp" },
    { name: "Semai-সেমাই", image: "/templates/food/cat-semai.webp" },
    { name: "Nuts & Seeds-বাদাম ও বীজ", image: "/templates/food/cat-nuts-and-seeds.webp" },
  ],
  // Space BEST SELLERS first 6 (TOP order), card price =
  // default variant price, compare-at as in Space data.
  // Ghost-only demo images under templates/food/demo/ — live
  // cards always use product data, never these files.
  products: [
    { name: "খেজুরের বীজ গুড় | Date Palm Bij Gur", weight: "১ কেজি", price: 500, originalPrice: 620, image: "/templates/food/demo/date-palm-bij-gur.webp" },
    { name: "খেজুরের ঝোলা গুড় | Date Palm Jhola Gur", weight: "১ কেজি", price: 400, originalPrice: 520, image: "/templates/food/demo/date-palm-jhola-gur.webp" },
    { name: "খেজুরের ইট পাটালি গুড় | Date Palm Patali Jaggery", weight: "১ কেজি", price: 400, originalPrice: 520, image: "/templates/food/demo/date-palm-patali-gur.webp" },
    { name: "কাটিমন আম | Katimon Mango", weight: "", price: 1080, originalPrice: 1280, image: "/templates/food/demo/katimon-mango.webp" },
    { name: "হানি নাট | Honey Nut", weight: "১ কেজি", price: 1100, originalPrice: 1100, image: "/templates/food/demo/honey-nut.webp" },
    { name: "সুন্দরবনের চাকের মধু | Sundarbans Natural Honey", weight: "0.5KG", price: 800, originalPrice: 950, image: "/templates/food/demo/sundarbans-natural-honey.webp" },
  ],
};

const GENERIC_DEMO: TemplateDemo = {
  badge: "Demo",
  identity: { name: "" },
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
