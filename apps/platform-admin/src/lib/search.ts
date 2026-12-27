import {
  asArray,
  asNumber,
  asRecord,
  asString,
  humanizeKey,
  listFrom,
  pick,
  type RawRecord,
} from './lane-a-guards';

/**
 * Global search helpers (console topbar + Cmd/Ctrl+K palette).
 *
 * The backend endpoint is GET /search?q=&type=&status=&limit= (Rust
 * ops::search; only tenant/user/invoice/lead are searchable — chips
 * must not advertise types the backend cannot return). These helpers are the frontend half:
 * the type list and per-type status vocabularies (mirrors of the backend
 * enums — keep them in sync when a status is added), recent searches,
 * and link parsing for navigation.
 */

export interface SearchResultItem {
  type: string;
  id: string;
  title: string;
  subtitle: string;
  /** Status label as returned by the backend (e.g. ACTIVE, OPEN). */
  status?: string;
  /** Console link, e.g. /tenants/<id> or /billing?tab=invoices. */
  link: string;
}

export interface SearchGroup {
  type: string;
  label: string;
  items: SearchResultItem[];
}

export interface SearchResponse {
  q: string;
  groups: SearchGroup[];
  total: number;
}

/** Entity types, in the order their filter chips appear in the palette. */
export const SEARCH_TYPES: { type: string; label: string }[] = [
  { type: 'tenant', label: 'Tenants' },
  { type: 'user', label: 'Users' },
  { type: 'invoice', label: 'Invoices' },
  { type: 'lead', label: 'Leads' },
];

export const SEARCH_TYPE_LABELS: Record<string, string> = Object.fromEntries(
  SEARCH_TYPES.map((t) => [t.type, t.label]),
);

/**
 * Status vocabulary per type (mirror of the backend enums; plan/coupon
 * derive ACTIVE/INACTIVE from isActive, jobs derive OK/ERROR/NEVER from
 * their last run). Types absent here have no status filter.
 */
export const TYPE_STATUSES: Record<string, string[]> = {
  tenant: [
    'PENDING_VERIFICATION',
    'PROVISIONING',
    'TRIAL',
    'ACTIVE',
    'PAST_DUE',
    'SUSPENDED',
    'CANCELLED',
    'DELETED',
  ],
  user: ['ACTIVE', 'DISABLED'],
  invoice: ['DRAFT', 'OPEN', 'PAID', 'VOID', 'UNCOLLECTIBLE'],
  lead: ['NEW', 'CONTACTED', 'QUALIFIED', 'DEMO_SCHEDULED', 'WON', 'LOST', 'CLOSED'],
};

/** Minimum query length the backend accepts. */
export const MIN_SEARCH_LENGTH = 2;

/** Per-type result cap requested from the backend. */
export const SEARCH_LIMIT = 5;

export function buildSearchUrl(
  q: string,
  type?: string,
  status?: string,
  limit: number = SEARCH_LIMIT,
): string {
  const params = new URLSearchParams({ q, limit: String(limit) });
  if (type && type !== 'all') params.set('type', type);
  if (status) params.set('status', status);
  return `/search?${params.toString()}`;
}

/** Flatten groups into one list, in display order, for keyboard nav. */
export function flattenGroups(groups: SearchGroup[]): SearchResultItem[] {
  // Defensive: a malformed group/item from the API must not throw here
  // (this runs in useMemo on every palette render).
  return asArray(groups).flatMap((group) =>
    asArray(asRecord(group).items).filter(
      (item): item is SearchResultItem =>
        Boolean(item) && typeof item === 'object',
    ),
  );
}

/**
 * Split a console link into TanStack Router parts. Links come from the
 * backend and may carry a query string (/billing?tab=invoices).
 */
export function parseConsoleLink(link: string): {
  to: string;
  search?: Record<string, string>;
} {
  const safe = typeof link === 'string' ? link.trim() : '';
  // Only in-console paths are navigable; anything else (missing link,
  // absolute URL, javascript:) lands on the overview instead of
  // throwing inside the router.
  let path = safe;
  if (/^https?:\/\//i.test(safe)) {
    try {
      const url = new URL(safe);
      path = `${url.pathname}${url.search}`;
    } catch {
      path = '/';
    }
  }
  if (!path.startsWith('/')) path = '/';
  const [to, query] = path.split('?');
  if (!query) return { to };
  const search: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(query)) {
    search[key] = value;
  }
  return { to, search };
}

/* ------------------------------------------------------------------ */
/* Recent searches — localStorage, most-recent-first, capped at 5.     */
/* The store is injectable so tests can pass a fake.                   */
/* ------------------------------------------------------------------ */

export const RECENT_SEARCHES_KEY = 'ecomate.platform.recent-searches';
export const MAX_RECENT_SEARCHES = 5;

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const defaultStore = (): StorageLike | null => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};

export function getRecentSearches(store: StorageLike | null = defaultStore()): string[] {
  if (!store) return [];
  try {
    const parsed: unknown = JSON.parse(store.getItem(RECENT_SEARCHES_KEY) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

export function saveRecentSearch(
  query: string,
  store: StorageLike | null = defaultStore(),
): void {
  const q = query.trim();
  if (!q || !store) return;
  const next = [q, ...getRecentSearches(store).filter((item) => item !== q)].slice(
    0,
    MAX_RECENT_SEARCHES,
  );
  try {
    store.setItem(RECENT_SEARCHES_KEY, JSON.stringify(next));
  } catch {
    // Storage full or unavailable — recent searches are best-effort.
  }
}

export function clearRecentSearches(
  store: StorageLike | null = defaultStore(),
): void {
  if (!store) return;
  try {
    store.removeItem(RECENT_SEARCHES_KEY);
  } catch {
    // Best-effort.
  }
}

/**
 * Normalise a GET /search payload at the data boundary.
 *
 * Crash root (2026-12-26): the palette cast the response to
 * `{ groups, total }` and rendered `group.items.length`,
 * `formatStatus(item.status)` (`.toLowerCase()` on the status) and
 * `item.title/subtitle/link` unchecked. Any drift — a group without
 * `items`, a null/non-string status, a missing link, `groups` absent
 * entirely — threw during render and, with no boundary around the
 * palette, black-screened the whole console. This normaliser accepts
 * the documented shape plus the usual envelope/alias variants and
 * always returns render-safe groups.
 */
export function normalizeSearchResponse(
  payload: unknown,
  query = '',
): SearchResponse {
  const raw = asRecord(payload);
  let groupRows = listFrom(payload, ['groups', 'results']);
  if (groupRows.length === 0) {
    // Rust ops::search legacy shape: { query, tenants[], users[],
    // invoices[], leads[] } raw rows (no groups/title/link). Synthesise
    // groups so a shape drift can never silently zero the palette.
    const rustGroups: {
      key: string;
      type: string;
      map: (row: RawRecord) => RawRecord;
    }[] = [
      {
        key: 'tenants',
        type: 'tenant',
        map: (row) => ({
          title: row.name,
          subtitle: asString(row.slug) || asString(row.ownerEmail),
          link: `/tenants/${asString(row.id)}`,
        }),
      },
      {
        key: 'users',
        type: 'user',
        map: (row) => ({ title: row.name, subtitle: row.email, link: '/users' }),
      },
      {
        key: 'invoices',
        type: 'invoice',
        map: (row) => ({
          title: row.number,
          subtitle: [row.currency, row.total]
            .filter((v) => v !== undefined && v !== null && v !== '')
            .join(' '),
          link: '/billing?tab=invoices',
        }),
      },
      {
        key: 'leads',
        type: 'lead',
        map: (row) => ({
          title: row.name,
          subtitle: asString(row.contact) || asString(row.source),
          link: '/leads',
        }),
      },
    ];
    groupRows = rustGroups
      .map(({ key, type, map }) => ({
        type,
        items: listFrom(raw, [key]).map((row) => ({ ...row, ...map(row) })),
      }))
      .filter((group) => group.items.length > 0);
  }
  const groups: SearchGroup[] = groupRows.map((group) => {
    const type = asString(pick(group, ['type', 'kind', 'entity']), 'result');
    const items: SearchResultItem[] = listFrom(group, ['items', 'results', 'hits']).map(
      (item, index) => {
        const statusRaw = pick(item, ['status', 'state']);
        const status =
          typeof statusRaw === 'string' && statusRaw.trim()
            ? statusRaw
            : undefined;
        return {
          type: asString(pick(item, ['type', 'kind']), type),
          id: asString(pick(item, ['id', 'key']), `${type}-${index}`),
          title:
            asString(pick(item, ['title', 'name', 'label']), '').trim() ||
            'Untitled result',
          subtitle: asString(
            pick(item, ['subtitle', 'description', 'detail', 'email', 'slug']),
            '',
          ),
          status,
          link: asString(pick(item, ['link', 'url', 'href', 'path']), '/'),
        };
      },
    );
    return {
      type,
      label:
        asString(pick(group, ['label', 'title', 'name']), '').trim() ||
        SEARCH_TYPE_LABELS[type] ||
        humanizeKey(type, 'Results'),
      items,
    };
  });
  const counted = groups.reduce((sum, group) => sum + group.items.length, 0);
  return {
    q: asString(raw.q ?? raw.query, query),
    groups,
    total: Math.max(counted, Math.trunc(asNumber(raw.total, counted))),
  };
}

/* ------------------------------------------------------------------ */
/* Palette pages / actions / recents (cycle-10): ⌘K was entity-only —  */
/* "settings" found nothing, 1 character was a dead end. Pages,       */
/* settings sections, help and create-actions match locally from the  */
/* first character; entity search still needs MIN_SEARCH_LENGTH.      */
/* Labels carry BN so a Bangla query matches in BN mode; the DOM      */
/* translation layer renders the EN label in Bangla via bn-dict.      */
/* ------------------------------------------------------------------ */

export type PaletteKind = 'action' | 'page' | 'settings' | 'help';

export interface PaletteItem {
  id: string;
  kind: PaletteKind;
  label: string;
  bn: string;
  link: string;
  keywords: string;
}

const page = (
  label: string,
  bn: string,
  link: string,
  keywords = '',
): PaletteItem => ({
  id: `page:${link}`,
  kind: 'page',
  label,
  bn,
  link,
  keywords,
});

const setting = (
  id: string,
  label: string,
  bn: string,
  keywords = '',
): PaletteItem => ({
  id: `settings:${id}`,
  kind: 'settings',
  label: `Settings · ${label}`,
  bn: `সেটিংস · ${bn}`,
  link: `/settings/${id}`,
  keywords: `settings config ${keywords}`,
});

export const PALETTE_ITEMS: PaletteItem[] = [
  {
    id: 'action:new-tenant',
    kind: 'action',
    label: 'New tenant',
    bn: 'নতুন টেন্যান্ট',
    link: '/tenants/new',
    keywords: 'create add tenant signup store',
  },
  {
    id: 'action:new-invoice',
    kind: 'action',
    label: 'New invoice',
    bn: 'নতুন ইনভয়েস',
    link: '/billing?tab=invoices&action=new-invoice',
    keywords: 'create invoice bill manual',
  },
  {
    id: 'action:new-coupon',
    kind: 'action',
    label: 'New coupon',
    bn: 'নতুন কুপন',
    link: '/billing?tab=coupons&action=new-coupon',
    keywords: 'create coupon discount code promo',
  },
  {
    id: 'action:help',
    kind: 'help',
    label: 'Help & tutorials',
    bn: 'হেল্প ও টিউটোরিয়াল',
    link: '/help',
    keywords: 'help tutorial guide documentation video',
  },
  page('Overview', 'ওভারভিউ', '/', 'dashboard home'),
  page('Tenants', 'টেন্যান্ট', '/tenants', 'stores clients'),
  page('Leads', 'লিড', '/leads', 'sales pipeline'),
  page('Inbox', 'ইনবক্স', '/inbox', 'messages support sales chat'),
  page('Billing', 'বিলিং', '/billing', 'invoices payments coupons proofs'),
  page('Plans', 'প্ল্যান', '/plans', 'pricing packages'),
  page('Features', 'ফিচার', '/features', 'catalogue flags'),
  page('Rate cards', 'রেট কার্ড', '/pricing/rate-cards', 'pricing rates'),
  page('Margin', 'মার্জিন', '/pricing/margin', 'pricing profit'),
  page('What-if', 'হোয়াট-ইফ', '/pricing/what-if', 'pricing simulation'),
  page('Approvals', 'অনুমোদন', '/pricing/approvals', 'pricing approve'),
  page('Domains', 'ডোমেইন', '/domains', 'dns tls ssl custom domain'),
  page('Usage', 'ব্যবহার', '/usage', 'limits meters'),
  page('Metrics', 'মেট্রিকস', '/metrics', 'stats health'),
  page('Add-ons', 'অ্যাড-অন', '/add-ons', 'modules extras'),
  page('Landing', 'ল্যান্ডিং', '/landing', 'website homepage'),
  page('Media', 'মিডিয়া', '/media', 'files images uploads library'),
  page('Case studies', 'কেস স্টাডি', '/case-studies', 'website stories'),
  page('Blog', 'ব্লগ', '/blog', 'posts articles website'),
  page('Client Reviews', 'ক্লায়েন্ট রিভিউ', '/client-reviews', 'reviews website'),
  page('Settings', 'সেটিংস', '/settings', 'config platform'),
  page('Users', 'ইউজার', '/users', 'operators team roles'),
  page('Audit', 'অডিট', '/audit', 'log history actions'),
  page('Account', 'অ্যাকাউন্ট', '/account', 'profile password'),
  setting('branding', 'Branding', 'ব্র্যান্ডিং', 'logo name colour'),
  setting('trial', 'Trial defaults', 'ট্রায়াল ডিফল্ট', 'trial days grace add-ons'),
  setting('organization-limit', 'Organization limit', 'অর্গানাইজেশন লিমিট', 'org limit'),
  setting('payment-methods', 'Payment methods', 'পেমেন্ট মেথড', 'bkash nagad bank gateway'),
  setting('tax', 'Tax', 'ট্যাক্স', 'vat'),
  setting('smtp', 'Platform email (SMTP)', 'প্ল্যাটফর্ম ইমেইল (SMTP)', 'smtp mail email'),
  setting('saas-smtp', 'Tenant email pricing', 'টেন্যান্ট ইমেইল প্রাইসিং', 'email price expiry'),
  setting('sms-gateway', 'Platform SMS gateway', 'প্ল্যাটফর্ম SMS গেটওয়ে', 'sms provider sender'),
  setting('saas-sms', 'Tenant SMS pricing', 'টেন্যান্ট SMS প্রাইসিং', 'sms price expiry'),
  setting('oauth', 'OAuth', 'OAuth', 'google github facebook login sign-in'),
  setting('security', 'Security', 'সিকিউরিটি', 'mfa two factor 2fa policy'),
  setting('inbox-channels', 'Inbox channels', 'ইনবক্স চ্যানেল', 'messenger whatsapp instagram meta'),
  setting('marketing-attribution', 'Marketing attribution', 'মার্কেটিং অ্যাট্রিবিউশন', 'ads meta attribution'),
  setting('console-inbox', 'Sales & support inbox', 'সেলস ও সাপোর্ট ইনবক্স', 'console inbox channels'),
  setting('maintenance', 'Maintenance', 'মেইনটেন্যান্স', 'maintenance mode'),
  setting('retention', 'Tenant media retention', 'টেন্যান্ট মিডিয়া রিটেনশন', 'media retention delete'),
  setting('landing', 'Landing page', 'ল্যান্ডিং পেজ', 'website landing'),
  setting('media', 'Media storage', 'মিডিয়া স্টোরেজ', 'storage driver r2 volume'),
  setting('ad-tracking', 'Ad tracking', 'অ্যাড ট্র্যাকিং', 'meta capi tiktok pixel token'),
  setting('tracking', 'Own-site tracking', 'নিজের সাইট ট্র্যাকিং', 'analytics pixel gtm'),
];

/** Local page/action match — works from the first character. */
/** Subsequence fuzzy match: "smt" / "stmp" still find SMTP. */
export function fuzzyIncludes(haystack: string, needle: string): boolean {
  const h = haystack.toLowerCase();
  const n = needle.trim().toLowerCase();
  if (!n) return true;
  if (h.includes(n)) return true;
  // Transposition/typo: any word within edit distance 1 (2 when long).
  if (n.length >= 4) {
    const maxDistance = 2; // transposition costs 2
    for (const word of h.split(/[^a-z0-9]+/).filter(Boolean)) {
      if (Math.abs(word.length - n.length) > maxDistance) continue;
      let prev = Array.from({ length: n.length + 1 }, (_, i) => i);
      for (let i = 1; i <= word.length; i += 1) {
        const row = [i];
        for (let j = 1; j <= n.length; j += 1) {
          row[j] = Math.min(
            prev[j]! + 1,
            row[j - 1]! + 1,
            prev[j - 1]! + (word[i - 1] === n[j - 1] ? 0 : 1),
          );
        }
        prev = row;
      }
      if (prev[n.length]! <= maxDistance) return true;
    }
  }
  let i = 0;
  for (const ch of h) {
    if (ch === n[i]) i += 1;
    if (i === n.length) return true;
  }
  return false;
}

export function matchPaletteItems(
  query: string,
  limit = 8,
): PaletteItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return PALETTE_ITEMS.filter((item) => item.kind === 'action' || item.kind === 'help');
  const tokens = q.split(/\s+/).filter(Boolean);
  const scored: { item: PaletteItem; score: number }[] = [];
  for (const item of PALETTE_ITEMS) {
    const label = item.label.toLowerCase();
    const haystack = `${label} ${item.bn} ${item.keywords}`;
    let score = -1;
    if (label.startsWith(q) || item.bn.startsWith(query.trim())) score = 0;
    else if (label.split(/[\s·]+/).some((word) => word.startsWith(q))) score = 1;
    else if (haystack.includes(q) || item.bn.includes(query.trim())) score = 2;
    // Multi-token ("smtp email") and fuzzy fallback (cycle-16: ⌘K
    // smtp / typo queries returned nothing).
    else if (tokens.length > 1 && tokens.every((t) => haystack.includes(t))) score = 3;
    else if (q.length >= 3 && fuzzyIncludes(haystack, q.replace(/\s+/g, ''))) score = 4;
    if (score >= 0) scored.push({ item, score });
  }
  return scored
    .sort((a, b) => a.score - b.score)
    .slice(0, limit)
    .map((entry) => entry.item);
}

/* Recent pages — recorded by the shell on route change, shown in ⌘K
 * before typing. Only catalogued pages are kept (never tenant ids). */
export const RECENT_PAGES_KEY = 'ecomate.platform.recent-pages';
export const MAX_RECENT_PAGES = 5;

export function paletteItemForPath(pathname: string): PaletteItem | undefined {
  const exact = PALETTE_ITEMS.find(
    (item) => item.kind !== 'action' && item.link === pathname,
  );
  if (exact) return exact;
  if (pathname.startsWith('/settings/')) {
    return PALETTE_ITEMS.find((item) => item.link === pathname);
  }
  if (pathname === '/tenants/new') return undefined;
  return undefined;
}

export function getRecentPages(
  store: StorageLike | null = defaultStore(),
): PaletteItem[] {
  if (!store) return [];
  try {
    const parsed: unknown = JSON.parse(
      store.getItem(RECENT_PAGES_KEY) ?? '[]',
    );
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((id): id is string => typeof id === 'string')
      .map((id) => PALETTE_ITEMS.find((item) => item.id === id))
      .filter((item): item is PaletteItem => Boolean(item))
      .slice(0, MAX_RECENT_PAGES);
  } catch {
    return [];
  }
}

export function saveRecentPage(
  pathname: string,
  store: StorageLike | null = defaultStore(),
): void {
  const item = paletteItemForPath(pathname);
  if (!item || !store) return;
  const next = [
    item.id,
    ...getRecentPages(store)
      .map((entry) => entry.id)
      .filter((id) => id !== item.id),
  ].slice(0, MAX_RECENT_PAGES);
  try {
    store.setItem(RECENT_PAGES_KEY, JSON.stringify(next));
  } catch {
    // Best-effort.
  }
}
