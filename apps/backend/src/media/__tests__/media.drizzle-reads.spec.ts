jest.mock('../../prisma/prisma.module', () => {
  const { Global, Module } = require('@nestjs/common');
  const { PrismaService } = require('../../prisma/prisma.service');

  @Global()
  @Module({
    providers: [
      {
        provide: PrismaService,
        useFactory: () => (globalThis as any).__mediaPrismaStub,
      },
    ],
    exports: [PrismaService],
  })
  class PrismaModule {}
  return { PrismaModule };
});

import {
  BadRequestException,
  ForbiddenException,
  Global,
  Module,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { MediaModule } from '../media.module';
import { PrismaModule } from '../../prisma/prisma.module';
import { MediaQueueService } from '../media-queue/media-queue.service';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { MediaService } from '../media.service';
import {
  escapeLikePattern,
  mapMediaAttachmentRow,
  mapMediaRow,
} from '../media-drizzle.repository';

/**
 * Dual-path read tests (packet8 batch B, hr-leave pattern).
 * Selection goes through the closure-flag system only
 * ('media.reads'); these tests build a real ClosureFlagsService
 * from env objects so the matrix below is the production selection
 * logic, not a stub.
 *
 * Scope under test: findAll/findOne flip (listForOperator/
 * detailForOperator delegate to them); packet11-D adds
 * getAttachments, listFolders, foldersForOperator stats and
 * MediaResolverService.resolve. Uploads, writes, storage and
 * folder writes stay on Prisma even with the closure enabled
 * — asserted below. The
 * `category` derivation runs in the service on both paths.
 *
 * 'media.reads' is NOT in the shipped registry yet — its registry
 * entry and env pass-throughs land in the integration packet,
 * which this batch must not touch. Every test therefore passes an
 * injected registry containing the key; there is deliberately no
 * real-shipped-registry test. Fakes only for Prisma/
 * DatabaseService: these prove flag selection, SQL/parameter shape
 * and row shape logic — they are NOT golden/equivalence proof
 * against a real DB (DEC-22), which must pass on staging before
 * the flag is turned on anywhere.
 */

/** QueueModule provides MediaQueueService in the app; stub it global here. */
@Global()
@Module({
  providers: [
    {
      provide: MediaQueueService,
      useValue: { deleteDerivatives: jest.fn(), schedule: jest.fn() },
    },
  ],
  exports: [MediaQueueService],
})
class MediaQueueStubModule {}

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

const rawMediaRow = {
  tenantId: TENANT_ID,
  id: 'media-1',
  filename: 't/11111111-2222-4333-8444-555555555555/products/shoe.jpg',
  url: '/api/files?key=tenants%2F11111111-2222-4333-8444-555555555555%2Fproducts%2Fshoe.jpg',
  mimeType: 'image/jpeg',
  size: 1200,
  hash: 'abc123',
  alt: 'Shoe',
  width: 800,
  height: 600,
  sourceUrl: null,
  uploadedBy: 'user-1',
  processingStatus: 'READY',
  processingError: null,
  derivativeManifest: { version: 2, widths: [320, 640] },
  blurUrl: '/blur/shoe.jpg',
  folder: 'products',
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};

const rawMediaRow2 = {
  ...rawMediaRow,
  id: 'media-2',
  filename: 'note.txt',
  url: '/uploads/note.txt',
  mimeType: 'text/plain',
  size: 10,
  hash: null,
  alt: null,
  width: null,
  height: null,
  uploadedBy: null,
  processingStatus: 'UPLOADED',
  derivativeManifest: null,
  blurUrl: null,
  folder: '',
};

const rawAttachmentRow = {
  tenantId: TENANT_ID,
  id: 'att-1',
  mediaId: 'media-1',
  entityType: 'product',
  entityId: 'prod-1',
  createdAt: new Date('2026-12-01T10:05:00.000Z'),
};

function makePrisma() {
  return {
    media: {
      findMany: jest.fn().mockResolvedValue([
        {
          ...rawMediaRow,
          attachments: [{ entityType: 'product', entityId: 'prod-1' }],
          _count: { attachments: 1 },
        },
      ]),
      count: jest.fn().mockResolvedValue(41),
      groupBy: jest.fn().mockResolvedValue([
        { folder: 'products', _count: { _all: 1 } },
      ]),
      findFirst: jest.fn().mockResolvedValue({
        ...rawMediaRow,
        attachments: [rawAttachmentRow],
        _count: { attachments: 1 },
      }),
      update: jest.fn().mockResolvedValue({ id: 'media-1', alt: 'New' }),
      delete: jest.fn().mockResolvedValue({ id: 'media-1' }),
      create: jest.fn().mockResolvedValue({ id: 'media-new' }),
    },
    mediaAttachment: {
      upsert: jest.fn().mockResolvedValue({ id: 'att-1' }),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    product: {
      findMany: jest
        .fn()
        .mockResolvedValue([{ id: 'prod-1', name: 'Shoe', slug: 'shoe' }]),
    },
    combo: {
      findMany: jest.fn().mockResolvedValue([{ id: 'combo-1', name: 'Set' }]),
    },
    category: {
      findMany: jest
        .fn()
        .mockResolvedValue([{ id: 'cat-1', name: 'Footwear' }]),
    },
    productVariant: {
      findMany: jest
        .fn()
        .mockResolvedValue([
          { id: 'var-1', sku: 'SKU-1', product: { name: 'Shoe' } },
        ]),
    },
    mediaFolder: {
      findMany: jest.fn().mockResolvedValue([{ path: 'products/summer' }]),
      findFirst: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue({ path: 'x' }),
      delete: jest.fn().mockResolvedValue({ id: 'folder-1' }),
    },
  };
}

function makeDatabase(
  responses: Record<string, unknown>[][] = [[rawMediaRow]],
) {
  const queue = [...responses];
  const query = jest.fn(async (_text: string, _params?: unknown[]) =>
    queue.length > 1 ? queue.shift()! : queue[0],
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

const REGISTERED = {
  'media.reads': {
    owner: 'drizzle-migration',
    description:
      'Media module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the media Prisma read path at L3.',
  },
  'media.writes': {
    owner: 'drizzle-migration',
    description: 'packet17-F write closure (off in read tests).',
    expiry: 'Remove with the media Prisma write path at L3.',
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

function listEnabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'media.reads',
  });
}

function makeService(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
): MediaService {
  return new MediaService(
    prisma as never,
    {} as never,
    { deleteDerivatives: jest.fn(), schedule: jest.fn() } as never,
    undefined,
    database as never,
    flags,
  );
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('Row mapping (exact Prisma shape, no widening)', () => {
  it('mapMediaRow: key order, nulls, manifest passthrough', () => {
    const mapped = mapMediaRow({ ...rawMediaRow });
    expect(mapped).toEqual(rawMediaRow);
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'filename',
      'url',
      'mimeType',
      'size',
      'hash',
      'alt',
      'width',
      'height',
      'sourceUrl',
      'uploadedBy',
      'processingStatus',
      'processingError',
      'derivativeManifest',
      'blurUrl',
      'folder',
      'createdAt',
      'updatedAt',
    ]);
    const nulled = mapMediaRow({
      ...rawMediaRow2,
      createdAt: '2026-12-01T10:00:00.000Z',
    });
    expect(nulled.derivativeManifest).toBeNull();
    expect(nulled.hash).toBeNull();
    expect(nulled.createdAt).toEqual(new Date('2026-12-01T10:00:00.000Z'));
    // Absent manifest key (fake/driver corner) normalises to null,
    // never undefined in the JSON shape.
    const { derivativeManifest: _omit, ...withoutManifest } = rawMediaRow;
    expect(mapMediaRow(withoutManifest).derivativeManifest).toBeNull();
  });

  it('mapMediaAttachmentRow: key order + values', () => {
    const mapped = mapMediaAttachmentRow({ ...rawAttachmentRow });
    expect(mapped).toEqual(rawAttachmentRow);
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'mediaId',
      'entityType',
      'entityId',
      'createdAt',
    ]);
  });

  it('escapeLikePattern escapes % _ and backslash literally', () => {
    expect(escapeLikePattern('a%b_c\\d')).toBe('a\\%b\\_c\\\\d');
    expect(escapeLikePattern('plain-name.jpg')).toBe('plain-name.jpg');
  });
});

describe('MediaService closure-flag read selection', () => {
  it('default off: findAll/findOne stay on Prisma with exact args, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, makeFlags({}));

    const result = await inTenant(() =>
      service.findAll({
        page: 2,
        perPage: 10,
        search: 'shoe',
        type: 'image',
        attached: 'yes',
        folder: 'products',
        category: 'products',
      }),
    );
    expect(prisma.media.findMany).toHaveBeenCalledWith({
      where: {
        tenantId: TENANT_ID,
        filename: { contains: 'shoe', mode: 'insensitive' },
        mimeType: { startsWith: 'image/' },
        attachments: { some: {} },
        AND: [
          {
            OR: [
              { folder: 'products' },
              { folder: { startsWith: 'products/' } },
            ],
          },
        ],
        OR: [{ folder: 'products' }, { folder: { startsWith: 'products/' } }],
      },
      skip: 10,
      take: 10,
      orderBy: { createdAt: 'desc' },
      include: {
        attachments: { select: { entityType: true, entityId: true } },
        _count: { select: { attachments: true } },
      },
    });
    expect(prisma.media.count).toHaveBeenCalledWith({
      where: expect.objectContaining({ tenantId: TENANT_ID }),
    });
    expect(result.meta).toEqual({
      total: 41,
      page: 2,
      perPage: 10,
      totalPages: 5,
    });
    expect(result.data[0].category).toBe('products');

    const one = await inTenant(() => service.findOne('media-1'));
    expect(prisma.media.findFirst).toHaveBeenCalledWith({
      where: { id: 'media-1', tenantId: TENANT_ID },
      include: {
        attachments: true,
        _count: { select: { attachments: true } },
      },
    });
    expect(one.category).toBe('products');
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags/database unwired: Prisma path + clamping unchanged', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma);
    const result = await inTenant(() =>
      service.findAll({ page: -3, perPage: 500 }),
    );
    expect(result.meta).toMatchObject({ page: 1, perPage: 100 });
    expect(prisma.media.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId: TENANT_ID },
        skip: 0,
        take: 100,
      }),
    );
  });

  it('master off: list entry and override alone never enable Drizzle', async () => {
    for (const env of [
      { DRIZZLE_CLOSURES: 'media.reads' },
      { DRIZZLE_CLOSURE_MEDIA_READS: 'true' },
    ]) {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase();
      const service = makeService(prisma, database, makeFlags(env));
      await inTenant(() => service.findAll({}));
      await inTenant(() => service.findOne('media-1'));
      expect(withTenant).not.toHaveBeenCalled();
    }
  });

  it('list enable: findAll full filter matrix, tenant-scoped pure SQL, exact data/meta', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [rawMediaRow, rawMediaRow2],
      [{ total: '41' }],
      [
        { mediaId: 'media-1', entityType: 'product', entityId: 'prod-1' },
        { mediaId: 'media-1', entityType: 'storefront', entityId: 'hero' },
      ],
    ]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() =>
      service.findAll({
        page: 2,
        perPage: 10,
        search: 'a%b_c\\d',
        type: 'other',
        attached: 'no',
        folder: 'products/summer',
        category: 'general',
      }),
    );

    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query).toHaveBeenCalledTimes(3);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "Media" m');
    expect(sql).toContain('m.tenant_id AS "tenantId"');
    expect(sql).toContain(`(m."createdAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain('WHERE m.tenant_id = $1');
    expect(sql).toContain(`m.filename ILIKE $2 ESCAPE '\\'`);
    expect(sql).toContain(
      'NOT (starts_with(m."mimeType", $3) OR starts_with(m."mimeType", $4) ' +
        'OR starts_with(m."mimeType", $5))',
    );
    expect(sql).toContain(
      'NOT EXISTS (SELECT 1 FROM "MediaAttachment" a ' +
        'WHERE a.tenant_id = $1 AND a."mediaId" = m.id)',
    );
    expect(sql).toContain('(m.folder = $6 OR starts_with(m.folder, $7))');
    expect(sql).toContain(
      'NOT ((m.folder = $8 OR m.folder = $9 OR m.folder = $10) OR ' +
        '(starts_with(m.folder, $11) OR starts_with(m.folder, $12) ' +
        'OR starts_with(m.folder, $13)))',
    );
    expect(sql).toContain('ORDER BY m."createdAt" DESC, m.id DESC');
    expect(sql).toContain('LIMIT $14 OFFSET $15');
    expect(sql).not.toContain('a%b');
    expect(params).toEqual([
      TENANT_ID,
      '%a\\%b\\_c\\\\d%',
      'image/',
      'video/',
      'audio/',
      'products/summer',
      'products/summer/',
      'products',
      'branding',
      'inbox',
      'products/',
      'branding/',
      'inbox/',
      10,
      10,
    ]);

    const [countSql, countParams] = query.mock.calls[1];
    expect(countSql).toContain('SELECT count(*)::text AS total FROM "Media" m');
    expect(countSql).not.toContain('LIMIT');
    expect(countParams).toEqual(params.slice(0, 13));

    const [attSql, attParams] = query.mock.calls[2];
    expect(attSql).toContain('FROM "MediaAttachment" a');
    expect(attSql).toContain(
      'WHERE a.tenant_id = $1 AND a."mediaId" = ANY($2::text[])',
    );
    expect(attSql).toContain('ORDER BY a."createdAt" ASC, a.id ASC');
    expect(attParams).toEqual([TENANT_ID, ['media-1', 'media-2']]);

    expect(result.meta).toEqual({
      total: 41,
      page: 2,
      perPage: 10,
      totalPages: 5,
    });
    expect(result.data[0]).toEqual({
      ...rawMediaRow,
      attachments: [
        { entityType: 'product', entityId: 'prod-1' },
        { entityType: 'storefront', entityId: 'hero' },
      ],
      _count: { attachments: 2 },
      category: 'products',
    });
    expect(Object.keys(result.data[0])).toEqual([
      ...Object.keys(rawMediaRow),
      'attachments',
      '_count',
      'category',
    ]);
    expect(result.data[1]).toEqual({
      ...rawMediaRow2,
      attachments: [],
      _count: { attachments: 0 },
      category: 'general',
    });
    expect(prisma.media.findMany).not.toHaveBeenCalled();
    expect(prisma.media.count).not.toHaveBeenCalled();
  });

  it('list enable: browse/type/attached-yes/category placeholders + empty page skips attachments query', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[], [{ total: '0' }]]);
    const service = makeService(prisma, database, listEnabledFlags());

    const empty = await inTenant(() =>
      service.findAll({
        page: 0,
        perPage: 500,
        type: 'video',
        attached: 'yes',
        folder: '',
        category: 'inbox',
      }),
    );
    expect(query).toHaveBeenCalledTimes(2);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain(
      'WHERE m.tenant_id = $1 AND starts_with(m."mimeType", $2) AND ' +
        'EXISTS (SELECT 1 FROM "MediaAttachment" a ' +
        'WHERE a.tenant_id = $1 AND a."mediaId" = m.id) AND ' +
        'm.folder = $3 AND (m.folder = $4 OR starts_with(m.folder, $5))',
    );
    expect(sql).toContain('LIMIT $6 OFFSET $7');
    expect(params).toEqual([
      TENANT_ID,
      'video/',
      '',
      'inbox',
      'inbox/',
      100,
      0,
    ]);
    expect(empty).toEqual({
      data: [],
      meta: { total: 0, page: 1, perPage: 100, totalPages: 0 },
    });

    // Unknown type/attached values and empty category filter
    // nothing, exactly as the Prisma where-builder.
    const { database: db2, query: q2 } = makeDatabase([[], [{ total: '0' }]]);
    const service2 = makeService(prisma, db2, listEnabledFlags());
    await inTenant(() =>
      service2.findAll({ type: 'bogus', attached: 'maybe', category: '' }),
    );
    expect(q2.mock.calls[0][0]).toContain('WHERE m.tenant_id = $1 ORDER');
    expect(q2.mock.calls[0][1]).toEqual([TENANT_ID, 24, 0]);
  });

  it('list enable: findOne full attachments + _count + category; missing row is the identical 404', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [{ ...rawMediaRow, folder: '' }],
      [rawAttachmentRow],
    ]);
    const service = makeService(prisma, database, listEnabledFlags());

    const one = await inTenant(() => service.findOne('media-1'));
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0][0]).toContain(
      'WHERE m.tenant_id = $1 AND m.id = $2 LIMIT 1',
    );
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, 'media-1']);
    expect(query.mock.calls[1][0]).toContain('a.tenant_id AS "tenantId"');
    expect(query.mock.calls[1][0]).toContain(
      'WHERE a.tenant_id = $1 AND a."mediaId" = $2',
    );
    expect(query.mock.calls[1][1]).toEqual([TENANT_ID, 'media-1']);
    expect(one).toEqual({
      ...rawMediaRow,
      folder: '',
      attachments: [rawAttachmentRow],
      _count: { attachments: 1 },
      // Root folder + product attachment derives 'products' in the
      // service, identically on both paths.
      category: 'products',
    });
    expect(prisma.media.findFirst).not.toHaveBeenCalled();

    const { database: db2, query: q2 } = makeDatabase([[]]);
    const service2 = makeService(prisma, db2, listEnabledFlags());
    await expect(inTenant(() => service2.findOne('nope'))).rejects.toThrow(
      NotFoundException,
    );
    await expect(inTenant(() => service2.findOne('nope'))).rejects.toThrow(
      'Media not found',
    );
    // No attachments query for a missing row.
    expect(
      q2.mock.calls.every(([sql]) => !sql.includes('MediaAttachment')),
    ).toBe(true);
  });

  it('list enable: invalid category/folder throw identical errors, folder first', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase();
    const service = makeService(prisma, database, listEnabledFlags());

    await expect(
      inTenant(() => service.findAll({ category: 'bogus' })),
    ).rejects.toThrow(BadRequestException);
    await expect(
      inTenant(() => service.findAll({ category: 'bogus' })),
    ).rejects.toThrow('category must be products, branding, inbox or general');
    await expect(
      inTenant(() => service.findAll({ folder: '../x', category: 'bogus' })),
    ).rejects.toThrow(/Invalid folder name/);
    expect(prisma.media.findMany).not.toHaveBeenCalled();
  });

  it('override false beats list entry; cohort mismatch stays Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();

    const rolledBack = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'media.reads',
        DRIZZLE_CLOSURE_MEDIA_READS: 'false',
      }),
    );
    await inTenant(() => rolledBack.findAll({}));
    await inTenant(() => rolledBack.findOne('media-1'));

    const cohort = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'media.reads',
        DRIZZLE_CLOSURE_MEDIA_READS_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await inTenant(() => cohort.findAll({}));
    await inTenant(() => cohort.findOne('media-1'));

    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.media.findMany).toHaveBeenCalledTimes(2);
    expect(prisma.media.findFirst).toHaveBeenCalledTimes(2);
  });

  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma, undefined, listEnabledFlags());
    await expect(inTenant(() => service.findAll({}))).rejects.toThrow(
      /not wired into MediaModule/,
    );
    await expect(inTenant(() => service.findOne('media-1'))).rejects.toThrow(
      /not wired into MediaModule/,
    );
    expect(prisma.media.findMany).not.toHaveBeenCalled();
    expect(prisma.media.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces; no tenant context fails before any query', async () => {
    const prisma = makePrisma();
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom) };
    const service = makeService(prisma, database, listEnabledFlags());
    await expect(inTenant(() => service.findAll({}))).rejects.toBe(boom);
    await expect(inTenant(() => service.findOne('media-1'))).rejects.toBe(boom);
    expect(prisma.media.findMany).not.toHaveBeenCalled();
    expect(prisma.media.findFirst).not.toHaveBeenCalled();

    const { database: db2, withTenant } = makeDatabase();
    const service2 = makeService(prisma, db2, listEnabledFlags());
    const err = await service2.findAll({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: 'TENANT_CONTEXT_REQUIRED',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: writes stay on Prisma (never flip)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, listEnabledFlags());

    await inTenant(() => service.updateMeta('media-1', { alt: 'New' }));
    expect(prisma.media.update).toHaveBeenCalledTimes(1);

    prisma.media.findFirst.mockResolvedValue({ id: 'media-1' });
    await inTenant(() => service.attach('media-1', 'product', 'prod-1'));
    expect(prisma.mediaAttachment.upsert).toHaveBeenCalledTimes(1);

    expect(withTenant).not.toHaveBeenCalled();
  });

  it('packet11-D enabled: getAttachments flips, tenant-predicated, exact details', async () => {
    const prisma = makePrisma();
    const attachments = [
      {
        ...rawAttachmentRow,
        id: 'att-1',
        entityType: 'product',
        entityId: 'prod-1',
      },
      {
        ...rawAttachmentRow,
        id: 'att-2',
        entityType: 'combo',
        entityId: 'combo-1',
      },
      {
        ...rawAttachmentRow,
        id: 'att-3',
        entityType: 'category',
        entityId: 'cat-1',
      },
      {
        ...rawAttachmentRow,
        id: 'att-4',
        entityType: 'variant',
        entityId: 'var-1',
      },
      {
        ...rawAttachmentRow,
        id: 'att-5',
        entityType: 'storefront',
        entityId: 'hero',
      },
      {
        ...rawAttachmentRow,
        id: 'att-6',
        entityType: 'product',
        entityId: 'gone',
      },
    ];
    const { database, withTenant, query } = makeDatabase([
      [{ id: 'media-1' }],
      attachments,
      [{ id: 'prod-1', name: 'Shoe', slug: 'shoe' }],
      [{ id: 'combo-1', name: 'Set' }],
      [{ id: 'cat-1', name: 'Footwear' }],
      [{ id: 'var-1', sku: 'SKU-1', productName: 'Shoe' }],
    ]);
    const service = makeService(prisma, database, listEnabledFlags());

    const details = await inTenant(() => service.getAttachments('media-1'));
    expect(details).toEqual([
      { entityType: 'product', entityId: 'prod-1', entityName: 'Shoe' },
      { entityType: 'combo', entityId: 'combo-1', entityName: 'Set' },
      { entityType: 'category', entityId: 'cat-1', entityName: 'Footwear' },
      { entityType: 'variant', entityId: 'var-1', entityName: 'Shoe (SKU-1)' },
      {
        entityType: 'storefront',
        entityId: 'hero',
        entityName: 'Storefront · hero',
      },
      { entityType: 'product', entityId: 'gone', entityName: 'gone' },
    ]);
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(6);
    for (const [sql, params] of query.mock.calls) {
      expect(sql).toContain('tenant_id = $1');
      expect(params[0]).toBe(TENANT_ID);
    }
    expect(query.mock.calls[5][0]).toContain(
      'LEFT JOIN "Product" p ON p.id = v."productId" AND p.tenant_id = $1',
    );
    expect(prisma.media.findFirst).not.toHaveBeenCalled();
    expect(prisma.product.findMany).not.toHaveBeenCalled();
  });

  it('packet11-D enabled: getAttachments missing media = identical 404; empty sets skip entity queries', async () => {
    const prisma = makePrisma();
    const missing = makeDatabase([[]]);
    const svcMissing = makeService(
      prisma,
      missing.database,
      listEnabledFlags(),
    );
    await expect(
      inTenant(() => svcMissing.getAttachments('nope')),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(missing.query).toHaveBeenCalledTimes(1);

    const empty = makeDatabase([[{ id: 'media-1' }], []]);
    const svcEmpty = makeService(prisma, empty.database, listEnabledFlags());
    await expect(
      inTenant(() => svcEmpty.getAttachments('media-1')),
    ).resolves.toEqual([]);
    expect(empty.query).toHaveBeenCalledTimes(2);
  });

  it('packet11-D off: getAttachments/listFolders keep exact Prisma args', async () => {
    const prisma = makePrisma();
    prisma.media.findFirst.mockResolvedValue({
      id: 'media-1',
      attachments: [
        { entityType: 'product', entityId: 'prod-1' },
        { entityType: 'variant', entityId: 'var-1' },
      ],
    });
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, makeFlags({}));

    const details = await inTenant(() => service.getAttachments('media-1'));
    expect(details).toEqual([
      { entityType: 'product', entityId: 'prod-1', entityName: 'Shoe' },
      { entityType: 'variant', entityId: 'var-1', entityName: 'Shoe (SKU-1)' },
    ]);
    expect(prisma.product.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['prod-1'] } },
      select: { id: true, name: true, slug: true },
    });
    expect(prisma.combo.findMany).not.toHaveBeenCalled();

    const tree = await inTenant(() => service.listFolders());
    expect(prisma.mediaFolder.findMany).toHaveBeenCalledWith({
      where: { tenantId: TENANT_ID },
      select: { path: true },
    });
    expect(tree.folders.map((f) => f.path)).toContain('products');
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('packet11-D enabled: listFolders + foldersForOperator flip with shared shaping', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [{ path: 'custom/nested' }],
      [
        { folder: 'products', count: 1 },
        { folder: 'custom/nested', count: 1 },
        { folder: '', count: 1 },
      ],
      // foldersForOperator Promise.all interleave: folderPaths,
      // stats, then folderCounts.
      [{ path: 'custom/nested' }],
      [
        { mimeType: 'image/png', files: 1, bytes: 100 },
        { mimeType: 'video/mp4', files: 1, bytes: 250 },
        { mimeType: 'application/pdf', files: 1, bytes: 7 },
      ],
      [
        { folder: 'products', count: 1 },
        { folder: 'custom/nested', count: 1 },
        { folder: '', count: 1 },
      ],
    ]);
    const service = makeService(prisma, database, listEnabledFlags());

    const tree = await inTenant(() => service.listFolders());
    expect(tree.rootFileCount).toBe(1);
    expect(tree.folders).toContainEqual(
      expect.objectContaining({
        path: 'custom/nested',
        fileCount: 1,
        totalCount: 1,
      }),
    );
    expect(tree.folders).toContainEqual(
      expect.objectContaining({ path: 'custom', fileCount: 0, totalCount: 1 }),
    );

    const operator = await inTenant(() =>
      service.foldersForOperator(TENANT_ID),
    );
    expect(operator.totalFiles).toBe(3);
    expect(operator.totalBytes).toBe(357);
    expect(operator.byKind).toEqual({ image: 1, video: 1, audio: 0, other: 1 });
    expect(withTenant).toHaveBeenCalledTimes(3);
    for (const [sql, params] of query.mock.calls) {
      expect(sql).toContain('tenant_id = $1');
      expect(params[0]).toBe(TENANT_ID);
    }
    expect(prisma.mediaFolder.findMany).not.toHaveBeenCalled();
    expect(prisma.media.findMany).not.toHaveBeenCalled();
  });

  it('packet11-D resolver: flips only with tenant + closure; no tenant stays Prisma', async () => {
    const { MediaResolverService } = await import('../media-resolver.service');
    const prisma = makePrisma();
    prisma.media.findMany.mockResolvedValue([
      {
        url: '/u/a.jpg',
        derivativeManifest: { small: '/u/a.webp' },
        blurUrl: '/u/blur',
        updatedAt: new Date('2026-12-01T10:00:00.000Z'),
      },
    ]);
    const { database, withTenant, query } = makeDatabase([
      [
        {
          url: '/u/a.jpg',
          derivativeManifest: { small: '/u/a-drizzle.webp' },
          blurUrl: null,
          updatedAt: new Date('2026-12-02T10:00:00.000Z'),
        },
      ],
    ]);
    const resolver = new MediaResolverService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    const flipped = await inTenant(() =>
      resolver.resolve(['/u/a.jpg', '/u/a.jpg', '']),
    );
    expect(flipped['/u/a.jpg'].derivativeManifest).toEqual({
      small: '/u/a-drizzle.webp',
    });
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toContain('m.tenant_id = $1');
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, ['/u/a.jpg']]);
    expect(prisma.media.findMany).not.toHaveBeenCalled();

    // No tenant context: public/central behaviour unchanged (Prisma).
    const unscoped = await resolver.resolve(['/u/a.jpg']);
    expect(unscoped['/u/a.jpg'].derivativeManifest).toEqual({
      small: '/u/a.webp',
    });
    expect(prisma.media.findMany).toHaveBeenCalledTimes(1);

    // Flags unwired (system-settings direct provider): fail-to-Prisma.
    const unwired = new MediaResolverService(prisma as never);
    await inTenant(() => unwired.resolve(['/u/a.jpg']));
    expect(prisma.media.findMany).toHaveBeenCalledTimes(2);

    // Enabled + tenant + database unwired: throws, no silent fallback.
    const miswired = new MediaResolverService(
      prisma as never,
      undefined,
      listEnabledFlags(),
    );
    await expect(
      inTenant(() => miswired.resolve(['/u/a.jpg'])),
    ).rejects.toThrow(/not wired for MediaResolverService/);
  });

  describe('module wiring', () => {
    const savedEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...savedEnv };
      delete (globalThis as any).__mediaPrismaStub;
    });

    it('flag-off boot needs no DB URL and reads via Prisma', async () => {
      delete process.env.DATABASE_URL;
      delete process.env.TENANT_DATABASE_URL;
      delete process.env.DRIZZLE_DATABASE_ENABLED;
      delete process.env.DRIZZLE_CLOSURES;
      delete process.env.DRIZZLE_CLOSURE_MEDIA_READS;
      const prisma = makePrisma();
      (globalThis as any).__mediaPrismaStub = prisma;
      // Flags overridden with the injected registry: 'media.reads'
      // is not in the shipped registry until the integration packet.
      // MediaQueueService is provided by QueueModule in the app and
      // PrismaModule is @Global there; both are supplied explicitly
      // here (PrismaModule is the mock above).
      const moduleRef = await Test.createTestingModule({
        imports: [MediaModule, PrismaModule, MediaQueueStubModule],
      })
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(makeFlags({}))
        .compile();
      try {
        const service = moduleRef.get(MediaService);
        const result = await inTenant(() => service.findAll({}));
        expect(result.meta.total).toBe(41);
        expect(prisma.media.findMany).toHaveBeenCalledTimes(1);
      } finally {
        await moduleRef.close();
      }
    });

    it('wired flags + database providers reach the service', async () => {
      const prisma = makePrisma();
      (globalThis as any).__mediaPrismaStub = prisma;
      const { database, withTenant } = makeDatabase([
        [rawMediaRow],
        [{ total: '1' }],
        [],
      ]);
      const moduleRef = await Test.createTestingModule({
        imports: [MediaModule, PrismaModule, MediaQueueStubModule],
      })
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(listEnabledFlags())
        .compile();
      try {
        const service = moduleRef.get(MediaService);
        const result = await inTenant(() => service.findAll({}));
        expect(result.data[0].id).toBe('media-1');
        expect(result.data[0].category).toBe('products');
        expect(withTenant).toHaveBeenCalledTimes(1);
        expect(prisma.media.findMany).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
