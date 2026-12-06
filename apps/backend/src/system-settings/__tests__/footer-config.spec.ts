import {
  buildStarterFooter,
  findBrokenFooterItems,
  isSafeFooterUrl,
  migrateLegacyFooter,
  resolveFooterGroups,
  validateFooterConfig,
  type FooterConfig,
  type FooterPageRef,
} from '../footer-config';

const page = (over: Partial<FooterPageRef>): FooterPageRef => ({
  id: 'p1',
  slug: 'about',
  title: 'About Us',
  type: 'template',
  isActive: true,
  content: 'real content',
  ...over,
});

describe('validateFooterConfig', () => {
  it('accepts a typed config and normalises visibility', () => {
    const result = validateFooterConfig({
      version: 1,
      configured: true,
      groups: [
        {
          id: 'g1',
          title: 'Shop',
          items: [
            { id: 'i1', type: 'category', refId: 'c1' },
            { id: 'i2', type: 'custom', label: 'Blog', url: 'https://example.com/blog' },
          ],
        },
      ],
    });
    expect(result.ok).toBe(true);
    expect(result.value?.groups[0].visible).toBe(true);
    expect(result.value?.groups[0].items[0].visible).toBe(true);
  });

  it('rejects over-limit groups/items, unsafe URLs and missing refs', () => {
    const many = validateFooterConfig({
      version: 1,
      configured: true,
      groups: Array.from({ length: 7 }, (_, i) => ({ id: `g${i}`, title: 'x', items: [] })),
    });
    expect(many.ok).toBe(false);

    const unsafe = validateFooterConfig({
      version: 1,
      configured: true,
      groups: [
        {
          id: 'g1',
          title: 'x',
          items: [{ id: 'i1', type: 'custom', label: 'x', url: 'javascript:alert(1)' }],
        },
      ],
    });
    expect(unsafe.ok).toBe(false);

    const missingRef = validateFooterConfig({
      version: 1,
      configured: true,
      groups: [{ id: 'g1', title: 'x', items: [{ id: 'i1', type: 'brand' }] }],
    });
    expect(missingRef.ok).toBe(false);
  });

  it('configured empty stays empty', () => {
    const result = validateFooterConfig({ version: 1, configured: true, groups: [] });
    expect(result.ok).toBe(true);
    expect(result.value?.groups).toEqual([]);
  });
});

describe('isSafeFooterUrl', () => {
  it.each([
    ['/about', true],
    ['//evil.example', false],
    ['https://example.com/x', true],
    ['javascript:alert(1)', false],
    ['data:text/html,x', false],
    ['mailto:a@b.com', true],
    ['tel:+8801700000000', true],
    ['/a b', false],
    ['/a\\b', false],
  ])('%s -> %s', (url, expected) => {
    expect(isSafeFooterUrl(url)).toBe(expected);
  });
});

describe('buildStarterFooter', () => {
  it('includes only content-aware common links, never gadget/brand items', () => {
    const starter = buildStarterFooter([
      page({ id: 'about', slug: 'about' }),
      page({ id: 'terms', slug: 'terms-conditions', content: '', config: { sections: [] } }),
      page({ id: 'faq', slug: 'faq', content: '', config: { items: [{ q: 'a' }] } }),
    ]);
    const labels = starter.groups.flatMap((g) => g.items.map((i) => i.label || i.systemKey));
    expect(labels).toContain('About us');
    expect(labels).not.toContain('Terms & Conditions');
    expect(labels).toContain('FAQ');
    expect(starter.configured).toBe(false);
    const types = starter.groups.flatMap((g) => g.items.map((i) => i.type));
    expect(types).not.toContain('category');
    expect(types).not.toContain('brand');
  });

  it('merges legacy showInFooter pages deduped', () => {
    const starter = buildStarterFooter([
      page({ id: 'about', slug: 'about', showInFooter: true }),
      page({ id: 'custom', slug: 'warranty', title: 'Warranty', type: 'content', showInFooter: true }),
    ]);
    const pageIds = starter.groups.flatMap((g) =>
      g.items.filter((i) => i.type === 'page').map((i) => i.refId),
    );
    expect(pageIds.filter((id) => id === 'about')).toHaveLength(1);
    expect(pageIds).toContain('custom');
  });
});

describe('migrateLegacyFooter', () => {
  it('drops dead text items, dedupes, and appends CMS footer pages', () => {
    const migrated = migrateLegacyFooter(
      [
        {
          id: 'shop',
          title: 'Shop By',
          items: [
            { id: 's1', type: 'custom', label: 'iPhone' },
            { id: 's2', type: 'category', label: 'Phones', categoryId: 'c1' },
            { id: 's3', type: 'category', label: 'Phones again', categoryId: 'c1' },
            { id: 's4', type: 'custom', label: 'About us', url: '/about' },
          ],
        },
      ],
      [page({ id: 'about', slug: 'about', showInFooter: true })],
    );
    expect(migrated?.configured).toBe(true);
    const items = migrated!.groups[0].items;
    expect(items.map((i) => i.label)).toEqual(['Phones', 'About us']);
  });

  it('returns null when there is nothing to migrate', () => {
    expect(migrateLegacyFooter([], [])).toBeNull();
    expect(migrateLegacyFooter(undefined, [])).toBeNull();
  });
});

describe('resolveFooterGroups', () => {
  const config: FooterConfig = {
    version: 1,
    configured: true,
    groups: [
      {
        id: 'g1',
        title: 'Shop',
        visible: true,
        items: [
          { id: 'i1', type: 'category', refId: 'c1', visible: true },
          { id: 'i2', type: 'category', refId: 'gone', visible: true },
          { id: 'i3', type: 'brand', refId: 'b1', label: 'Our Brand', visible: true },
          { id: 'i4', type: 'page', refId: 'p1', visible: false },
        ],
      },
      {
        id: 'g2',
        title: 'Hidden',
        visible: false,
        items: [{ id: 'i5', type: 'system', systemKey: 'home', visible: true }],
      },
      { id: 'g3', title: 'Empty', visible: true, items: [] },
    ],
  };
  const refs = {
    pages: new Map([['p1', page({})]]),
    categories: new Map([['c1', { id: 'c1', name: 'Phones', slug: 'phones', isActive: true }]]),
    brands: new Map([['b1', { id: 'b1', name: 'Brand', slug: 'brand', isActive: true }]]),
  };

  it('resolves canonical URLs, drops broken/invisible, hides empty groups', () => {
    const resolved = resolveFooterGroups(config, refs);
    expect(resolved).toHaveLength(1);
    expect(resolved[0].items).toEqual([
      { id: 'i1', type: 'category', label: 'Phones', url: '/category/phones' },
      { id: 'i3', type: 'brand', label: 'Our Brand', url: '/brand/brand' },
    ]);
  });

  it('reports broken refs for the admin warning', () => {
    expect(
      findBrokenFooterItems(config, {
        pageIds: new Set(['p1']),
        categoryIds: new Set(['c1']),
        brandIds: new Set(['b1']),
      }),
    ).toEqual(['i2']);
  });
});
