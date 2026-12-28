import { cookies } from 'next/headers';
import {
  fetchManagedLandingContent,
  fetchManagedLegal,
} from '@/lib/landing-content';
import { fetchLandingSettings } from '@/lib/landing-settings';
import { fetchPublicAddOns, fetchPublicPlans, MODULE_DEFS, moduleMonthlyPrice, trialDaysForPlans } from '@/lib/plans';
import { EMPTY_BLOG_LIST, fetchBlogCategories, fetchBlogPosts } from '@/lib/blog';
import { buildHttpUrl, buildWhatsAppUrl } from '@/lib/contact';
import { fetchBranding } from '@/lib/branding';
import { fetchAppReleases } from '@/lib/downloads';
import { DOWNLOAD_JS, renderDownloadSection } from './download-section';
import type { Locale } from '@/lib/landingTypes';
import { PREVIEW_HTML } from './preview-html';
import { PREVIEW_JS } from './preview-js';
import { PUBLIC_SITE_BN, PUBLIC_SITE_EN } from './strings';
import './public-site.css';

export type PublicView =
  | 'home' | 'pricing' | 'features' | 'blog' | 'post' | 'about'
  | 'docs' | 'faq' | 'contact' | 'legal' | 'download' | 'brand';

const BN_DIGITS = '০১২৩৪৫৬৭৮৯';
const toBnDigits = (s: string) =>
  s.replace(/\d/g, (d) => BN_DIGITS[Number(d)]);
const toEnDigits = (s: string) =>
  s.replace(/[০-৯]/g, (d) => String(BN_DIGITS.indexOf(d)));

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Apply the locale dictionary to the approved preview markup/JS.
 * Single pass with placeholder tokens (longest string first) so a
 * replacement can never cascade into another string. Console
 * overrides (managed publicSite section, key = s<index>) win over
 * the built-in BN/EN defaults in both languages.
 */
function localize(
  text: string,
  locale: Locale,
  overrides: Record<string, unknown> | undefined,
  isJs = false,
): string {
  const pairs: { from: string; to: string }[] = [];
  for (let i = 0; i < PUBLIC_SITE_BN.length; i++) {
    const key = `s${i}`;
    const override =
      typeof overrides?.[key] === 'string' && overrides[key]
        ? (overrides[key] as string)
        : null;
    const to =
      override ?? (locale === 'en' ? PUBLIC_SITE_EN[i] : PUBLIC_SITE_BN[i]);
    if (to !== PUBLIC_SITE_BN[i]) {
      // Inside JS string literals an apostrophe/quote/newline in the
      // translation or a console override must not break the script.
      const safe = isJs
        ? to
            .replace(/\\/g, '\\\\')
            .replace(/'/g, "\\'")
            .replace(/"/g, '\\"')
            .replace(/\n/g, '\\n')
        : to;
      pairs.push({ from: PUBLIC_SITE_BN[i], to: safe });
    }
  }
  pairs.sort((a, b) => b.from.length - a.from.length);
  let out = text;
  const tokens: string[] = [];
  pairs.forEach((pair, idx) => {
    const token = `\u0001${idx}\u0002`;
    if (out.includes(pair.from)) {
      out = out.split(pair.from).join(token);
      tokens[idx] = pair.to;
    }
  });
  tokens.forEach((to, idx) => {
    if (to !== undefined) out = out.split(`\u0001${idx}\u0002`).join(to);
  });
  return locale === 'en' ? toEnDigits(out) : out;
}

function str(
  record: Record<string, unknown> | undefined,
  key: string,
): string {
  const v = record?.[key];
  return typeof v === 'string' ? v.trim() : '';
}

export async function resolveLocale(): Promise<Locale> {
  const jar = await cookies();
  const saved = jar.get('ecomate-locale')?.value;
  if (saved === 'en' || saved === 'bn') return saved;
  const settings = await fetchLandingSettings();
  return settings.defaultLocale;
}


/**
 * Ship only the requested view. The preview markup contains all 12
 * views; sending the other 11 hidden on every page cost ~70KB of HTML
 * and exposed duplicate hidden content to crawlers/screen readers.
 * Views are sibling <div class="wrap view" id="view-*"> blocks inside
 * <main>; remove every non-active one by balanced-div scan.
 */
function stripInactiveViews(html: string, view: PublicView): string {
  const startRe = /<div class="wrap view" id="view-([a-z]+)"(?: hidden)?>/g;
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = startRe.exec(html)) !== null) {
    if (m[1] === view) continue;
    // Balanced scan for this view's closing </div>.
    const tagRe = /<div(?:\s[^>]*)?>|<\/div>/g;
    tagRe.lastIndex = m.index;
    let depth = 0;
    let t: RegExpExecArray | null;
    let end = -1;
    while ((t = tagRe.exec(html)) !== null) {
      depth += t[0].startsWith('</') ? -1 : 1;
      if (depth === 0) { end = tagRe.lastIndex; break; }
    }
    if (end === -1) break;
    out += html.slice(last, m.index);
    last = end;
    startRe.lastIndex = end;
  }
  return out + html.slice(last);
}

/**
 * The preview JS wires every view's widgets at load. With inactive
 * views stripped, getElementById for their elements must return an
 * inert dummy instead of null (the script dereferences results
 * unguarded). __psEl is substituted for document.getElementById in
 * the preview script only; real elements pass through untouched.
 */
const PS_EL_SHIM = `
var __psDummyCache = {};
function __psDummy(){
  var d = {
    nodeType:0,
    innerHTML:'', textContent:'', value:'0', min:'0', max:'100',
    hidden:true, checked:false, disabled:false, className:'',
    style:{ setProperty:function(){}, removeProperty:function(){} },
    classList:{ add:function(){}, remove:function(){},
      toggle:function(){ return false; }, contains:function(){ return false; } },
    dataset:{}, children:[], firstElementChild:null,
    nextElementSibling:null, previousElementSibling:null,
    offsetWidth:0, offsetHeight:0, scrollHeight:0,
    addEventListener:function(){}, removeEventListener:function(){},
    querySelector:function(){ return __psDummy(); },
    querySelectorAll:function(){ return []; },
    closest:function(){ return null; },
    appendChild:function(c){ return c; }, insertBefore:function(c){ return c; },
    insertAdjacentHTML:function(){}, remove:function(){},
    setAttribute:function(){}, getAttribute:function(){ return null; },
    removeAttribute:function(){}, hasAttribute:function(){ return false; },
    scrollIntoView:function(){}, focus:function(){}, click:function(){},
    getBoundingClientRect:function(){ return {top:0,left:0,right:0,bottom:0,width:0,height:0}; }
  };
  d.parentNode = d; d.parentElement = d;
  return d;
}
function __psEl(id){
  var el = document.getElementById(id);
  if (el) return el;
  if (!__psDummyCache[id]) __psDummyCache[id] = __psDummy();
  return __psDummyCache[id];
}
`;

/**
 * Offer truth: trial length and from-price in the approved copy are
 * placeholders for console values. Rewrite them from live plans, or
 * drop the number entirely when no plan source knows it — never
 * advertise an invented 14 days / ৳999.
 */
function applyOfferTruth(
  text: string,
  locale: Locale,
  trialDays: number | null,
  fromPrice: number | null,
): string {
  let out = text;
  if (trialDays) {
    out = out
      .split('১৪ দিন').join(`${toBnDigits(String(trialDays))} দিন`)
      .split('14-day').join(`${trialDays}-day`)
      .split('14 days').join(`${trialDays} days`);
  } else {
    out = out
      .split('ফ্রি ট্রায়াল শুরু করুন — ১৪ দিন').join('ফ্রি ট্রায়াল শুরু করুন')
      .split('১৪ দিন ফ্রি ট্রায়াল').join('ফ্রি ট্রায়াল')
      .split('১৪ দিন ফ্রি').join('ফ্রি')
      .split('১৪ দিন ধরে').join('ট্রায়াল চলাকালীন')
      .split('১৪ দিন').join('')
      .split('Start free trial — 14 days').join('Start free trial')
      .split('Start your 14-day free trial').join('Start your free trial')
      .split('14-day free trial').join('free trial')
      .split('14-day').join('')
      .split('14 days').join('');
  }
  if (fromPrice !== null) {
    const bn = `৳${toBnDigits(fromPrice.toLocaleString('en-US'))}/মাস থেকে`;
    const en = `from ৳${fromPrice.toLocaleString('en-US')}/month`;
    out = out.replace(/দাম দেখুন — ৳[০-৯,]+\/মাস থেকে/g, `দাম দেখুন — ${bn}`)
             .replace(/See pricing — from ৳[0-9,]+\/month/g, `See pricing — ${en}`);
  } else {
    out = out.replace(/দাম দেখুন — ৳[০-৯,]+\/মাস থেকে/g, 'দাম দেখুন')
             .replace(/See pricing — from ৳[0-9,]+\/month/g, 'See pricing')
             .split(' — দাম শুরু দিনে মাত্র ৳৩৩ থেকে।').join('।')
             .split(' — prices start at just ৳33 a day.').join('.');
  }
  if (fromPrice !== null) {
    const perDay = Math.max(1, Math.round(fromPrice / 30));
    out = out
      .split('দিনে মাত্র ৳৩৩ থেকে').join(`দিনে মাত্র ৳${toBnDigits(String(perDay))} থেকে`)
      .split('just ৳33 a day').join(`just ৳${perDay} a day`);
  }
  // Qualify the same-features claim: core features are equal; modules
  // are separately charged and must not read as included.
  out = out
    .split('সব প্ল্যানে সমান ফিচার').join('সব প্ল্যানে সমান কোর ফিচার')
    .split('প্রতিটি প্ল্যানে সমান ফিচার').join('প্রতিটি প্ল্যানে সমান কোর ফিচার')
    .split('Same features in every plan').join('Same core features in every plan')
    .split('Same features on every plan').join('Same core features on every plan');
  void locale;
  return out;
}

export async function PublicSite({
  view,
  postSlug,
  legalDoc,
}: {
  view: PublicView;
  postSlug?: string;
  legalDoc?: 'privacy' | 'terms';
}) {
  const locale = await resolveLocale();
  const needsPlans = true; // trial/from-price truth appears in header+hero copy
  const needsBlog = view === 'home' || view === 'blog' || view === 'post';
  const [managed, branding, plans, addOns, blog, categories, legalPrivacy, legalTerms, downloads] =
    await Promise.all([
      fetchManagedLandingContent(),
      fetchBranding(),
      needsPlans ? fetchPublicPlans() : Promise.resolve([]),
      view === 'home' || view === 'pricing' || view === 'features' ? fetchPublicAddOns() : Promise.resolve([]),
      needsBlog ? fetchBlogPosts({ limit: 50 }) : Promise.resolve(EMPTY_BLOG_LIST),
      needsBlog ? fetchBlogCategories() : Promise.resolve([]),
      view === 'legal' ? fetchManagedLegal('privacy', locale) : null,
      view === 'legal' ? fetchManagedLegal('terms', locale) : null,
      view === 'download' ? fetchAppReleases() : null,
    ]);
  const managedLocale = managed?.[locale];
  const overrides = managedLocale?.publicSite;
  const contact = {
    ...(managed?.en?.contact ?? {}),
    ...(managedLocale?.contact ?? {}),
  } as Record<string, unknown>;

  // Live console plans override the approved fallback offer.
  const livePlans = plans
    .filter((p) => p.price !== null && p.includedOrders)
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((p) => ({
      id: p.slug,
      name: p.name,
      price: p.price as number,
      credits:
        locale === 'bn'
          ? toBnDigits((p.includedOrders as number).toLocaleString('en-US'))
          : (p.includedOrders as number).toLocaleString('en-US'),
      creditsNum: p.includedOrders as number,
      rate: `৳${locale === 'bn' ? toBnDigits((p.perOrderRate ?? 0).toFixed(2)) : (p.perOrderRate ?? 0).toFixed(2)}`,
      rateNum: p.perOrderRate ?? 0,
      popular: Boolean(p.badge) || p.slug === 'growth',
      extraMax: Math.max(1000, (p.includedOrders as number) * 2),
      extraStep: (p.includedOrders as number) >= 2500 ? 50 : 10,
    }));

  // Live console module prices override preview prices (copy stays
  // the approved BN/EN module copy, keyed by module id).
  // Exact identity only (same resolver as builder/signup): substring
  // matching let later storefront-* add-ons (e.g. storefront-referral
  // at 149) overwrite the Storefront module price (499) on pricing,
  // while signup correctly showed the console Storefront row.
  const modulePrice: Record<string, number> = {};
  for (const def of MODULE_DEFS) {
    const price = moduleMonthlyPrice(addOns, def.key);
    if (price !== null) modulePrice[def.key] = price;
  }

  // Console blog posts replace the approved sample posts when present.
  const posts = blog.data.map((p) => ({
    id: p.slug,
    cat:
      (locale === 'bn' ? p.category?.nameBn : p.category?.nameEn) ||
      p.category?.nameEn ||
      '',
    date: p.publishedAt
      ? new Date(p.publishedAt).toLocaleDateString(
          locale === 'bn' ? 'bn-BD' : 'en-GB',
          { day: 'numeric', month: 'long', year: 'numeric' },
        )
      : '',
    read:
      locale === 'bn'
        ? `${toBnDigits(String(p.readTime ?? 5))} মিনিটে পড়ুন`
        : `${p.readTime ?? 5} min read`,
    title: (locale === 'bn' ? p.titleBn : p.titleEn) || p.titleEn,
    excerpt:
      (locale === 'bn' ? p.excerptBn : p.excerptEn) || p.excerptEn || '',
    body: (locale === 'bn' ? p.contentBn : p.contentEn) || p.contentEn,
  }));
  const postMeta: Record<
    string,
    { img?: string; alt?: string; path: string[]; tags: string[] }
  > = {};
  for (const p of blog.data) {
    postMeta[p.slug] = {
      ...(p.featuredImageUrl
        ? { img: p.featuredImageUrl, alt: p.titleEn }
        : {}),
      path: p.category
        ? [(locale === 'bn' ? p.category.nameBn : p.category.nameEn) || p.category.nameEn]
        : [],
      tags: p.tags.map((t) =>
        locale === 'bn' ? t.nameBn || t.nameEn : t.nameEn,
      ),
    };
  }
  const catTree = categories
    .filter((c) => !c.parentId)
    .map((c) => ({
      name: (locale === 'bn' ? c.nameBn : c.nameEn) || c.nameEn,
      children: categories
        .filter((x) => x.parentId === c.id)
        .map((x) => ({
          name: (locale === 'bn' ? x.nameBn : x.nameEn) || x.nameEn,
        })),
    }));

  const faqs = (managedLocale?.faq ?? [])
    .filter((f) => f.question && f.answer)
    .map((f) => ({ q: f.question, a: f.answer }));

  const social: Record<string, string> = {};
  const socialFields: [string, string][] = [
    ['Facebook', 'facebookUrl'],
    ['YouTube', 'youtubeUrl'],
    ['LinkedIn', 'linkedinUrl'],
    ['Instagram', 'instagramUrl'],
    ['X', 'xUrl'],
    ['TikTok', 'tiktokUrl'],
  ];
  for (const [name, field] of socialFields) {
    const url = buildHttpUrl(str(contact, field));
    if (url) social[name] = url;
  }

  const trialDays = trialDaysForPlans(plans, process.env.NEXT_PUBLIC_TRIAL_DAYS);
  const fromPrice = livePlans.length ? Math.min(...livePlans.map((p) => p.price)) : null;
  const data = {
    locale,
    view,
    trialDays,
    plans: livePlans,
    modulePrice,
    posts,
    postMeta,
    catTree: posts.length ? catTree : [],
    faqs,
    social,
    openPost: postSlug ?? null,
    branding: { platformName: branding.platformName, logoUrl: branding.logoUrl, logoDarkUrl: branding.logoDarkUrl },
    downloads: [],
    legal: {
      privacy: legalPrivacy?.blocks ?? null,
      terms: legalTerms?.blocks ?? null,
    },
  };

  let html = applyOfferTruth(localize(PREVIEW_HTML, locale, overrides), locale, trialDays, fromPrice);
  // Illustrative dashboard mock: label it DEMO so its figures never
  // read as real business numbers.
  html = html.split('ECOMATE DASHBOARD').join('ECOMATE DASHBOARD · DEMO');
  // Console-managed logo lists (publicSite.logos): clients / couriers /
  // tracking. Absent or empty = section hidden — never static fake
  // client names or logos. Items: { name, logoUrl, order, enabled }.
  type LogoItem = { name: string; logoUrl: string; order: number };
  const logoList = (raw: unknown): LogoItem[] => {
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(
        (it): it is Record<string, unknown> =>
          !!it && typeof it === 'object' && (it as Record<string, unknown>).enabled !== false,
      )
      .map((it) => ({
        name: typeof it.name === 'string' ? it.name.trim() : '',
        logoUrl: typeof it.logoUrl === 'string' ? it.logoUrl.trim() : '',
        order: typeof it.order === 'number' ? it.order : 0,
      }))
      .filter((it) => it.name && /^(https?:\/\/|\/)/.test(it.logoUrl))
      .sort((a, b) => a.order - b.order);
  };
  const logosRaw =
    (managedLocale?.publicSite?.logos as Record<string, unknown> | undefined) ??
    (managed?.en?.publicSite?.logos as Record<string, unknown> | undefined) ??
    (managed?.bn?.publicSite?.logos as Record<string, unknown> | undefined);
  const clientLogos = logoList(logosRaw?.clients);
  const courierLogos = logoList(logosRaw?.couriers);
  const trackingLogos = logoList(logosRaw?.tracking);
  const logoTiles = (items: LogoItem[]) =>
    items
      .map(
        (it) =>
          `<span class="logo-tile logo-tile-img"><img src="${esc(it.logoUrl)}" alt="${esc(it.name)}" width="120" height="36" loading="lazy" decoding="async"></span>`,
      )
      .join('');
  if (clientLogos.length === 0) {
    html = html.replace(/<section class="trust-strip"[\s\S]*?<\/section>/, '');
  } else {
    html = html
      .split('<!-- console-managed client logos -->')
      .join(logoTiles(clientLogos));
  }
  const courierTiles = (items: LogoItem[]) =>
    items
      .map(
        (it) =>
          `<span class="courier courier-logo"><img src="${esc(it.logoUrl)}" alt="${esc(it.name)}" width="120" height="36" loading="lazy" decoding="async"></span>`,
      )
      .join('');
  if (courierLogos.length === 0) {
    // No console courier logos: hide the whole section incl. heading,
    // never a heading with empty tiles.
    html = html.replace(
      /<section aria-labelledby="home-courier-h">[\s\S]*?<\/section>/,
      '',
    );
  } else {
    html = html.replace(
      '<div class="courier-row" id="courierLogos"></div>',
      `<div class="courier-row" id="courierLogos">${courierTiles(courierLogos)}</div>`,
    );
  }
  html = html.replace(
    '<div class="courier-row tracking-logos" id="trackingLogos"></div>',
    trackingLogos.length
      ? `<div class="courier-row tracking-logos" id="trackingLogos">${courierTiles(trackingLogos)}</div>`
      : '',
  );

  // Approved download design (Boss 2026-12-29) inside the existing
  // header/footer: replace only the download view's inner content.
  if (view === 'download') {
    html = html.replace(
      /<div class="wrap view" id="view-download" hidden>[\s\S]*?(?=\n<!-- ================= View: Brand)/,
      `<div class="wrap view" id="view-download" hidden>${renderDownloadSection(locale, downloads ?? [])}</div>\n`,
    );
  }
  // Ship only the requested view (see stripInactiveViews). The active
  // view may still carry the preview's `hidden` attribute — clear it.
  html = stripInactiveViews(html, view).replace(
    new RegExp(`(<div class="wrap view" id="view-${view}") hidden>`),
    '$1>',
  );
  // Contact truth from console settings; absent = approved defaults.
  const whatsapp = str(contact, 'whatsapp').replace(/[^0-9]/g, '');
  if (whatsapp) html = html.split('8801894828290').join(whatsapp);
  const phone = str(contact, 'phone');
  if (phone) html = html.split('+880 1894-828290').join(phone);
  const email = str(contact, 'email');
  if (email) html = html.split('sales@ecomate.bd').join(email);
  const address = str(contact, 'address');
  if (address) {
    html = html
      .split('300 Feet Purbachal Express Highway, Dhaka 1229')
      .join(esc(address))
      .split('৩০০ ফিট পূর্বাচল এক্সপ্রেস হাইওয়ে, ঢাকা ১২২৯')
      .join(esc(address))
      .split('300 Feet, Purbachal Express Highway, Dhaka 1229')
      .join(esc(address));
  }
  // Console logo/name win over the built-in official lockup when
  // configured. The header/footer logo IS the full lockup variant
  // (mark + wordmark in one SVG) — never a tile icon with the name
  // typed manually beside it.
  const lockupRe =
    /<svg class="logo-lockup"(?: style="[^"]*")? viewBox="0 0 536 119"[\s\S]*?<\/svg>/g;
  if (branding.logoUrl) {
    const logoImg = (src: string, cls: string) =>
      `<img class="${cls}" src="${esc(src)}" alt="${esc(branding.platformName || 'EcoMate')}" style="height:32px;width:auto;max-width:170px;object-fit:contain" />`;
    html = html.replace(
      lockupRe,
      branding.logoDarkUrl
        ? logoImg(branding.logoUrl, 'logo-light-only') + logoImg(branding.logoDarkUrl, 'logo-dark-only')
        : logoImg(branding.logoUrl, ''),
    );
  } else if (branding.platformName && branding.platformName !== 'EcoMate') {
    html = html.replace(
      lockupRe,
      `<span style="font-family:'Plus Jakarta Sans',sans-serif;font-weight:700;letter-spacing:-.02em;font-size:19px">${esc(branding.platformName)}</span>`,
    );
  }
  // Real permalink hrefs on every nav anchor (SEO, open-in-new-tab,
  // no-JS) + server-rendered active state for the current view.
  const navPaths: Record<string, string> = {
    home: '/', pricing: '/pricing', features: '/features',
    blog: '/blog', about: '/about', docs: '/documentation',
    faq: '/faq', contact: '/contact', download: '/download',
    brand: '/brand-guideline', privacy: '/privacy', terms: '/terms',
    demo: '/contact#demo', modules: '/features#modules',
    trial: '/signup?intent=trial',
  };
  html = html.replace(
    /<a([^>]*?)href="#"([^>]*?)data-nav="([a-z]+)"([^>]*?)>/g,
    (_m, pre: string, mid: string, nav: string, post: string) => {
      const path = navPaths[nav] ?? '/';
      const active =
        nav === view || (view === 'post' && nav === 'blog');
      return `<a${pre}href="${path}"${mid}data-nav="${nav}"${post}${
        active ? ' class="on" aria-current="page"' : ''
      }>`;
    },
  );
  const messenger = buildHttpUrl(str(contact, 'messengerUrl'));
  if (messenger) html = html.split('https://m.me/ecomate.bd').join(messenger);
  const waTemplate =
    view === 'pricing'
      ? str(contact, 'whatsappPricingMessage')
      : str(contact, 'whatsappGeneralMessage');
  const waUrl = buildWhatsAppUrl(whatsapp || '8801894828290', waTemplate || undefined);
  if (waUrl) {
    html = html.replace(/https:\/\/wa\.me\/\d+(\?text=[^"\s]*)?/g, waUrl);
  }
  html = html
    .split('https://console.em.commercians.com')
    .join('/sign-in');

  let js = applyOfferTruth(localize(PREVIEW_JS, locale, overrides, true), locale, trialDays, fromPrice);
  js = PS_EL_SHIM + js.split('document.getElementById(').join('__psEl(');
  if (whatsapp) js = js.split('8801894828290').join(whatsapp);
  // Module price overrides from console add-ons.
  // Managed legal blocks replace preview legal copy when published.
  js += `
(function(){var L=__PS.legal||{};
function fill(id,blocks,nextId){if(!blocks||!blocks.length)return;var h=document.getElementById(id);if(!h)return;
var html=blocks.map(function(b){return "<h3>"+b.heading+"</h3><p>"+b.body+"</p>";}).join("");
var n=h.nextElementSibling;var stop=nextId?document.getElementById(nextId):null;
while(n&&n!==stop&&!(n.tagName==="SECTION")){var nx=n.nextElementSibling;n.remove();n=nx;}
h.insertAdjacentHTML("afterend",html);}
fill("legal-privacy",L.privacy,"legal-terms");fill("legal-terms",L.terms,null);})();`;
  if (view === 'download') js += DOWNLOAD_JS;
  // Brand swatches: tap copies the hex (as the guideline copy says).
  js += `\ndocument.querySelectorAll("[data-hex]").forEach(function(b){b.addEventListener("click",function(){var hex=b.getAttribute("data-hex");if(navigator.clipboard)navigator.clipboard.writeText(hex);var s=b.querySelector(".swh");if(s){var old=s.textContent;s.textContent=hex+" ✓";setTimeout(function(){s.textContent=old;},1200);}});});`;
  // Locale + theme runtime.
  js += `
if(__PS.openPost&&typeof openPost==="function")openPost(__PS.openPost);
window.__psSetLocale=function(lang){document.cookie="ecomate-locale="+lang+";path=/;max-age=31536000;samesite=lax";try{localStorage.setItem("ecomate-locale",lang);}catch(e){}location.reload();};
document.documentElement.lang=__PS.locale;
document.querySelectorAll(".lang-toggle button").forEach(function(b){b.setAttribute("aria-pressed",b.getAttribute("data-lang")===__PS.locale?"true":"false");});
(function(){var t="dark";try{t=localStorage.getItem("ecomate-theme")==="light"?"light":"dark";}catch(e){}
document.documentElement.setAttribute("data-theme",t);document.documentElement.classList.toggle("dark",t==="dark");
if(typeof syncThemeButtons==="function")syncThemeButtons();
if(location.hash){var map={"#demo":"#demoForm","#modules":"#modules"};
var sel=map[location.hash];var el=sel?document.querySelector(sel):null;
if(el)setTimeout(function(){el.scrollIntoView({behavior:"smooth"});},60);}})();`;

  if (view === 'legal' && legalDoc) {
    const drop = legalDoc === 'privacy' ? 'legal-terms' : 'legal-privacy';
    const keep = legalDoc === 'privacy' ? 'legal-privacy' : 'legal-terms';
    const dropRe = new RegExp(`<h2 id="${drop}">[\\s\\S]*?(?=<h2 id="${keep}">|<section aria-labelledby="legal-cta-h">)`);
    html = html.replace(dropRe, '');
  }
  js += `\n(function(){var en=__PS.locale==="en";
var nav={home:["হোম","Home"],features:["ফিচার","Features"],pricing:["দাম","Pricing"],blog:["ব্লগ","Blog"],docs:["গাইড","Documentation"],brand:["ব্র্যান্ড গাইডলাইন","Brand Guideline"],faq:["প্রশ্নোত্তর","FAQ"],about:["আমাদের সম্পর্কে","About"],download:["অ্যাপ ডাউনলোড","Download Apps"],contact:["যোগাযোগ","Contact"]};
document.querySelectorAll(".main-nav [data-nav], .mobile-menu [data-nav], .foot-col [data-nav]").forEach(function(a){var k=a.getAttribute("data-nav");
  if(a.getAttribute("data-goto")==="modules"){a.textContent=en?"Modules":"মডিউল";return;}
  if(a.getAttribute("data-goto")==="privacy"){a.textContent=en?"Privacy Policy":"গোপনীয়তা নীতি";return;}
  if(a.getAttribute("data-goto")==="terms"){a.textContent=en?"Terms of Service":"সেবার শর্ত";return;}
  if(nav[k]&&a.children.length===0)a.textContent=nav[k][en?1:0];});
document.querySelectorAll('a[href="/sign-in"]').forEach(function(a){if(a.children.length===0)a.textContent=en?"Sign in":"লগইন";});
var sl=document.getElementById("footSlogan");if(sl)sl.textContent=en?"The Operating System for Modern Commerce":"আধুনিক ব্যবসার অপারেটিং সিস্টেম";
var dh=document.getElementById("docsH1");if(dh)dh.textContent=en?"Documentation":"গাইড";
var bh=document.getElementById("brandH1");if(bh)bh.innerHTML=en?"EcoMate <em>Brand Guideline</em>":"EcoMate <em>ব্র্যান্ড গাইডলাইন</em>";
var lh=document.getElementById("legalH1");if(lh)lh.innerHTML=en?"Privacy Policy & <em>Terms</em>":"গোপনীয়তা নীতি ও <em>সেবার শর্ত</em>";
var lp=document.getElementById("legal-privacy");if(lp)lp.textContent=en?"Privacy Policy":"গোপনীয়তা নীতি";
var lt=document.getElementById("legal-terms");if(lt)lt.textContent=en?"Terms of Service":"সেবার শর্ত";
})();`;
  const script = `window.__PS_DATA=${JSON.stringify(data).replace(/</g, '\\u003c')};\n${js}`;

  return (
    <div className="ps-root" lang={locale}>
      <div dangerouslySetInnerHTML={{ __html: html }} />
      <script dangerouslySetInnerHTML={{ __html: script }} />
    </div>
  );
}
