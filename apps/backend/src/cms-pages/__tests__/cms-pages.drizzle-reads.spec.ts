import {
  ConflictException,
  ForbiddenException,
  Global,
  Module,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { CmsPagesModule } from '../cms-pages.module';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { MediaService } from '../../media/media.service';
import { MediaResolverService } from '../../media/media-resolver.service';
import { CmsPagesService } from '../cms-pages.service';
import { mapCmsPageRow } from '../cms-pages-drizzle.repository';

/**
 * Dual-path read tests (packet3, brands pattern). Selection goes
 * through the closure-flag system only ('cms-pages.reads'); these
 * tests build a real ClosureFlagsService from env objects so the
 * matrix below is the production selection logic, not a stub of it.
 *
 * 'cms-pages.reads' registration in the shipped registry is a
 * separate packet step; enabled-path tests pass an injected registry
 * containing the key, while the default-off test uses the real
 * shipped registry and proves fail-to-Prisma either way (unknown key
 * never enables; registered default is off). Fakes only for
 * Prisma/DatabaseService/MediaResolverService: these prove flag
 * selection, SQL/parameter shape and row mapping logic — they are
 * NOT golden/equivalence proof against a real DB (DEC-22), which
 * must pass on staging before the flag is turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

/** Raw tx.query row: config is JSONB already parsed by pg. */
const rawRow = {
  tenantId: TENANT_ID,
  id: 'page-1',
  slug: 'about',
  title: 'About',
  content: '<p>Hi</p>',
  isActive: true,
  showInFooter: true,
  sortOrder: 2,
  type: 'template',
  templateKey: 'about',
  config: { hero: { title: 'আমাদের সম্পর্কে' }, items: [1, 'two', null] },
  metaDescription: null,
  ogImage: null,
  effectiveDate: null,
  version: 3,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};

/** Exact Prisma shape: scalar fields in model order. */
const expectedRow = { ...rawRow };

const FULL_KEYS = [
  'tenantId',
  'id',
  'slug',
  'title',
  'content',
  'isActive',
  'showInFooter',
  'sortOrder',
  'type',
  'templateKey',
  'config',
  'metaDescription',
  'ogImage',
  'effectiveDate',
  'version',
  'createdAt',
  'updatedAt',
];

function makePrisma() {
  return {
    cmsPage: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-row' }]),
      findFirst: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      create: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      update: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      delete: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
    },
    systemSetting: { findMany: jest.fn().mockResolvedValue([]) },
  };
}

function makeMedia() {
  return { resolve: jest.fn().mockResolvedValue({}) };
}

/** Fake DatabaseService: records withTenant args, serves canned rows. */
function makeDatabase(rows: Record<string, unknown>[] = [rawRow]) {
  const query = jest.fn(async (_text: string, _params?: unknown[]) => rows);
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

/** Injected registry containing the key (registration is a later step). */
const REGISTERED = {
  'cms-pages.reads': {
    owner: 'drizzle-migration',
    description:
      'CMS pages module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the cms-pages Prisma read path at L3.',
  },
  // packet17-E: known but never enabled here — writes stay Prisma.
  'cms-pages.writes': {
    owner: 'drizzle-migration',
    description: 'test registry entry (writes closure, off)',
    expiry: 'test',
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
    DRIZZLE_CLOSURES: 'cms-pages.reads',
  });
}

function makeService(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
  media = makeMedia(),
) {
  return new CmsPagesService(
    prisma as never,
    media as never,
    database as never,
    flags,
  );
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('mapCmsPageRow', () => {
  it('returns the Prisma shape: tenantId naming, key order, Dates, nulls, config untouched', () => {
    const mapped = mapCmsPageRow({ ...rawRow });
    expect(Object.keys(mapped)).toEqual(FULL_KEYS);
    expect(mapped).toEqual(expectedRow);
    // JSONB config passes through by reference — never re-parsed/defaulted.
    expect(mapped.config).toBe(rawRow.config);
    expect(mapped.metaDescription).toBeNull();
    expect(mapped.effectiveDate).toBeNull();
    expect(mapped.createdAt).toBeInstanceOf(Date);
    expect(mapped.updatedAt).toBeInstanceOf(Date);
  });

  it('preserves null config and non-object JSONB values exactly', () => {
    expect(mapCmsPageRow({ ...rawRow, config: null }).config).toBeNull();
    expect(mapCmsPageRow({ ...rawRow, config: [1, 2] }).config).toEqual([
      1, 2,
    ]);
    expect(mapCmsPageRow({ ...rawRow, config: 'plain' }).config).toBe(
      'plain',
    );
    expect(mapCmsPageRow({ ...rawRow, config: false }).config).toBe(false);
  });

  it('normalises string timestamps (incl. effectiveDate) to Date', () => {
    const mapped = mapCmsPageRow({
      ...rawRow,
      effectiveDate: '2026-11-13T00:00:00.000Z',
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-02T11:30:00.000Z',
    });
    expect(mapped.effectiveDate).toEqual(new Date('2026-11-13T00:00:00.000Z'));
    expect(mapped.createdAt).toEqual(new Date('2026-12-01T10:00:00.000Z'));
    expect(mapped.updatedAt).toEqual(new Date('2026-12-02T11:30:00.000Z'));
  });
});

describe('CmsPagesService closure-flag read selection', () => {
  it('real shipped registry, default off: fails to Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const flags = new ClosureFlagsService({
      env: {} as NodeJS.ProcessEnv,
      auditLog: () => {},
      warnLog: () => {},
    });
    const service = makeService(prisma, database, flags);
    await expect(inTenant(() => service.findAll())).resolves.toEqual([
      { id: 'prisma-row' },
    ]);
    await expect(inTenant(() => service.findOne('page-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('default off: all five reads stay on Prisma with exact args, database untouched', async () => {
    const prisma = makePrisma();
    prisma.cmsPage.findFirst.mockResolvedValue({
      id: 'prisma-row',
      isActive: true,
      content: '',
      config: null,
    });
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, makeFlags({}));

    await expect(service.findAll()).resolves.toEqual([{ id: 'prisma-row' }]);
    expect(prisma.cmsPage.findMany).toHaveBeenCalledWith({
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
    });
    await service.findActivePublic();
    expect(prisma.cmsPage.findMany).toHaveBeenLastCalledWith({
      where: { isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { title: 'asc' }],
      select: { id: true, slug: true, title: true, type: true, updatedAt: true },
    });
    await service.findActiveForFooter();
    expect(prisma.cmsPage.findMany).toHaveBeenLastCalledWith({
      where: { isActive: true, showInFooter: true },
      orderBy: [{ sortOrder: 'asc' }, { title: 'asc' }],
      select: { id: true, slug: true, title: true, type: true },
    });
    await service.findOne('page-1');
    expect(prisma.cmsPage.findFirst).toHaveBeenLastCalledWith({
      where: { id: 'page-1' },
    });
    await service.findBySlug('about');
    expect(prisma.cmsPage.findFirst).toHaveBeenLastCalledWith({
      where: { slug: 'about' },
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags unwired: Prisma path (fail-to-Prisma), database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database);
    await expect(service.findOne('page-1')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags and DatabaseService unwired: Prisma path still works', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma);
    await expect(service.findOne('page-1')).resolves.toEqual({
      id: 'prisma-row',
    });
  });

  it('master off: list entry alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({ DRIZZLE_CLOSURES: 'cms-pages.reads' }),
    );
    await expect(inTenant(() => service.findOne('page-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('master off: per-closure override alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({ DRIZZLE_CLOSURE_CMS_PAGES_READS: 'true' }),
    );
    await expect(inTenant(() => service.findOne('page-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('list enable: findAll runs tenant-scoped pure SQL, bare array shape unchanged', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([rawRow]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() => service.findAll());

    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "CmsPage" c');
    expect(sql).toContain('c.tenant_id AS "tenantId"');
    expect(sql).toContain('c.config');
    expect(sql).toContain(`(c."effectiveDate" AT TIME ZONE 'UTC')`);
    expect(sql).toContain(`(c."createdAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain('WHERE c.tenant_id = $1');
    expect(sql).toContain(
      'ORDER BY c."sortOrder" ASC, c."createdAt" DESC, c.id DESC',
    );
    expect(sql).not.toContain('LIMIT');
    expect(params).toEqual([TENANT_ID]);

    expect(result).toEqual([expectedRow]);
    expect(Object.keys(result[0])).toEqual(FULL_KEYS);
    expect(prisma.cmsPage.findMany).not.toHaveBeenCalled();
  });

  it('list enable: findActivePublic narrow shape, isActive bound, title order + id tiebreaker', async () => {
    const prisma = makePrisma();
    const publicRaw = {
      id: 'page-1',
      slug: 'about',
      title: 'About',
      type: 'template',
      updatedAt: new Date('2026-12-02T11:30:00.000Z'),
    };
    const { database, query } = makeDatabase([publicRaw]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() => service.findActivePublic());

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain(
      'SELECT c.id, c.slug, c.title, c.type, ' +
        `(c."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
    );
    expect(sql).toContain('WHERE c.tenant_id = $1 AND c."isActive" = $2');
    expect(sql).toContain(
      'ORDER BY c."sortOrder" ASC, c.title ASC, c.id ASC',
    );
    expect(params).toEqual([TENANT_ID, true]);
    expect(result).toEqual([publicRaw]);
    expect(Object.keys(result[0])).toEqual([
      'id',
      'slug',
      'title',
      'type',
      'updatedAt',
    ]);
    expect(prisma.cmsPage.findMany).not.toHaveBeenCalled();
  });

  it('list enable: findActiveForFooter narrow shape, both flags bound', async () => {
    const prisma = makePrisma();
    const footerRaw = {
      id: 'page-1',
      slug: 'about',
      title: 'About',
      type: 'template',
    };
    const { database, query } = makeDatabase([footerRaw]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() => service.findActiveForFooter());

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('SELECT c.id, c.slug, c.title, c.type FROM "CmsPage" c');
    expect(sql).toContain(
      'WHERE c.tenant_id = $1 AND c."isActive" = $2 AND c."showInFooter" = $3',
    );
    expect(sql).toContain(
      'ORDER BY c."sortOrder" ASC, c.title ASC, c.id ASC',
    );
    expect(params).toEqual([TENANT_ID, true, true]);
    expect(result).toEqual([footerRaw]);
    expect(Object.keys(result[0])).toEqual(['id', 'slug', 'title', 'type']);
    expect(prisma.cmsPage.findMany).not.toHaveBeenCalled();
  });

  it('override true (no list entry): findOne returns the mapped row, Prisma untouched', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([rawRow]);
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURE_CMS_PAGES_READS: 'true',
      }),
    );

    const result = await inTenant(() => service.findOne('page-1'));

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1');
    expect(params).toEqual([TENANT_ID, 'page-1']);
    expect(result).toEqual(expectedRow);
    expect(prisma.cmsPage.findFirst).not.toHaveBeenCalled();
  });

  it('list enable: findBySlug returns row with public post-processing, Prisma untouched', async () => {
    const prisma = makePrisma();
    const media = makeMedia();
    const { database, query } = makeDatabase([
      { ...rawRow, content: '<img src="/uploads/banner.jpg">', config: {} },
    ]);
    const service = makeService(prisma, database, listEnabledFlags(), media);

    const result: any = await inTenant(() => service.findBySlug('about'));

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE c.tenant_id = $1 AND c.slug = $2 LIMIT 1');
    expect(params).toEqual([TENANT_ID, 'about']);
    // No derivatives resolved: stored content/config served as-is.
    expect(result.content).toBe('<img src="/uploads/banner.jpg">');
    expect(result.config).toEqual({});
    expect(Object.keys(result)).toEqual(FULL_KEYS);
    expect(prisma.cmsPage.findFirst).not.toHaveBeenCalled();
  });

  it('override false beats list entry: Prisma path (rollback lever)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'cms-pages.reads',
        DRIZZLE_CLOSURE_CMS_PAGES_READS: 'false',
      }),
    );
    await expect(inTenant(() => service.findOne('page-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort match: listed tenant reads via Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([rawRow]);
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'cms-pages.reads',
        DRIZZLE_CLOSURE_CMS_PAGES_READS_TENANTS: `${OTHER_TENANT_ID},${TENANT_ID}`,
      }),
    );
    await expect(inTenant(() => service.findOne('page-1'))).resolves.toEqual(
      expectedRow,
    );
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.cmsPage.findFirst).not.toHaveBeenCalled();
  });

  it('cohort mismatch: unlisted tenant stays on Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'cms-pages.reads',
        DRIZZLE_CLOSURE_CMS_PAGES_READS_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await expect(inTenant(() => service.findOne('page-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort configured but no tenant context: Prisma (membership unproven)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'cms-pages.reads',
        DRIZZLE_CLOSURE_CMS_PAGES_READS_TENANTS: TENANT_ID,
      }),
    );
    await expect(service.findOne('page-1')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma, undefined, listEnabledFlags());
    await expect(inTenant(() => service.findAll())).rejects.toThrow(
      /not wired into CmsPagesModule/,
    );
    await expect(inTenant(() => service.findBySlug('about'))).rejects.toThrow(
      /not wired into CmsPagesModule/,
    );
    expect(prisma.cmsPage.findMany).not.toHaveBeenCalled();
    expect(prisma.cmsPage.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: findOne/findBySlug missing row throws the identical 404', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([]);
    const service = makeService(prisma, database, listEnabledFlags());

    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      NotFoundException,
    );
    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      'Page not found',
    );
    await expect(inTenant(() => service.findBySlug('nope'))).rejects.toThrow(
      'Page not found',
    );
    expect(prisma.cmsPage.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: findBySlug inactive page throws the identical 404', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([{ ...rawRow, isActive: false }]);
    const service = makeService(prisma, database, listEnabledFlags());

    await expect(inTenant(() => service.findBySlug('about'))).rejects.toThrow(
      'Page is not active',
    );
    expect(prisma.cmsPage.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma', async () => {
    const prisma = makePrisma();
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom) };
    const service = makeService(prisma, database, listEnabledFlags());

    await expect(inTenant(() => service.findAll())).rejects.toBe(boom);
    await expect(inTenant(() => service.findOne('page-1'))).rejects.toBe(boom);
    await expect(inTenant(() => service.findBySlug('about'))).rejects.toBe(boom);
    expect(prisma.cmsPage.findMany).not.toHaveBeenCalled();
    expect(prisma.cmsPage.findFirst).not.toHaveBeenCalled();
  });

  it('enabled without tenant context: fails before any query', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, listEnabledFlags());

    const err = await service.findAll().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: 'TENANT_CONTEXT_REQUIRED',
      message: 'Tenant context is required',
    });
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.cmsPage.findMany).not.toHaveBeenCalled();
  });

  it('enabled: writes and their existence checks stay on Prisma', async () => {
    const prisma = makePrisma();
    prisma.cmsPage.findFirst.mockResolvedValue(null);
    const { database, withTenant } = makeDatabase([rawRow]);
    const service = makeService(prisma, database, listEnabledFlags());

    await inTenant(() =>
      service.create({ slug: 'new', title: 'New', content: '' } as never),
    );
    expect(prisma.cmsPage.create).toHaveBeenCalledTimes(1);

    prisma.cmsPage.findFirst.mockResolvedValue({ id: 'page-1', slug: 'about' });
    await inTenant(() => service.update('page-1', { title: 'X' } as never));
    expect(prisma.cmsPage.update).toHaveBeenCalledTimes(1);
    await expect(inTenant(() => service.remove('page-1'))).resolves.toEqual({
      message: 'Page deleted',
    });
    expect(prisma.cmsPage.delete).toHaveBeenCalledWith({
      where: { id: 'page-1' },
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: create slug conflict still detected via Prisma check', async () => {
    const prisma = makePrisma();
    prisma.cmsPage.findFirst.mockResolvedValue({ id: 'page-1', slug: 'about' });
    const { database, withTenant } = makeDatabase([rawRow]);
    const service = makeService(prisma, database, listEnabledFlags());

    await expect(
      inTenant(() =>
        service.create({ slug: 'about', title: 'A', content: '' } as never),
      ),
    ).rejects.toThrow(ConflictException);
    expect(prisma.cmsPage.create).not.toHaveBeenCalled();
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
      delete process.env.DRIZZLE_CLOSURE_CMS_PAGES_READS;
      const prisma = makePrisma();
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), CmsPagesModule],
      })
        // MediaModule's other providers need app-global deps
        // (MediaQueueService); only the resolver reaches this service.
        .overrideProvider(MediaService)
        .useValue({})
        .overrideProvider(MediaResolverService)
        .useValue(makeMedia())
        .compile();
      try {
        const service = moduleRef.get(CmsPagesService);
        await expect(service.findOne('page-1')).resolves.toEqual({
          id: 'prisma-row',
        });
        expect(prisma.cmsPage.findFirst).toHaveBeenCalledTimes(1);
      } finally {
        await moduleRef.close();
      }
    });

    it('wired flags + database providers reach the service', async () => {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase([rawRow]);
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), CmsPagesModule],
      })
        .overrideProvider(MediaService)
        .useValue({})
        .overrideProvider(MediaResolverService)
        .useValue(makeMedia())
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(listEnabledFlags())
        .compile();
      try {
        const service = moduleRef.get(CmsPagesService);
        await expect(
          inTenant(() => service.findOne('page-1')),
        ).resolves.toEqual(expectedRow);
        expect(withTenant).toHaveBeenCalledTimes(1);
        expect(prisma.cmsPage.findFirst).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
