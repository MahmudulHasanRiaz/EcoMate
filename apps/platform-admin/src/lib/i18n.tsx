import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
export type Lang = 'en' | 'bn';
const KEY = 'ecomate.platform.lang';
// Shell strings stay inline so nav/account menu translate instantly;
// the full page-by-page dictionary (bn-dict.ts, ~4.8k entries) lazy-loads
// only in Bangla mode and drives the DOM translation layer below.
const SHELL_BN: Record<string, string> = {
  Overview: 'ওভারভিউ', Inbox: 'ইনবক্স', Tenants: 'টেন্যান্ট', Leads: 'লিড', Billing: 'বিলিং', Plans: 'প্ল্যান', Features: 'ফিচার',
  Pricing: 'প্রাইসিং', 'Rate cards': 'রেট কার্ড', Margin: 'মার্জিন', 'What-if': 'হোয়াট-ইফ', Approvals: 'অনুমোদন',
  Platform: 'প্ল্যাটফর্ম', Domains: 'ডোমেইন', Usage: 'ব্যবহার', Metrics: 'মেট্রিকস', 'Add-ons': 'অ্যাড-অন',
  Website: 'ওয়েবসাইট', Landing: 'ল্যান্ডিং', Media: 'মিডিয়া', 'Case studies': 'কেস স্টাডি', Blog: 'ব্লগ',
  'Client Reviews': 'ক্লায়েন্ট রিভিউ', Administration: 'অ্যাডমিনিস্ট্রেশন', Settings: 'সেটিংস', Users: 'ইউজার', Audit: 'অডিট',
  Profile: 'প্রোফাইল', 'Change password': 'পাসওয়ার্ড বদলান', Theme: 'থিম', System: 'সিস্টেম', Dark: 'ডার্ক', Light: 'লাইট',
  Language: 'ভাষা', Status: 'স্ট্যাটাস', 'All OK': 'সব ঠিক আছে', Unavailable: 'পাওয়া যাচ্ছে না',
  'Checking…': 'চেক হচ্ছে…', 'Sign out': 'সাইন আউট', 'Account menu': 'অ্যাকাউন্ট মেনু', Search: 'খুঁজুন',
};

const MONTHS: Record<string, string> = {
  Jan: 'জানু', Feb: 'ফেব', Mar: 'মার্চ', Apr: 'এপ্রি', May: 'মে', Jun: 'জুন',
  Jul: 'জুলাই', Aug: 'আগ', Sep: 'সেপ', Oct: 'অক্টো', Nov: 'নভে', Dec: 'ডিসে',
  January: 'জানুয়ারি', February: 'ফেব্রুয়ারি', March: 'মার্চ', April: 'এপ্রিল',
  June: 'জুন', July: 'জুলাই', August: 'আগস্ট', September: 'সেপ্টেম্বর',
  October: 'অক্টোবর', November: 'নভেম্বর', December: 'ডিসেম্বর',
};

/** Translate one UI string: exact dictionary hit first, then safe patterns
 *  (dates, "X of Y", relative time, per-unit suffixes) for interpolated text. */
export function translateString(s: string, dict: Record<string, string>): string {
  const trimmed = s.trim();
  if (!trimmed) return s;
  const hit = dict[trimmed] ?? SHELL_BN[trimmed];
  if (hit !== undefined) return s.replace(trimmed, hit);
  let out = s;
  // Dates: 19 Dec 2026 / Dec 19, 2026
  out = out.replace(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b/g, (m) => MONTHS[m] ?? m);
  out = out.replace(
    /\b(January|February|March|April|June|July|August|September|October|November|December)\b/g,
    (m) => MONTHS[m] ?? m,
  );
  out = out
    .replace(/\bjust now\b/gi, 'এইমাত্র')
    .replace(/(\d+)\s*(min|mins|minute|minutes)\s+ago\b/gi, '$1 মিনিট আগে')
    .replace(/(\d+)\s*(hr|hrs|hour|hours)\s+ago\b/gi, '$1 ঘণ্টা আগে')
    .replace(/(\d+)\s*(day|days)\s+ago\b/gi, '$1 দিন আগে')
    .replace(/\byesterday\b/gi, 'গতকাল')
    .replace(/\btoday\b/gi, 'আজ')
    .replace(/\btomorrow\b/gi, 'আগামীকাল')
    .replace(/(\d[\d,]*)\s+of\s+(\d[\d,]*)/g, '$2-এর মধ্যে $1')
    .replace(/\/mo\b/g, '/মাস')
    .replace(/\/yr\b/g, '/বছর')
    .replace(/\/month\b/g, '/মাস')
    .replace(/\/year\b/g, '/বছর')
    .replace(/\/day\b/g, '/দিন')
    .replace(/\/order\b/g, '/অর্ডার')
    .replace(/\bper month\b/gi, 'প্রতি মাসে')
    .replace(/\bper year\b/gi, 'প্রতি বছরে')
    .replace(/\bper day\b/gi, 'প্রতি দিনে')
    .replace(/\bLoad more\b/g, 'আরও লোড করুন');
  return out;
}

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'CODE', 'PRE', 'TEXTAREA', 'NOSCRIPT']);
const ATTRS = ['placeholder', 'title', 'aria-label', 'alt'] as const;

/** DOM translation layer: every page renders English source strings; in
 *  Bangla mode text nodes + placeholder/title/aria-label/alt attributes are
 *  swapped via the dictionary, and a MutationObserver keeps new content
 *  (route changes, dialogs, toasts, async data labels) translated.
 *  Originals are remembered so switching back to English restores exactly.
 *  User data is protected: input/textarea values are never touched, and
 *  anything under [data-no-translate] is skipped. */
function startDomTranslation(dict: Record<string, string>): () => void {
  const originals = new WeakMap<Text, string>();
  const attrOriginals = new WeakMap<Element, Map<string, string>>();
  let stopped = false;

  const translateText = (node: Text) => {
    const parent = node.parentElement;
    if (!parent || SKIP_TAGS.has(parent.tagName) || parent.closest('[data-no-translate]')) return;
    const current = node.nodeValue ?? '';
    if (!current.trim()) return;
    const original = originals.get(node);
    // React re-rendered this node with fresh English: treat as new original.
    const source = original !== undefined && current === translateString(original, dict) ? original : current;
    const translated = translateString(source, dict);
    if (translated !== current) {
      originals.set(node, source);
      node.nodeValue = translated;
    } else if (original !== undefined && current !== original) {
      originals.set(node, current);
    }
  };

  const translateAttrs = (el: Element) => {
    if (el.closest('[data-no-translate]')) return;
    for (const attr of ATTRS) {
      const current = el.getAttribute(attr);
      if (!current || !current.trim()) continue;
      let map = attrOriginals.get(el);
      const original = map?.get(attr);
      const source = original !== undefined && current === translateString(original, dict) ? original : current;
      const translated = translateString(source, dict);
      if (translated !== current) {
        if (!map) { map = new Map(); attrOriginals.set(el, map); }
        map.set(attr, source);
        el.setAttribute(attr, translated);
      }
    }
  };

  const walk = (root: Node) => {
    if (root.nodeType === Node.TEXT_NODE) { translateText(root as Text); return; }
    if (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_NODE) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    let n: Node | null;
    while ((n = walker.nextNode())) {
      if (n.nodeType === Node.TEXT_NODE) translateText(n as Text);
      else translateAttrs(n as Element);
    }
    if (root.nodeType === Node.ELEMENT_NODE) translateAttrs(root as Element);
  };

  walk(document.body);
  const observer = new MutationObserver((mutations) => {
    if (stopped) return;
    observer.disconnect();
    for (const m of mutations) {
      if (m.type === 'characterData') translateText(m.target as Text);
      else if (m.type === 'attributes') translateAttrs(m.target as Element);
      else m.addedNodes.forEach(walk);
    }
    if (!stopped) observe();
  });
  const observe = () => observer.observe(document.body, {
    subtree: true, childList: true, characterData: true,
    attributes: true, attributeFilter: [...ATTRS],
  });
  observe();

  return () => {
    stopped = true;
    observer.disconnect();
    // Restore English exactly.
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    let n: Node | null;
    while ((n = walker.nextNode())) {
      if (n.nodeType === Node.TEXT_NODE) {
        const original = originals.get(n as Text);
        if (original !== undefined) (n as Text).nodeValue = original;
      } else {
        const map = attrOriginals.get(n as Element);
        if (map) for (const [attr, value] of map) (n as Element).setAttribute(attr, value);
      }
    }
  };
}

const Ctx = createContext<{ lang: Lang; setLang: (l: Lang) => void; t: (s: string) => string }>({
  lang: 'en', setLang: () => {}, t: (s) => s,
});

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(() => {
    try { return localStorage.getItem(KEY) === 'bn' ? 'bn' : 'en'; } catch { return 'en'; }
  });
  const [dict, setDict] = useState<Record<string, string> | null>(null);
  const setLang = useCallback((l: Lang) => {
    setLangState(l);
    try { localStorage.setItem(KEY, l); } catch { /* private mode */ }
  }, []);

  useEffect(() => {
    document.documentElement.lang = lang === 'bn' ? 'bn' : 'en';
    document.documentElement.dataset.lang = lang;
  }, [lang]);

  useEffect(() => {
    if (lang !== 'bn') return;
    let stop: (() => void) | undefined;
    let cancelled = false;
    import('./bn-dict').then(({ BN_DICT }) => {
      if (cancelled) return;
      setDict(BN_DICT);
      stop = startDomTranslation(BN_DICT);
    }).catch(() => { /* shell dictionary still applies via t() */ });
    return () => { cancelled = true; stop?.(); };
  }, [lang]);

  const t = useCallback(
    (s: string) => (lang === 'bn' ? translateString(s, dict ?? {}) : s),
    [lang, dict],
  );
  return <Ctx.Provider value={{ lang, setLang, t }}>{children}</Ctx.Provider>;
}
export const useLanguage = () => useContext(Ctx);
