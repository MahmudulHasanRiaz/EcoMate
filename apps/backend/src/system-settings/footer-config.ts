// Tenant-configurable storefront footer — single source of truth.
//
// The footer lives inside the `menu_config` SystemSetting as a versioned,
// typed object: { version: 1, configured, groups[] }. Items reference
// tenant entities by ID (page/category/brand), a system link key, or a
// custom label+URL. Nothing here invents tenant content: the starter
// defaults are common links only, and page items appear only when the
// tenant actually has that page active with real content.

export type FooterItemType = 'page' | 'category' | 'brand' | 'system' | 'custom';

export interface FooterItem {
  id: string;
  type: FooterItemType;
  /** page/category/brand entity id */
  refId?: string;
  /** system link key (see SYSTEM_FOOTER_LINKS) */
  systemKey?: string;
  /** label override; empty = entity/system default label */
  label?: string;
  /** custom items only */
  url?: string;
  visible: boolean;
}

export interface FooterGroup {
  id: string;
  title: string;
  visible: boolean;
  items: FooterItem[];
}

export interface FooterConfig {
  version: 1;
  /** false = tenant never saved a footer; starter defaults apply */
  configured: boolean;
  groups: FooterGroup[];
}

export const FOOTER_MAX_GROUPS = 6;
export const FOOTER_MAX_ITEMS_PER_GROUP = 12;

export const SYSTEM_FOOTER_LINKS: Record<string, { label: string; url: string }> = {
  home: { label: 'Home', url: '/' },
  shop: { label: 'Shop', url: '/products' },
  support: { label: 'Support Center', url: '/support' },
  contact: { label: 'Contact us', url: '/support' },
  tracking: { label: 'Order Tracking', url: '/orders' },
  account: { label: 'My Account', url: '/account' },
};

export interface FooterPageRef {
  id: string;
  slug: string;
  title: string;
  type?: string | null;
  isActive: boolean;
  showInFooter?: boolean;
  sortOrder?: number;
  content?: string | null;
  config?: unknown;
}

export interface FooterEntityRef {
  id: string;
  name: string;
  slug: string;
  isActive: boolean;
}

const ITEM_TYPES: FooterItemType[] = ['page', 'category', 'brand', 'system', 'custom'];

export function isSafeFooterUrl(url: string): boolean {
  if (!url || url.length > 500) return false;
  if (/[\s\\]/.test(url) || /[\u0000-\u001f\u007f]/.test(url)) return false;
  if (url.startsWith('/')) return !url.startsWith('//');
  if (url.startsWith('https://') || url.startsWith('http://')) {
    try {
      const parsed = new URL(url);
      return !!parsed.hostname;
    } catch {
      return false;
    }
  }
  if (url.startsWith('mailto:')) return /^mailto:[^@\s]+@[^@\s]+$/.test(url);
  if (url.startsWith('tel:')) return /^tel:\+?[0-9\-()]+$/.test(url);
  return false;
}

export interface FooterValidation {
  ok: boolean;
  errors: string[];
  value?: FooterConfig;
}

/** Structural validation + normalisation. Tenant-ref existence is checked by the caller (DB). */
export function validateFooterConfig(raw: unknown): FooterValidation {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['footer must be an object'] };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) errors.push('footer.version must be 1');
  if (typeof obj.configured !== 'boolean') errors.push('footer.configured must be a boolean');
  if (!Array.isArray(obj.groups)) {
    return { ok: false, errors: [...errors, 'footer.groups must be an array'] };
  }
  if (obj.groups.length > FOOTER_MAX_GROUPS) {
    errors.push(`footer supports at most ${FOOTER_MAX_GROUPS} groups`);
  }

  const ids = new Set<string>();
  const groups: FooterGroup[] = [];
  for (const [gi, gRaw] of obj.groups.entries()) {
    if (!gRaw || typeof gRaw !== 'object') {
      errors.push(`footer group ${gi + 1} must be an object`);
      continue;
    }
    const g = gRaw as Record<string, unknown>;
    const gid = typeof g.id === 'string' ? g.id.trim() : '';
    if (!gid || gid.length > 64) errors.push(`footer group ${gi + 1} needs an id`);
    else if (ids.has(gid)) errors.push(`duplicate footer id "${gid}"`);
    else ids.add(gid);
    const title = typeof g.title === 'string' ? g.title.trim() : '';
    if (title.length > 80) errors.push(`footer group "${title}" title is too long`);
    if (!Array.isArray(g.items)) {
      errors.push(`footer group "${title || gi + 1}" items must be an array`);
      continue;
    }
    if (g.items.length > FOOTER_MAX_ITEMS_PER_GROUP) {
      errors.push(
        `footer group "${title || gi + 1}" supports at most ${FOOTER_MAX_ITEMS_PER_GROUP} items`,
      );
    }
    const items: FooterItem[] = [];
    for (const [ii, iRaw] of g.items.entries()) {
      if (!iRaw || typeof iRaw !== 'object') {
        errors.push(`footer item ${ii + 1} in group ${gi + 1} must be an object`);
        continue;
      }
      const i = iRaw as Record<string, unknown>;
      const id = typeof i.id === 'string' ? i.id.trim() : '';
      if (!id || id.length > 64) errors.push(`footer item ${ii + 1} in group ${gi + 1} needs an id`);
      else if (ids.has(id)) errors.push(`duplicate footer id "${id}"`);
      else ids.add(id);
      const type = i.type as FooterItemType;
      if (!ITEM_TYPES.includes(type)) {
        errors.push(`footer item "${id}" has an invalid type`);
        continue;
      }
      const label = typeof i.label === 'string' ? i.label.trim() : undefined;
      if (label && label.length > 80) errors.push(`footer item "${id}" label is too long`);
      const item: FooterItem = {
        id,
        type,
        visible: i.visible !== false,
        ...(label ? { label } : {}),
      };
      if (type === 'page' || type === 'category' || type === 'brand') {
        const refId = typeof i.refId === 'string' ? i.refId.trim() : '';
        if (!refId) errors.push(`footer item "${id}" needs a ${type} reference`);
        else item.refId = refId;
      } else if (type === 'system') {
        const systemKey = typeof i.systemKey === 'string' ? i.systemKey : '';
        if (!SYSTEM_FOOTER_LINKS[systemKey]) {
          errors.push(`footer item "${id}" has an unknown system link`);
        } else item.systemKey = systemKey;
      } else {
        const url = typeof i.url === 'string' ? i.url.trim() : '';
        if (!label) errors.push(`custom footer item "${id}" needs a label`);
        if (!isSafeFooterUrl(url)) errors.push(`custom footer item "${id}" has an unsafe URL`);
        else item.url = url;
      }
      items.push(item);
    }
    groups.push({ id: gid, title, visible: g.visible !== false, items });
  }

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    errors: [],
    value: { version: 1, configured: obj.configured as boolean, groups },
  };
}

export function footerRefIds(config: FooterConfig): {
  pageIds: string[];
  categoryIds: string[];
  brandIds: string[];
} {
  const pageIds = new Set<string>();
  const categoryIds = new Set<string>();
  const brandIds = new Set<string>();
  for (const group of config.groups) {
    for (const item of group.items) {
      if (!item.refId) continue;
      if (item.type === 'page') pageIds.add(item.refId);
      else if (item.type === 'category') categoryIds.add(item.refId);
      else if (item.type === 'brand') brandIds.add(item.refId);
    }
  }
  return {
    pageIds: [...pageIds],
    categoryIds: [...categoryIds],
    brandIds: [...brandIds],
  };
}

function configHasMeaningfulValue(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.some(configHasMeaningfulValue);
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(
      configHasMeaningfulValue,
    );
  }
  return false;
}

/** A page counts as real content only when active and not an empty template shell. */
export function footerPageHasContent(page: FooterPageRef): boolean {
  if (!page.isActive) return false;
  if (page.content && page.content.trim()) return true;
  return configHasMeaningfulValue(page.config);
}

let starterSeq = 0;
function starterId(prefix: string): string {
  starterSeq += 1;
  return `${prefix}-${starterSeq}`;
}

/**
 * Editable starter defaults for an unconfigured tenant: common links only,
 * page items only when that page exists with real content, plus any pages
 * the tenant previously flagged showInFooter. Never gadget/brand/dead items.
 */
export function buildStarterFooter(pages: FooterPageRef[]): FooterConfig {
  starterSeq = 0;
  const bySlug = new Map(pages.map((p) => [p.slug, p]));
  const pageItem = (slug: string, label: string): FooterItem | null => {
    const page = bySlug.get(slug);
    if (!page || !footerPageHasContent(page)) return null;
    return { id: starterId('page'), type: 'page', refId: page.id, label, visible: true };
  };
  const systemItem = (systemKey: string): FooterItem => ({
    id: starterId('sys'),
    type: 'system',
    systemKey,
    visible: true,
  });

  const information: FooterItem[] = [
    pageItem('about', 'About us'),
    systemItem('contact'),
    pageItem('terms-conditions', 'Terms & Conditions'),
    pageItem('privacy-policy', 'Privacy Policy'),
  ].filter((i): i is FooterItem => !!i);

  const support: FooterItem[] = [
    systemItem('support'),
    systemItem('tracking'),
    pageItem('faq', 'FAQ'),
    pageItem('shipping-policy', 'Shipping Policy'),
    pageItem('refund-policy', 'Refund Policy'),
  ].filter((i): i is FooterItem => !!i);

  // Legacy showInFooter pages join Information, deduped by page id.
  const seen = new Set(
    [...information, ...support]
      .filter((i) => i.type === 'page')
      .map((i) => i.refId),
  );
  for (const page of pages
    .filter((p) => p.showInFooter && p.isActive)
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))) {
    if (seen.has(page.id) || information.length >= FOOTER_MAX_ITEMS_PER_GROUP) continue;
    seen.add(page.id);
    information.push({
      id: starterId('page'),
      type: 'page',
      refId: page.id,
      visible: true,
    });
  }

  const groups: FooterGroup[] = [];
  if (information.length) {
    groups.push({ id: 'starter-information', title: 'Information', visible: true, items: information });
  }
  if (support.length) {
    groups.push({ id: 'starter-support', title: 'Support', visible: true, items: support });
  }
  return { version: 1, configured: false, groups };
}

/**
 * One-time migration of the legacy shape (menu_config.footer.columns +
 * CMS showInFooter) into the typed config. Dead items (custom with no
 * URL — the old gadget text) are dropped, duplicates removed.
 */
export function migrateLegacyFooter(
  legacyColumns: unknown,
  cmsFooterPages: FooterPageRef[],
): FooterConfig | null {
  const columns = Array.isArray(legacyColumns) ? legacyColumns : [];
  const hasCms = cmsFooterPages.some((p) => p.showInFooter && p.isActive);
  if (columns.length === 0 && !hasCms) return null;

  const seen = new Set<string>();
  const groups: FooterGroup[] = [];
  for (const colRaw of columns.slice(0, FOOTER_MAX_GROUPS)) {
    if (!colRaw || typeof colRaw !== 'object') continue;
    const col = colRaw as Record<string, unknown>;
    const items: FooterItem[] = [];
    const rawItems = Array.isArray(col.items) ? col.items : [];
    for (const itemRaw of rawItems) {
      if (items.length >= FOOTER_MAX_ITEMS_PER_GROUP) break;
      if (!itemRaw || typeof itemRaw !== 'object') continue;
      const i = itemRaw as Record<string, unknown>;
      const id = typeof i.id === 'string' && i.id ? i.id : starterId('legacy');
      const label = typeof i.label === 'string' ? i.label.trim() : '';
      if (i.type === 'category' && typeof i.categoryId === 'string' && i.categoryId) {
        const key = `category:${i.categoryId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push({
          id,
          type: 'category',
          refId: i.categoryId,
          ...(label ? { label } : {}),
          visible: true,
        });
      } else if (typeof i.url === 'string' && isSafeFooterUrl(i.url.trim()) && label) {
        const key = `custom:${i.url.trim()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push({ id, type: 'custom', label, url: i.url.trim(), visible: true });
      }
      // else: dead text item — dropped, never migrated.
    }
    groups.push({
      id: typeof col.id === 'string' && col.id ? col.id : starterId('legacy-group'),
      title: typeof col.title === 'string' ? col.title.trim() : '',
      visible: true,
      items,
    });
  }

  // CMS showInFooter pages not already present join the first group
  // (created as "Information" when there were no legacy columns).
  const pageUrls = new Set<string>();
  for (const g of groups) {
    for (const i of g.items) if (i.url) pageUrls.add(i.url);
  }
  const cmsItems: FooterItem[] = [];
  for (const page of cmsFooterPages
    .filter((p) => p.showInFooter && p.isActive)
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))) {
    const url = page.type === 'template' ? `/${page.slug}` : `/pages/${page.slug}`;
    if (pageUrls.has(url) || seen.has(`page:${page.id}`)) continue;
    seen.add(`page:${page.id}`);
    cmsItems.push({ id: starterId('page'), type: 'page', refId: page.id, visible: true });
  }
  if (cmsItems.length) {
    if (groups.length === 0) {
      groups.push({ id: 'starter-information', title: 'Information', visible: true, items: [] });
    }
    const target = groups[0];
    target.items = [...target.items, ...cmsItems].slice(0, FOOTER_MAX_ITEMS_PER_GROUP);
  }

  return { version: 1, configured: true, groups };
}

export interface ResolvedFooterItem {
  id: string;
  type: FooterItemType;
  label: string;
  url: string;
}

export interface ResolvedFooterGroup {
  id: string;
  title: string;
  items: ResolvedFooterItem[];
}

/**
 * Public resolution: visible groups/items only, entity refs resolved to
 * canonical URLs, inactive/deleted refs dropped, empty groups hidden.
 * Callers batch-load the entity maps (no N+1).
 */
export function resolveFooterGroups(
  config: FooterConfig,
  refs: {
    pages: Map<string, FooterPageRef>;
    categories: Map<string, FooterEntityRef>;
    brands: Map<string, FooterEntityRef>;
  },
): ResolvedFooterGroup[] {
  const out: ResolvedFooterGroup[] = [];
  for (const group of config.groups) {
    if (!group.visible) continue;
    const items: ResolvedFooterItem[] = [];
    for (const item of group.items) {
      if (!item.visible) continue;
      const resolved = resolveFooterItem(item, refs);
      if (resolved) items.push(resolved);
    }
    if (items.length) out.push({ id: group.id, title: group.title, items });
  }
  return out;
}

function resolveFooterItem(
  item: FooterItem,
  refs: {
    pages: Map<string, FooterPageRef>;
    categories: Map<string, FooterEntityRef>;
    brands: Map<string, FooterEntityRef>;
  },
): ResolvedFooterItem | null {
  switch (item.type) {
    case 'page': {
      const page = item.refId ? refs.pages.get(item.refId) : undefined;
      if (!page || !page.isActive) return null;
      return {
        id: item.id,
        type: item.type,
        label: item.label || page.title,
        url: page.type === 'template' ? `/${page.slug}` : `/pages/${page.slug}`,
      };
    }
    case 'category': {
      const cat = item.refId ? refs.categories.get(item.refId) : undefined;
      if (!cat || !cat.isActive) return null;
      return {
        id: item.id,
        type: item.type,
        label: item.label || cat.name,
        url: `/category/${cat.slug}`,
      };
    }
    case 'brand': {
      const brand = item.refId ? refs.brands.get(item.refId) : undefined;
      if (!brand || !brand.isActive) return null;
      return {
        id: item.id,
        type: item.type,
        label: item.label || brand.name,
        url: `/brand/${brand.slug}`,
      };
    }
    case 'system': {
      const link = item.systemKey ? SYSTEM_FOOTER_LINKS[item.systemKey] : undefined;
      if (!link) return null;
      return { id: item.id, type: item.type, label: item.label || link.label, url: link.url };
    }
    case 'custom': {
      if (!item.url || !item.label || !isSafeFooterUrl(item.url)) return null;
      return { id: item.id, type: item.type, label: item.label, url: item.url };
    }
  }
}

/** Item ids whose entity ref no longer exists (admin broken warning). */
export function findBrokenFooterItems(
  config: FooterConfig,
  existing: { pageIds: Set<string>; categoryIds: Set<string>; brandIds: Set<string> },
): string[] {
  const broken: string[] = [];
  for (const group of config.groups) {
    for (const item of group.items) {
      if (!item.refId) continue;
      const set =
        item.type === 'page'
          ? existing.pageIds
          : item.type === 'category'
            ? existing.categoryIds
            : item.type === 'brand'
              ? existing.brandIds
              : null;
      if (set && !set.has(item.refId)) broken.push(item.id);
    }
  }
  return broken;
}
