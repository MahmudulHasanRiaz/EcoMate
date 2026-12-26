import { describe, expect, it } from 'vitest';
import {
  buildSearchUrl,
  clearRecentSearches,
  flattenGroups,
  getRecentSearches,
  MAX_RECENT_SEARCHES,
  parseConsoleLink,
  RECENT_SEARCHES_KEY,
  saveRecentSearch,
  SEARCH_TYPES,
  TYPE_STATUSES,
  type SearchGroup,
} from './search';

function fakeStore(initial: Record<string, string> = {}) {
  const data = { ...initial };
  return {
    data,
    getItem: (key: string) => data[key] ?? null,
    setItem: (key: string, value: string) => {
      data[key] = value;
    },
    removeItem: (key: string) => {
      delete data[key];
    },
  };
}

describe('buildSearchUrl', () => {
  it('encodes the query and defaults the limit', () => {
    expect(buildSearchUrl('e2e test')).toBe(
      '/search?q=e2e+test&limit=5',
    );
  });

  it('adds type and status only when set', () => {
    expect(buildSearchUrl('inv', 'invoice', 'OPEN')).toBe(
      '/search?q=inv&limit=5&type=invoice&status=OPEN',
    );
    expect(buildSearchUrl('inv', 'all', '')).toBe('/search?q=inv&limit=5');
  });
});

describe('flattenGroups', () => {
  it('flattens in display order and skips empty groups', () => {
    const groups: SearchGroup[] = [
      { type: 'tenant', label: 'Tenants', items: [] },
      {
        type: 'invoice',
        label: 'Invoices',
        items: [
          { type: 'invoice', id: '1', title: 'A', subtitle: '', link: '/billing' },
          { type: 'invoice', id: '2', title: 'B', subtitle: '', link: '/billing' },
        ],
      },
      {
        type: 'user',
        label: 'Users',
        items: [
          { type: 'user', id: '3', title: 'C', subtitle: '', link: '/users' },
        ],
      },
    ];
    expect(flattenGroups(groups).map((i) => i.id)).toEqual(['1', '2', '3']);
  });
});

describe('parseConsoleLink', () => {
  it('splits path and query', () => {
    expect(parseConsoleLink('/billing?tab=invoices')).toEqual({
      to: '/billing',
      search: { tab: 'invoices' },
    });
  });

  it('returns a plain path unchanged', () => {
    expect(parseConsoleLink('/tenants/abc')).toEqual({ to: '/tenants/abc' });
  });
});

describe('recent searches', () => {
  it('stores most-recent-first, deduped, capped at 5', () => {
    const store = fakeStore();
    saveRecentSearch('alpha', store);
    saveRecentSearch('beta', store);
    saveRecentSearch('alpha', store);
    expect(getRecentSearches(store)).toEqual(['alpha', 'beta']);
    for (let i = 0; i < MAX_RECENT_SEARCHES + 2; i++) {
      saveRecentSearch(`q${i}`, store);
    }
    const recent = getRecentSearches(store);
    expect(recent).toHaveLength(MAX_RECENT_SEARCHES);
    expect(recent[0]).toBe(`q${MAX_RECENT_SEARCHES + 1}`);
  });

  it('ignores blank queries and tolerates corrupt storage', () => {
    const store = fakeStore();
    saveRecentSearch('   ', store);
    expect(getRecentSearches(store)).toEqual([]);
    store.setItem(RECENT_SEARCHES_KEY, 'not-json');
    expect(getRecentSearches(store)).toEqual([]);
    store.setItem(RECENT_SEARCHES_KEY, JSON.stringify(['a', 1, null]));
    expect(getRecentSearches(store)).toEqual(['a']);
  });

  it('clearRecentSearches removes the key', () => {
    const store = fakeStore();
    saveRecentSearch('alpha', store);
    clearRecentSearches(store);
    expect(getRecentSearches(store)).toEqual([]);
    expect(store.data[RECENT_SEARCHES_KEY]).toBeUndefined();
  });
});

describe('search vocabularies', () => {
  it('every status-filtered type is a known search type', () => {
    const types = new Set(SEARCH_TYPES.map((t) => t.type));
    for (const type of Object.keys(TYPE_STATUSES)) {
      expect(types.has(type)).toBe(true);
    }
  });

  it('status lists are non-empty and unique', () => {
    for (const [type, statuses] of Object.entries(TYPE_STATUSES)) {
      expect(statuses.length, type).toBeGreaterThan(0);
      expect(new Set(statuses).size, type).toBe(statuses.length);
    }
  });
});

import { normalizeSearchResponse } from './search';

describe('normalizeSearchResponse (⌘K crash root)', () => {
  it('survives the payloads that black-screened the palette', () => {
    // No groups at all, group without items, null status, missing link/title.
    expect(normalizeSearchResponse(null, 'canary')).toEqual({
      q: 'canary',
      groups: [],
      total: 0,
    });
    expect(normalizeSearchResponse({ total: '3' }).total).toBe(3);
    const result = normalizeSearchResponse({
      groups: [
        { type: 'tenant' },
        {
          type: 'tenant',
          items: [
            { id: 7, title: 'Canary', status: null },
            { name: 'No link', status: 42, subtitle: { x: 1 } },
            null,
            'junk',
          ],
        },
        null,
      ],
    });
    expect(result.groups[0].items).toEqual([]);
    expect(result.groups[0].label).toBe('Tenants');
    expect(result.groups[1].items).toHaveLength(2);
    expect(result.groups[1].items[0]).toMatchObject({
      id: '7',
      title: 'Canary',
      link: '/',
    });
    expect(result.groups[1].items[0].status).toBeUndefined();
    expect(result.groups[1].items[1].subtitle).toBe('');
    expect(result.total).toBe(2);
    expect(() => flattenGroups(result.groups)).not.toThrow();
    expect(flattenGroups(undefined as never)).toEqual([]);
    expect(parseConsoleLink(undefined as never)).toEqual({ to: '/' });
    expect(parseConsoleLink('javascript:alert(1)')).toEqual({ to: '/' });
  });
});

describe('normalizeSearchResponse (Rust contract)', () => {
  it('maps the real Rust /search shape (plural keys, no groups)', () => {
    const result = normalizeSearchResponse(
      {
        query: 'canary',
        tenants: [
          {
            id: 't-1',
            slug: 'canary-test-store',
            name: 'Canary Test Store',
            status: 'TRIAL',
            ownerEmail: 'owner@example.com',
          },
        ],
        users: [],
        invoices: [
          {
            id: 'i-1',
            number: 'INV-1',
            tenantId: 't-1',
            status: 'OPEN',
            total: '499.5',
            currency: 'BDT',
          },
        ],
        leads: [
          {
            id: 'l-1',
            name: 'Canary Lead',
            contact: '01',
            status: 'NEW',
            source: 'web',
          },
        ],
      },
      'canary',
    );
    expect(result.q).toBe('canary');
    expect(result.total).toBe(3);
    expect(result.groups[0]).toMatchObject({ type: 'tenant', label: 'Tenants' });
    expect(result.groups[0].items[0]).toMatchObject({
      title: 'Canary Test Store',
      subtitle: 'canary-test-store',
      status: 'TRIAL',
      link: '/tenants/t-1',
    });
    expect(result.groups[1].items[0].title).toBe('INV-1');
    expect(flattenGroups(result.groups)).toHaveLength(3);
  });

  it('only advertises types the backend can return', () => {
    expect(SEARCH_TYPES.map((t) => t.type)).toEqual([
      'tenant',
      'user',
      'invoice',
      'lead',
    ]);
  });
});

import {
  getRecentPages,
  matchPaletteItems,
  paletteItemForPath,
  saveRecentPage,
} from './search';

describe('palette pages/actions (cycle-10)', () => {
  it('settings/help/actions match, even 1 character', () => {
    expect(matchPaletteItems('settings').length).toBeGreaterThan(0);
    expect(
      matchPaletteItems('settings').some((i) => i.kind === 'settings'),
    ).toBe(true);
    expect(matchPaletteItems('h').some((i) => i.label.includes('Help'))).toBe(
      true,
    );
    expect(
      matchPaletteItems('new coupon').some(
        (i) => i.link === '/billing?tab=coupons&action=new-coupon',
      ),
    ).toBe(true);
    expect(
      matchPaletteItems('new invoice').some((i) => i.kind === 'action'),
    ).toBe(true);
    expect(
      matchPaletteItems('new tenant').some((i) => i.link === '/tenants/new'),
    ).toBe(true);
  });
  it('matches Bangla queries', () => {
    expect(matchPaletteItems('সেটিংস').length).toBeGreaterThan(0);
    expect(matchPaletteItems('হেল্প').some((i) => i.link === '/help')).toBe(
      true,
    );
  });
  it('empty query offers actions + help', () => {
    const items = matchPaletteItems('');
    expect(items.some((i) => i.kind === 'action')).toBe(true);
    expect(items.some((i) => i.kind === 'help')).toBe(true);
  });
  it('recent pages round-trip, catalogued only', () => {
    const store = fakeStore();
    saveRecentPage('/billing', store);
    saveRecentPage('/settings/oauth', store);
    saveRecentPage('/tenants/some-uuid', store);
    saveRecentPage('/billing', store);
    expect(getRecentPages(store).map((i) => i.link)).toEqual([
      '/billing',
      '/settings/oauth',
    ]);
    expect(paletteItemForPath('/tenants/abc')).toBeUndefined();
  });
});
