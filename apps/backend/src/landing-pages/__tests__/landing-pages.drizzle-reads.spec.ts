import {
  ForbiddenException,
  Global,
  Module,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { LandingPagesModule } from '../landing-pages.module';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import {
  LandingPagesService,
  LANDING_CUSTOM_CODE_FEATURE,
} from '../landing-pages.service';
import {
  escapeLikePattern,
  mapLandingPagePublicRow,
  mapLandingPageRow,
} from '../landing-pages-drizzle.repository';

/**
 * Dual-path read tests (packet6, tags pattern). Selection goes
 * through the closure-flag system only ('landing-pages.reads');
 * these tests build a real ClosureFlagsService from env objects so
 * the matrix below is the production selection logic, not a stub.
 *
 * 'landing-pages.reads' is NOT in the shipped registry yet — its
 * registry entry and env pass-throughs land in the integration
 * packet, which this batch must not touch. Every test therefore
 * passes an injected registry containing the key; there is
 * deliberately no real-shipped-registry test, because until
 * registration the flag service treats the key as unknown
 * (fail-to-Prisma in production, throw in dev/test). Fakes only for
 * Prisma/DatabaseService/entitlements: these prove flag selection,
 * SQL/parameter shape and row mapping — NOT golden/equivalence
 * proof against a real DB (DEC-22), which must pass on staging
 * before the flag is turned on anywhere, public routes included.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

const SECTIONS = [{ type: 'hero', heading: 'Sale' }];
const TRACKING = { pixelId: '123' };

/** Raw tx.query row, as pg returns it (JSONB already parsed). */
const rawRow = {
  tenantId: TENANT_ID,
  id: 'lp-1',
  title: 'Eid Sale',
  slug: 'eid-sale',
  pageType: 'template',
  templateId: null,
  sections: SECTIONS,
  customHtml: null,
  customCss: null,
  customJs: null,
  productIds: ['p-1'],
  comboIds: [],
  trackingJson: TRACKING,
  isActive: true,
  isDraft: false,
  publishedAt: new Date('2026-12-01T10:00:00.000Z'),
  createdAt: new Date('2026-11-30T09:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};

/** Exact Prisma full-row shape, fields in model order. */
const expectedRow = { ...rawRow };

/** PUBLIC_PAGE_SELECT shape: same minus tenantId, select order. */
const expectedPublicRow = {
  id: 'lp-1',
  title: 'Eid Sale',
  slug: 'eid-sale',
  pageType: 'template',
  templateId: null,
  sections: SECTIONS,
  customHtml: null,
  customCss: null,
  customJs: null,
  productIds: ['p-1'],
  comboIds: [],
  trackingJson: TRACKING,
  isActive: true,
  isDraft: false,
  publishedAt: new Date('2026-12-01T10:00:00.000Z'),
  createdAt: new Date('2026-11-30T09:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};

const PUBLIC_SELECT = {
  id: true,
  title: true,
  slug: true,
  pageType: true,
  templateId: true,
  sections: true,
  customHtml: true,
  customCss: true,
  customJs: true,
  productIds: true,
  comboIds: true,
  trackingJson: true,
  isActive: true,
  isDraft: true,
  publishedAt: true,
  createdAt: true,
  updatedAt: true,
};

function makePrisma() {
  return {
    landingPage: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-row' }]),
      count: jest.fn().mockResolvedValue(41),
      findFirst: jest
        .fn()
        .mockResolvedValue({ id: 'prisma-row', pageType: 'template' }),
      create: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      update: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      delete: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
    },
  };
}

function makeEntitlements(customAllowed = true) {
  return {
    canUse: (key: string) =>
      key === LANDING_CUSTOM_CODE_FEATURE ? customAllowed : true,
  };
}

/** Fake DatabaseService: records withTenant args, serves canned rows. */
function makeDatabase(
  rows: Record<string, unknown>[] = [rawRow],
  total = '41',
) {
  const query = jest.fn(async (text: string, _params?: unknown[]) =>
    text.includes('count(*)::text AS total') ? [{ total }] : rows,
  );
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

/** Injected registry containing the key (not yet in the shipped one). */
const REGISTERED = {
  'landing-pages.reads': {
    owner: 'drizzle-migration',
    description:
      'Landing pages module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the landing-pages Prisma read path at L3.',
  },
  'landing-pages.writes': {
    owner: 'drizzle-migration',
    description:
      'landing-pages module write closures (packet17-G) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the landing-pages Prisma write path at L3.',
  },
};

function makeFlags(env: Record<string, string>): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}

/** Master on + closure enabled via the DRIZZLE_CLOSURES list. */
function listEnabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'landing-pages.reads',
  });
}

function makeService(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
  customAllowed = true,
) {
  return new LandingPagesService(
    prisma as never,
    makeEntitlements(customAllowed) as never,
    database as never,
    flags,
  );
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('mapLandingPageRow / mapLandingPagePublicRow', () => {
  it('full row: Prisma shape, key order, JSONB identity passthrough', () => {
    const mapped = mapLandingPageRow({ ...rawRow });
    expect(Object.keys(mapped)).toEqual([
      'tenantId', 'id', 'title', 'slug', 'pageType', 'templateId',
      'sections', 'customHtml', 'customCss', 'customJs', 'productIds',
      'comboIds', 'trackingJson', 'isActive', 'isDraft', 'publishedAt',
      'createdAt', 'updatedAt',
    ]);
    expect(mapped).toEqual(expectedRow);
    // JSONB untouched: same reference pg parsed, never re-parsed.
    expect(mapped.sections).toBe(SECTIONS);
    expect(mapped.trackingJson).toBe(TRACKING);
    expect(mapped.publishedAt).toBeInstanceOf(Date);
  });

  it('public row: select shape and order, no tenantId key', () => {
    const mapped = mapLandingPagePublicRow({ ...rawRow });
    expect(Object.keys(mapped)).toEqual(Object.keys(PUBLIC_SELECT));
    expect(mapped).toEqual(expectedPublicRow);
    expect(mapped).not.toHaveProperty('tenantId');
  });

  it('nulls stay null; string timestamps normalise to Date', () => {
    const mapped = mapLandingPageRow({
      ...rawRow,
      sections: null,
      productIds: null,
      comboIds: null,
      trackingJson: null,
      publishedAt: null,
      createdAt: '2026-11-30T09:00:00.000Z',
      updatedAt: '2026-12-02T11:30:00.000Z',
    });
    expect(mapped.sections).toBeNull();
    expect(mapped.productIds).toBeNull();
    expect(mapped.comboIds).toBeNull();
    expect(mapped.trackingJson).toBeNull();
    expect(mapped.publishedAt).toBeNull();
    expect(mapped.createdAt).toEqual(new Date('2026-11-30T09:00:00.000Z'));
    expect(mapped.updatedAt).toEqual(new Date('2026-12-02T11:30:00.000Z'));
  });
});

describe('escapeLikePattern', () => {
  it('escapes %, _ and backslash so they match literally', () => {
    expect(escapeLikePattern('50%_off\\sale')).toBe('50\\%\\_off\\\\sale');
    expect(escapeLikePattern('eid')).toBe('eid');
    expect(escapeLikePattern('')).toBe('');
  });
});

describe('LandingPagesService closure-flag read selection', () => {
  it('default off: all four reads stay on Prisma with exact args, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, makeFlags({}));

    await expect(
      service.list({ page: 2, perPage: 20, search: ' eid ', status: 'published' }),
    ).resolves.toEqual({
      data: [{ id: 'prisma-row' }],
      meta: { total: 41, page: 2, perPage: 20, totalPages: 3 },
    });
    const where = {
      OR: [
        { title: { contains: 'eid', mode: 'insensitive' } },
        { slug: { contains: 'eid', mode: 'insensitive' } },
      ],
      isActive: true,
      isDraft: false,
    };
    expect(prisma.landingPage.findMany).toHaveBeenCalledWith({
      where,
      skip: 20,
      take: 20,
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
    });
    expect(prisma.landingPage.count).toHaveBeenCalledWith({ where });

    await expect(service.findById('lp-1')).resolves.toEqual({
      id: 'prisma-row',
      pageType: 'template',
    });
    expect(prisma.landingPage.findFirst).toHaveBeenCalledWith({
      where: { id: 'lp-1' },
    });

    await service.findBySlug('eid-sale');
    expect(prisma.landingPage.findFirst).toHaveBeenLastCalledWith({
      where: { slug: 'eid-sale' },
      select: PUBLIC_SELECT,
    });

    await service.findPublishedBySlug('eid-sale');
    expect(prisma.landingPage.findFirst).toHaveBeenLastCalledWith({
      where: { slug: 'eid-sale', isActive: true, isDraft: false },
      select: PUBLIC_SELECT,
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags unwired / database unwired: Prisma path (fail-to-Prisma)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    await expect(
      makeService(prisma, database).findById('lp-1'),
    ).resolves.toMatchObject({ id: 'prisma-row' });
    await expect(
      new LandingPagesService(prisma as never).findById('lp-1'),
    ).resolves.toMatchObject({ id: 'prisma-row' });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('master off: list entry or override alone never enables Drizzle', async () => {
    const envs: Record<string, string>[] = [
      { DRIZZLE_CLOSURES: 'landing-pages.reads' },
      { DRIZZLE_CLOSURE_LANDING_PAGES_READS: 'true' },
    ];
    for (const env of envs) {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase();
      const service = makeService(prisma, database, makeFlags(env));
      await expect(inTenant(() => service.findById('lp-1'))).resolves.toMatchObject({
        id: 'prisma-row',
      });
      expect(withTenant).not.toHaveBeenCalled();
    }
  });

  it('override false beats list entry: Prisma path (rollback lever)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'landing-pages.reads',
        DRIZZLE_CLOSURE_LANDING_PAGES_READS: 'false',
      }),
    );
    await expect(inTenant(() => service.findById('lp-1'))).resolves.toMatchObject({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('list enable: paginated list runs tenant-scoped pure SQL, exact meta', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([rawRow], '41');
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() =>
      service.list({ page: 2, perPage: 20 }),
    );

    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query).toHaveBeenCalledTimes(2);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "LandingPage" lp');
    expect(sql).toContain('lp.tenant_id AS "tenantId"');
    expect(sql).toContain('lp."customJs"');
    expect(sql).toContain(`(lp."publishedAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain(`(lp."updatedAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain('WHERE lp.tenant_id = $1');
    expect(sql).not.toContain('ILIKE');
    expect(sql).toContain('ORDER BY lp."updatedAt" DESC, lp.id DESC');
    expect(sql).toContain('LIMIT $2 OFFSET $3');
    expect(params).toEqual([TENANT_ID, 20, 20]);

    const [countSql, countParams] = query.mock.calls[1];
    expect(countSql).toContain('SELECT count(*)::text AS total');
    expect(countSql).toContain('WHERE lp.tenant_id = $1');
    expect(countSql).not.toContain('LIMIT');
    expect(countParams).toEqual([TENANT_ID]);

    expect(result).toEqual({
      data: [expectedRow],
      meta: { total: 41, page: 2, perPage: 20, totalPages: 3 },
    });
    expect(typeof result.meta.total).toBe('number');
    expect(prisma.landingPage.findMany).not.toHaveBeenCalled();
    expect(prisma.landingPage.count).not.toHaveBeenCalled();
  });

  it('list enable + search/status: trimmed, ILIKE escaped, status bound params', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([rawRow], '1');
    const service = makeService(prisma, database, listEnabledFlags());

    await inTenant(() =>
      service.list({ search: ' 50%_off\\ ', status: 'published' }),
    );

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain(
      `WHERE lp.tenant_id = $1 AND (lp.title ILIKE $2 ESCAPE '\\' ` +
        `OR lp.slug ILIKE $2 ESCAPE '\\') ` +
        `AND lp."isActive" = $3 AND lp."isDraft" = $4`,
    );
    expect(sql).toContain('LIMIT $5 OFFSET $6');
    expect(params).toEqual([TENANT_ID, '%50\\%\\_off\\\\%', true, false, 20, 0]);
    // Count query shares WHERE/params minus LIMIT/OFFSET.
    expect(query.mock.calls[1][1]).toEqual((params as unknown[]).slice(0, 4));
    expect(prisma.landingPage.findMany).not.toHaveBeenCalled();
  });

  it.each([
    ['draft', 'lp."isDraft" = $2', [TENANT_ID, true, 20, 0]],
    [
      'unpublished',
      'lp."isActive" = $2 AND lp."isDraft" = $3',
      [TENANT_ID, false, false, 20, 0],
    ],
    ['bogus-status', null, [TENANT_ID, 20, 0]],
    [undefined, null, [TENANT_ID, 20, 0]],
  ])('list enable + status %s: exact filter mapping', async (status, frag, params) => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([rawRow], '1');
    const service = makeService(prisma, database, listEnabledFlags());

    await inTenant(() => service.list({ status }));

    const [sql, actualParams] = query.mock.calls[0];
    if (frag) expect(sql).toContain(frag);
    else expect(sql).toContain('WHERE lp.tenant_id = $1 ORDER BY');
    expect(actualParams).toEqual(params);
  });

  it('list enable: page/perPage clamp is shared with the Prisma path', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([], '0');
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() =>
      service.list({ page: Number.NaN, perPage: 100000 }),
    );

    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, 100, 0]);
    expect(result.meta).toEqual({
      total: 0,
      page: 1,
      perPage: 100,
      totalPages: 0,
    });
  });

  it('override true (no list entry): findById returns the mapped full row', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([rawRow]);
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURE_LANDING_PAGES_READS: 'true',
      }),
    );

    const result = await inTenant(() => service.findById('lp-1'));

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE lp.tenant_id = $1 AND lp.id = $2 LIMIT 1');
    expect(params).toEqual([TENANT_ID, 'lp-1']);
    expect(result).toEqual(expectedRow);
    expect(prisma.landingPage.findFirst).not.toHaveBeenCalled();
  });

  it('list enable: findBySlug is the public shape, tenantId never selected', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([rawRow]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() => service.findBySlug('eid-sale'));

    const [sql, params] = query.mock.calls[0];
    expect(sql).not.toContain('tenant_id AS');
    expect(sql).toContain('WHERE lp.tenant_id = $1 AND lp.slug = $2 LIMIT 1');
    expect(params).toEqual([TENANT_ID, 'eid-sale']);
    expect(result).toEqual(expectedPublicRow);
    expect(result).not.toHaveProperty('tenantId');
    expect(prisma.landingPage.findFirst).not.toHaveBeenCalled();
  });

  it('list enable: findPublishedBySlug binds isActive/isDraft, public shape', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([rawRow]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() =>
      service.findPublishedBySlug('eid-sale'),
    );

    const [sql, params] = query.mock.calls[0];
    expect(sql).not.toContain('tenant_id AS');
    expect(sql).toContain(
      'WHERE lp.tenant_id = $1 AND lp.slug = $2 ' +
        'AND lp."isActive" = $3 AND lp."isDraft" = $4 LIMIT 1',
    );
    expect(params).toEqual([TENANT_ID, 'eid-sale', true, false]);
    expect(result).toEqual(expectedPublicRow);
    expect(prisma.landingPage.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: custom page without the micro add-on 404s on both slug reads', async () => {
    const prisma = makePrisma();
    const customRow = { ...rawRow, pageType: 'custom', customHtml: '<h1>x</h1>' };
    const { database } = makeDatabase([customRow]);
    const locked = makeService(prisma, database, listEnabledFlags(), false);
    await expect(
      inTenant(() => locked.findBySlug('eid-sale')),
    ).rejects.toThrow('Landing page not found');
    await expect(
      inTenant(() => locked.findPublishedBySlug('eid-sale')),
    ).rejects.toThrow(NotFoundException);

    const allowed = makeService(prisma, database, listEnabledFlags(), true);
    await expect(
      inTenant(() => allowed.findPublishedBySlug('eid-sale')),
    ).resolves.toMatchObject({ pageType: 'custom' });
    expect(prisma.landingPage.findFirst).not.toHaveBeenCalled();
  });

  it('cohort match reads via Drizzle; mismatch / no context stay on Prisma', async () => {
    const cohort = (tenants: string) =>
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'landing-pages.reads',
        DRIZZLE_CLOSURE_LANDING_PAGES_READS_TENANTS: tenants,
      });

    const prisma = makePrisma();
    const match = makeDatabase([rawRow]);
    await expect(
      inTenant(() =>
        makeService(prisma, match.database, cohort(`${OTHER_TENANT_ID},${TENANT_ID}`)).findById('lp-1'),
      ),
    ).resolves.toEqual(expectedRow);
    expect(match.withTenant).toHaveBeenCalledTimes(1);

    const mismatch = makeDatabase();
    await expect(
      inTenant(() =>
        makeService(prisma, mismatch.database, cohort(OTHER_TENANT_ID)).findById('lp-1'),
      ),
    ).resolves.toMatchObject({ id: 'prisma-row' });
    expect(mismatch.withTenant).not.toHaveBeenCalled();

    // Cohort configured but no tenant context: membership unproven.
    const noContext = makeDatabase();
    await expect(
      makeService(prisma, noContext.database, cohort(TENANT_ID)).findPublishedBySlug('eid-sale'),
    ).resolves.toMatchObject({ id: 'prisma-row' });
    expect(noContext.withTenant).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma, undefined, listEnabledFlags());
    await expect(inTenant(() => service.list({}))).rejects.toThrow(
      /not wired into LandingPagesModule/,
    );
    await expect(inTenant(() => service.findById('lp-1'))).rejects.toThrow(
      /not wired into LandingPagesModule/,
    );
    await expect(inTenant(() => service.findBySlug('x'))).rejects.toThrow(
      /not wired into LandingPagesModule/,
    );
    await expect(
      inTenant(() => service.findPublishedBySlug('x')),
    ).rejects.toThrow(/not wired into LandingPagesModule/);
    expect(prisma.landingPage.findMany).not.toHaveBeenCalled();
    expect(prisma.landingPage.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: missing rows throw the identical 404 on all single reads', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([]);
    const service = makeService(prisma, database, listEnabledFlags());
    for (const read of [
      () => service.findById('nope'),
      () => service.findBySlug('nope'),
      () => service.findPublishedBySlug('nope'),
    ]) {
      await expect(inTenant(read)).rejects.toThrow(NotFoundException);
      await expect(inTenant(read)).rejects.toThrow('Landing page not found');
    }
    expect(prisma.landingPage.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma', async () => {
    const prisma = makePrisma();
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom) };
    const service = makeService(prisma, database, listEnabledFlags());
    await expect(inTenant(() => service.list({}))).rejects.toBe(boom);
    await expect(inTenant(() => service.findById('lp-1'))).rejects.toBe(boom);
    await expect(
      inTenant(() => service.findPublishedBySlug('x')),
    ).rejects.toBe(boom);
    expect(prisma.landingPage.findMany).not.toHaveBeenCalled();
    expect(prisma.landingPage.findFirst).not.toHaveBeenCalled();
  });

  it('enabled without tenant context: fails before any query (public-route caveat)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, listEnabledFlags());

    // @Public() published/preview routes normally arrive host-resolved
    // via TenantMiddleware; an unknown-host request has no context and
    // a globally-enabled closure must fail closed, not guess a tenant.
    const err = await service
      .findPublishedBySlug('eid-sale')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: 'TENANT_CONTEXT_REQUIRED',
      message: 'Tenant context is required',
    });
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.landingPage.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: writes and their internal checks stay on Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([rawRow]);
    const service = makeService(prisma, database, listEnabledFlags());

    await inTenant(() =>
      service.create({ title: 'New', slug: 'new-page' } as never),
    );
    expect(prisma.landingPage.create).toHaveBeenCalledTimes(1);
    await inTenant(() => service.update('lp-1', { title: 'Renamed' }));
    await inTenant(() => service.publish('lp-1'));
    await inTenant(() => service.unpublish('lp-1'));
    await inTenant(() => service.remove('lp-1'));
    // update/publish/unpublish/remove existence checks: Prisma findFirst.
    expect(prisma.landingPage.findFirst).toHaveBeenCalledTimes(4);
    expect(prisma.landingPage.findFirst).toHaveBeenCalledWith({
      where: { id: 'lp-1' },
    });
    expect(prisma.landingPage.update).toHaveBeenCalledTimes(3);
    expect(prisma.landingPage.delete).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  describe('module wiring', () => {
    const savedEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...savedEnv };
    });

    function prismaStubModule(prisma: ReturnType<typeof makePrisma>) {
      // PrismaModule is @Global in the real app; mirror that here.
      @Global()
      @Module({
        providers: [{ provide: PrismaService, useValue: prisma }],
        exports: [PrismaService],
      })
      class PrismaStubModule {}
      return PrismaStubModule;
    }

    it('flag-off boot needs no DB URL and reads via Prisma', async () => {
      delete process.env.DATABASE_URL;
      delete process.env.TENANT_DATABASE_URL;
      delete process.env.DRIZZLE_DATABASE_ENABLED;
      delete process.env.DRIZZLE_CLOSURES;
      delete process.env.DRIZZLE_CLOSURE_LANDING_PAGES_READS;
      const prisma = makePrisma();
      // Flags overridden with the injected registry: the key is not in
      // the shipped registry until the integration packet, so the real
      // provider would (correctly) throw on the unknown key in test
      // env. Everything else is the real module wiring. Entitlements
      // are @Optional and unwired here (template page still serves).
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), LandingPagesModule],
      })
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(makeFlags({}))
        .compile();
      try {
        const service = moduleRef.get(LandingPagesService);
        await expect(service.findById('lp-1')).resolves.toMatchObject({
          id: 'prisma-row',
        });
        expect(prisma.landingPage.findFirst).toHaveBeenCalledTimes(1);
      } finally {
        await moduleRef.close();
      }
    });

    it('wired flags + database providers reach the service', async () => {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase([rawRow]);
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), LandingPagesModule],
      })
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(listEnabledFlags())
        .compile();
      try {
        const service = moduleRef.get(LandingPagesService);
        await expect(
          inTenant(() => service.findPublishedBySlug('eid-sale')),
        ).resolves.toEqual(expectedPublicRow);
        expect(withTenant).toHaveBeenCalledTimes(1);
        expect(prisma.landingPage.findFirst).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
