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

export interface DemoSlide { title: string; subtitle: string; image?: string }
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
    name: "ম্যাংগো লাভার",
    logo: "https://www.mangolover.com.bd/khejurer-gur/mango-mark.webp",
  },
  slides: [
    { title: "খেজুরের খাঁটি গুড়", subtitle: "শীতের ভোরের রস, মাটির চুলায় জ্বাল।", image: "https://www.mangolover.com.bd/hero-stories/village.webp" },
    { title: "PURE GHEE", subtitle: "উন্নত মানের দুধ থেকে তৈরি, সমৃদ্ধ স্বাদ ও সুগন্ধের খাঁটি ঘি", image: "https://www.mangolover.com.bd/curated-edit-bg-mobile.webp" },
    { title: "BLACK SEED MIX", subtitle: "প্রাকৃতিক কালোজিরার গুণে তৈরি, অনন্য স্বাদ ও পুষ্টিগুণে ভরপুর স্বাস্থ্যকর মিশ্রণ", image: "https://www.mangolover.com.bd/essentials-bg-mobile.webp" },
  ],
  categories: [
    // Category circles use already-verified original images
    // (product/slide photos above); Semai and Nuts & Seeds have
    // no verified original URL yet, so they keep the letter
    // fallback instead of an invented image.
    { name: "Fresh Mango-ফ্রেশ আম", image: "https://ldiktvcavyabivpxfwpn.supabase.co/storage/v1/object/public/product-images/3cd26e57-85ef-4970-94a4-cd99c0f1b554/ad6ce851-b1d2-4da5-bcef-f538554fffb6/7448932b-6923-4622-a3b8-787ab9fdc415/960.webp" },
    { name: "Homemade-হোমমেড", image: "https://www.mangolover.com.bd/hero-stories/village.webp" },
    { name: "Functional Food-ফাংশনাল ফুড", image: "https://www.mangolover.com.bd/essentials-bg-mobile.webp" },
    { name: "Honey-মধু", image: "https://ldiktvcavyabivpxfwpn.supabase.co/storage/v1/object/public/product-images/3cd26e57-85ef-4970-94a4-cd99c0f1b554/4d3a76b0-89e7-4601-96e5-86a3b971791c/06e05182-e070-4f4f-8671-fe104d7c2f0a/960.webp" },
    { name: "Oil & Ghee-তেল ও ঘি", image: "https://www.mangolover.com.bd/curated-edit-bg-mobile.webp" },
    { name: "Jaggery-গুড়", image: "https://www.mangolover.com.bd/new-khejurer-gur/basket.webp" },
    { name: "Semai-সেমাই" }, { name: "Nuts & Seeds-বাদাম ও বীজ" },
  ],
  products: [
    { name: "খেজুরের বীজ গুড় | Date Palm Bij Gur", weight: "১ কেজি", price: 500, originalPrice: 620, image: "https://www.mangolover.com.bd/new-khejurer-gur/card-bij.webp" },
    { name: "খেজুরের ঝোলা গুড় | Date Palm Jhola Gur", weight: "১ কেজি", price: 400, originalPrice: 520, image: "https://www.mangolover.com.bd/new-khejurer-gur/card-jhola.webp" },
    { name: "খেজুরের ইট পাটালি গুড় | Date Palm Patali Jaggery", weight: "১ কেজি", price: 400, originalPrice: 520, image: "https://www.mangolover.com.bd/new-khejurer-gur/card-brick.webp" },
    { name: "কাটিমন আম | Katimon Mango", weight: "", price: 1080, originalPrice: 1280, image: "https://ldiktvcavyabivpxfwpn.supabase.co/storage/v1/object/public/product-images/3cd26e57-85ef-4970-94a4-cd99c0f1b554/ad6ce851-b1d2-4da5-bcef-f538554fffb6/7448932b-6923-4622-a3b8-787ab9fdc415/960.webp" },
    { name: "হানি নাট | Honey Nut", weight: "", price: 1100, originalPrice: 1100 },
    { name: "সুন্দরবনের চাকের মধু | Sundarbans Natural Honey", weight: "", price: 1600, originalPrice: 1600, image: "https://ldiktvcavyabivpxfwpn.supabase.co/storage/v1/object/public/product-images/3cd26e57-85ef-4970-94a4-cd99c0f1b554/4d3a76b0-89e7-4601-96e5-86a3b971791c/06e05182-e070-4f4f-8671-fe104d7c2f0a/960.webp" },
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

const GUR_CARD = "https://www.mangolover.com.bd/new-khejurer-gur";

/**
 * Food test-data image fallback: staging/reference products are
 * often created before their pack photo is uploaded, so the Food
 * card showed the generic placeholder for products whose exact
 * reference pack image is already seeded above. Name-matched
 * seeded image only, Food variant only, merchant image always
 * wins; unknown products keep the placeholder (nothing invented).
 */
export function foodSeedImageForProduct(name: string | undefined): string | undefined {
  const n = (name || "").toLowerCase();
  if (!n) return undefined;
  if (n.includes("ফ্যামিলি") || n.includes("family")) return `${GUR_CARD}/card-family.webp`;
  if (n.includes("কম্বো") || n.includes("combo")) return `${GUR_CARD}/card-combo.webp`;
  if (n.includes("ফয়েল") || n.includes("foil")) return `${GUR_CARD}/card-foil.webp`;
  if (n.includes("বীজ") || n.includes("bij")) return `${GUR_CARD}/card-bij.webp`;
  if (n.includes("ঝোলা") || n.includes("jhola")) return `${GUR_CARD}/card-jhola.webp`;
  if (n.includes("পাটালি") || n.includes("patali") || n.includes("brick")) return `${GUR_CARD}/card-brick.webp`;
  if (n.includes("কাটিমন") || n.includes("katimon")) return FOOD_DEMO.products[3].image;
  if ((n.includes("মধু") || n.includes("honey")) && !n.includes("নাট") && !n.includes("nut")) {
    return FOOD_DEMO.products[5].image;
  }
  return undefined;
}
