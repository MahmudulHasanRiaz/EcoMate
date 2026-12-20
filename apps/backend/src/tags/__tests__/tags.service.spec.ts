import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { TagsService } from '../tags.service';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * PLP scale round — the tags facet list (GET /tags/facets): the query
 * itself is the contract. Membership is restricted to tags carried by
 * at least one VISIBLE product (active, not a draft — the same gate
 * the public product reads use), so the storefront filter rail can
 * never offer a tag whose archive would be empty, and tags used only
 * by drafts/inactive products stay out. Shape matches findAll: a bare
 * array of tag rows with _count.products, name-ordered.
 */
describe('TagsService.findFacets (PLP scale round)', () => {
  const query = jest.fn();
  const database = {
    withTenant: jest.fn(async (_t: string, fn: any) => fn({ query })),
  };
  const service = new TagsService(
    {} as never,
    database as never,
  );

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('queries only tags used by at least one active, non-draft product', async () => {
    query.mockResolvedValue([]);
    await service.findFacets();
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "Tag" t');
    expect(sql).toContain('EXISTS');
    expect(sql).toContain('p."isActive" = $2');
    expect(sql).toContain('p.status <> $3');
    expect(sql).toContain('ORDER BY t.name ASC');
    expect(params).toEqual([expect.any(String), true, 'draft']);
  });

  it('returns the tag rows untouched (bare array, findAll shape)', async () => {
    const rows = [
      {
        id: 'tag-1',
        name: 'Cotton',
        slug: 'cotton',
        productCount: 3,
        _count: { products: 3 },
      },
      {
        id: 'tag-2',
        name: 'Sale',
        slug: 'sale',
        productCount: 1,
        _count: { products: 1 },
      },
    ];
    query.mockResolvedValue(
      rows.map((r) => ({
        tenantId: 't1',
        ...r,
        productsCount: String(r._count.products),
        createdAt: new Date(),
        updatedAt: new Date(),
      })),
    );
    const result = await service.findFacets();
    expect(result).toEqual(
      rows.map((r) =>
        expect.objectContaining({
          id: r.id,
          name: r.name,
          slug: r.slug,
          productCount: r.productCount,
          _count: r._count,
        }),
      ),
    );
  });
});
