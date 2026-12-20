import { attachSqlFake, installTenantContext } from './sql-fake';
import {
  DEFAULT_INBOX_MEDIA_RETENTION_DAYS,
  MEDIA_CANDIDATE_SQL,
  MEDIA_REFERENCED_SQL,
  hasExpirableAttachment,
  inboxMediaCutoff,
  isChatOriginMedia,
  mediaKeyBelongsToTenant,
  parseRetentionDays,
  stripAttachment,
} from '../inbox-media-retention';
import { InboxMediaRetentionService } from '../inbox-media-retention.service';
import { PlatformRetentionClient } from '../platform-retention.client';

const NOW = new Date('2026-12-07T00:00:00.000Z');
const OLD = new Date('2026-10-01T00:00:00.000Z');
const RECENT = new Date('2026-12-01T00:00:00.000Z');

installTenantContext();

describe('inbox media retention helpers', () => {
  it('detects an attachment in metadata', () => {
    expect(
      hasExpirableAttachment({
        attachment: { kind: 'image', url: 'https://cdn.example.com/p.jpg' },
      }),
    ).toBe(true);
    expect(hasExpirableAttachment({ catalog: { products: [] } })).toBe(false);
    expect(hasExpirableAttachment({ attachment: { kind: 'image' } })).toBe(false);
    expect(hasExpirableAttachment(null)).toBe(false);
    expect(hasExpirableAttachment(undefined)).toBe(false);
  });

  it('strips only the attachment and keeps everything else', () => {
    expect(
      stripAttachment({
        clientMessageId: 'c-1',
        attachment: { kind: 'voice', url: '/voice.ogg' },
        catalog: { products: [{ productId: 'p1' }] },
      }),
    ).toEqual({
      clientMessageId: 'c-1',
      catalog: { products: [{ productId: 'p1' }] },
    });
    // Nothing left after stripping -> null (column convention).
    expect(
      stripAttachment({ attachment: { kind: 'image', url: 'https://x/y.jpg' } }),
    ).toBeNull();
    expect(stripAttachment(null)).toBeNull();
  });

  it('cutoff is exactly N days before now', () => {
    expect(inboxMediaCutoff(30, NOW).toISOString()).toBe(
      '2026-11-07T00:00:00.000Z',
    );
  });

  it('accepts only extension retentions (30–3650)', () => {
    expect(parseRetentionDays(30)).toBe(30);
    expect(parseRetentionDays(3650)).toBe(3650);
    expect(parseRetentionDays(29)).toBeNull();
    expect(parseRetentionDays(3651)).toBeNull();
    expect(parseRetentionDays(45.5)).toBeNull();
  });
});

function buildService(opts: {
  /** Id batches each UPDATE ... RETURNING yields, in order. */
  batches?: string[][];
  retentionDays?: number | null;
  enabled?: boolean;
} = {}) {
  // Default: one batch expiring the two attachment rows (the text-only
  // row never matches the UPDATE predicate), then an empty batch.
  const batches = opts.batches ?? [['m-old-media', 'm-old-media-only'], []];
  let call = 0;
  const queryRawUnsafe = jest.fn(async () =>
    (batches[call++] ?? []).map((id) => ({ id })),
  );
  const prisma = { $queryRawUnsafe: queryRawUnsafe } as any;
  const config = {
    get: (key: string) =>
      key === 'INBOX_MEDIA_RETENTION_ENABLED'
        ? (opts.enabled === false ? 'false' : 'true')
        : undefined,
  } as any;
  const registry = {
    list: () => [{ id: 'tenant-1', slug: 'acme', status: 'ACTIVE' }],
  } as any;
  const retentionClient = {
    getRetentionDays: jest.fn(async () =>
      opts.retentionDays === null
        ? null
        : {
            tenantId: 'tenant-1',
            days: opts.retentionDays ?? 30,
            source: 'default' as const,
            tenantOverrideDays: null,
            planDays: null,
          },
    ),
  } as unknown as PlatformRetentionClient;
  return {
    prisma,
    queryRawUnsafe,
    retentionClient,
    service: new InboxMediaRetentionService( attachSqlFake(prisma) as never,
      config,
      registry,
      retentionClient),
  };
}

describe('InboxMediaRetentionService', () => {
  describe('expireForTenant', () => {
    it('expires a batch with a single UPDATE, not one write per row', async () => {
      const { service, queryRawUnsafe } = buildService();
      const expired = await service.expireForTenant('tenant-1', 30, NOW);
      // Two rows carry attachments; the text-only row never matches.
      expect(expired).toBe(2);
      // One UPDATE for the batch + one empty UPDATE that ends the loop.
      expect(queryRawUnsafe).toHaveBeenCalledTimes(2);
      const [sql, tenantId, cutoff, now, cursor, limit] =
        queryRawUnsafe.mock.calls[0] as unknown as [
          string,
          string,
          string,
          string,
          string,
          number,
        ];
      expect(tenantId).toBe('tenant-1');
      expect(cutoff).toBe(inboxMediaCutoff(30, NOW).toISOString());
      expect(now).toBe(NOW.toISOString());
      expect(cursor).toBe('');
      expect(limit).toBe(500);
      // Tenant predicate uses the real column name (ci-guards), the
      // expiry predicate is exact, and text/body are never touched.
      expect(sql).toContain('UPDATE "InboxMessage"');
      expect(sql).toContain('tenant_id = $1::uuid');
      expect(sql).not.toMatch(/\btenantId\b/);
      expect(sql).toContain('"mediaStatus" <> \'EXPIRED\'');
      expect(sql).toContain('"mediaStatus" = \'EXPIRED\'');
      expect(sql).toContain(
        "jsonb_typeof(metadata -> 'attachment') = 'object'",
      );
      expect(sql).toContain(
        "jsonb_typeof(metadata -> 'attachment' -> 'url') = 'string'",
      );
      expect(sql).not.toContain('body');
      // Second call resumes after the last expired id.
      expect(queryRawUnsafe.mock.calls[1][4]).toBe('m-old-media-only');
    });

    it('stores NULL (not {}) when stripping leaves empty metadata', async () => {
      const { service, queryRawUnsafe } = buildService();
      await service.expireForTenant('tenant-1', 30, NOW);
      const sql = queryRawUnsafe.mock.calls[0][0] as string;
      // Exact stripAttachment semantics: rest preserved, empty -> NULL.
      expect(sql).toContain(
        "WHEN (metadata - 'attachment') = '{}'::jsonb THEN NULL",
      );
      expect(sql).toContain("ELSE metadata - 'attachment'");
      // Raw SQL must also apply @updatedAt, which Prisma used to set.
      expect(sql).toContain('"updatedAt" =');
      expect(sql).toContain('"mediaExpiredAt" =');
    });

    it('only expires messages past the cutoff for the resolved retention', async () => {
      const { service, queryRawUnsafe } = buildService();
      await service.expireForTenant('tenant-1', 90, NOW);
      expect(queryRawUnsafe.mock.calls[0][2]).toBe(
        inboxMediaCutoff(90, NOW).toISOString(),
      );
      const sql = queryRawUnsafe.mock.calls[0][0] as string;
      expect(sql).toContain(
        '"createdAt" < ($2::timestamptz AT TIME ZONE \'UTC\')',
      );
    });

    it('walks cursor batches until an empty batch', async () => {
      const first = Array.from(
        { length: 500 },
        (_, i) => `m-${String(i).padStart(4, '0')}`,
      );
      const { service, queryRawUnsafe } = buildService({
        batches: [first, ['m-0500', 'm-0501', 'm-0502'], []],
      });
      await expect(service.expireForTenant('tenant-1', 30, NOW)).resolves.toBe(
        503,
      );
      expect(queryRawUnsafe).toHaveBeenCalledTimes(3);
      expect(queryRawUnsafe.mock.calls[1][4]).toBe('m-0499');
      expect(queryRawUnsafe.mock.calls[2][4]).toBe('m-0502');
    });

    it('is idempotent: a second run expires nothing', async () => {
      const { service } = buildService({ batches: [[], []] });
      await expect(service.expireForTenant('tenant-1', 30, NOW)).resolves.toBe(0);
      await expect(service.expireForTenant('tenant-1', 30, NOW)).resolves.toBe(0);
    });

    it('counts only rows the UPDATE actually expired (concurrent run)', async () => {
      const { service } = buildService({ batches: [['m-one'], []] });
      await expect(service.expireForTenant('tenant-1', 30, NOW)).resolves.toBe(1);
    });

    it('defaults to 30 days when no retention is passed', async () => {
      const { service, queryRawUnsafe } = buildService();
      await service.expireForTenant('tenant-1');
      const [, , cutoff, now] = queryRawUnsafe.mock.calls[0] as unknown as [
        string,
        string,
        string,
        string,
      ];
      expect(Date.parse(now) - Date.parse(cutoff)).toBe(30 * 86_400_000);
      expect(DEFAULT_INBOX_MEDIA_RETENTION_DAYS).toBe(30);
      expect(OLD < RECENT).toBe(true);
    });
  });

  describe('runCleanup', () => {
    it('expires each ACTIVE tenant with its resolved retention', async () => {
      const { service, retentionClient } = buildService({ retentionDays: 90 });
      const summary = await service.runCleanup(NOW);
      expect(retentionClient.getRetentionDays).toHaveBeenCalledWith('tenant-1');
      expect(summary).toEqual({
        tenantsProcessed: 1,
        tenantsSkipped: 0,
        messagesExpired: 2,
        mediaDeleted: 0,
        mediaRetained: 0,
        mediaDeleteFailed: 0,
        errors: [],
      });
    });

    it('skips a tenant fail-closed when retention cannot be resolved', async () => {
      const { service, queryRawUnsafe } = buildService({ retentionDays: null });
      const summary = await service.runCleanup(NOW);
      expect(summary.tenantsProcessed).toBe(0);
      expect(summary.tenantsSkipped).toBe(1);
      expect(summary.messagesExpired).toBe(0);
      expect(summary.errors).toHaveLength(1);
      expect(queryRawUnsafe).not.toHaveBeenCalled();
    });

    it('does nothing when disabled', async () => {
      const { service, queryRawUnsafe } = buildService({ enabled: false });
      const summary = await service.runCleanup(NOW);
      expect(summary).toEqual({
        tenantsProcessed: 0,
        tenantsSkipped: 0,
        messagesExpired: 0,
        mediaDeleted: 0,
        mediaRetained: 0,
        mediaDeleteFailed: 0,
        errors: [],
      });
      expect(queryRawUnsafe).not.toHaveBeenCalled();
    });
  });
});

describe('chat-origin media deletion (reference-count-safe)', () => {
  const TENANT = '11111111-1111-4111-8111-111111111111';
  const OTHER_TENANT = '22222222-2222-4222-8222-222222222222';

  function candidate(overrides: Record<string, unknown> = {}) {
    const id =
      (overrides.id as string) ??
      'aaaaaaaa-aaaa-4aaa-8aaa-000000000001';
    const filename = `tenants/${TENANT}/inbox/images/${id}.jpg`;
    return {
      id,
      filename,
      url: `/api/files?key=${filename.replace(/\//g, '%2F')}`,
      folder: 'inbox',
      uploadedBy: 'visitor:conv-1',
      derivativeManifest: {
        thumbnail: `/api/files?key=tenants%2F${TENANT}%2Fderivatives%2F${id}%2Fthumbnail.webp`,
      },
      blurUrl: 'data:image/webp;base64,AAAA',
      createdAt: '2026-10-01 00:00:00',
      ...overrides,
    };
  }

  function buildMediaService(opts: {
    candidates?: unknown[][];
    referencedIds?: string[];
    referencedError?: Error;
    storageError?: Error;
    withStorage?: boolean;
  } = {}) {
    const pages = opts.candidates ?? [[candidate()], []];
    let page = 0;
    const queryRawUnsafe = jest.fn(async (sql: string) => {
      if (sql.includes('UPDATE "InboxMessage"')) return [];
      if (sql.includes('inbox_refs')) {
        if (opts.referencedError) throw opts.referencedError;
        return (opts.referencedIds ?? []).map((id) => ({ id }));
      }
      if (sql.includes('FROM "Media"')) return pages[page++] ?? [];
      throw new Error(`unexpected SQL: ${sql.slice(0, 60)}`);
    });
    const deleteMany = jest.fn(async () => ({ count: 1 }));
    const prisma = {
      $queryRawUnsafe: queryRawUnsafe,
      media: { deleteMany },
      systemSetting: { findFirst: jest.fn(async () => null) },
    } as any;
    const config = { get: () => 'true' } as any;
    const storageDelete = jest.fn(async (_key: string) => {
      if (opts.storageError) throw opts.storageError;
    });
    const storage =
      opts.withStorage === false
        ? undefined
        : ({ delete: storageDelete } as any);
    return {
      queryRawUnsafe,
      deleteMany,
      storageDelete,
      service: new InboxMediaRetentionService( attachSqlFake(prisma) as never,
        config,
        undefined,
        undefined,
        storage),
    };
  }

  it('provenance + tenant-key guards identify only chat-origin rows', () => {
    expect(isChatOriginMedia({ folder: 'inbox', uploadedBy: 'staff' })).toBe(true);
    expect(
      isChatOriginMedia({ folder: '', uploadedBy: 'visitor:conv-1' }),
    ).toBe(true);
    expect(
      isChatOriginMedia({ folder: 'products', uploadedBy: 'staff:u1' }),
    ).toBe(false);
    expect(
      isChatOriginMedia({ folder: 'inbox', uploadedBy: 'user-uuid' }),
    ).toBe(false);
    expect(isChatOriginMedia({ folder: 'inbox', uploadedBy: null })).toBe(false);
    expect(
      mediaKeyBelongsToTenant(`tenants/${TENANT}/inbox/images/x.jpg`, TENANT),
    ).toBe(true);
    expect(mediaKeyBelongsToTenant(`t/${TENANT}/x.jpg`, TENANT)).toBe(true);
    expect(
      mediaKeyBelongsToTenant(
        `tenants/${OTHER_TENANT}/inbox/images/x.jpg`,
        TENANT,
      ),
    ).toBe(false);
    expect(mediaKeyBelongsToTenant('flat-legacy.jpg', TENANT)).toBe(false);
  });

  it('reference SQL covers every audited holder', () => {
    for (const holder of [
      '"MediaAttachment"',
      '"InboxMessage"',
      '"Product"',
      '"ProductVariant"',
      '"Combo"',
      '"Category"',
      '"Brand"',
      '"AttributeValue"',
      '"SizeChart"',
      '"CmsPage"',
      '"StoreLocation"',
      '"Employee"',
      '"Warehouse"',
      '"PaymentGateway"',
      '"Store"',
      '"SalesChannelEntity"',
      '"Expense"',
      '"SystemSetting"',
    ]) {
      expect(MEDIA_REFERENCED_SQL).toContain(holder);
    }
    // Catalog snapshots + clone rows sharing the object are holders.
    expect(MEDIA_REFERENCED_SQL).toContain("'catalog'");
    expect(MEDIA_REFERENCED_SQL).toContain('m.filename = c.filename');
    expect(MEDIA_CANDIDATE_SQL).toContain('tenant_id = $1::uuid');
    expect(MEDIA_REFERENCED_SQL).not.toMatch(/\btenantId\b/);
  });

  it('deletes derivatives, object, then row for unshared expired media', async () => {
    const row = candidate();
    const { service, storageDelete, deleteMany } = buildMediaService({
      candidates: [[row], []],
    });
    const result = await service.expireForTenantDetailed(TENANT, 30, NOW);
    expect(result.mediaDeleted).toBe(1);
    expect(result.mediaRetained).toBe(0);
    expect(result.mediaDeleteFailed).toBe(0);
    // Derivatives first, original next, row last (retryable ordering).
    expect(storageDelete.mock.calls.map((c) => c[0])).toEqual([
      `tenants/${TENANT}/derivatives/${row.id}/thumbnail.webp`,
      row.filename,
    ]);
    expect(deleteMany).toHaveBeenCalledWith({
      where: { id: row.id, tenantId: TENANT },
    });
    expect(storageDelete.mock.invocationCallOrder[1]).toBeLessThan(
      deleteMany.mock.invocationCallOrder[0],
    );
  });

  it('shared media survives: a remaining reference retains row + object', async () => {
    const row = candidate();
    const { service, storageDelete, deleteMany } = buildMediaService({
      candidates: [[row], []],
      referencedIds: [row.id as string],
    });
    const result = await service.expireForTenantDetailed(TENANT, 30, NOW);
    expect(result.mediaDeleted).toBe(0);
    expect(result.mediaRetained).toBe(1);
    expect(storageDelete).not.toHaveBeenCalled();
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it('catalogue/library-referenced media survives alongside a deletable row', async () => {
    const kept = candidate({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000002',
    });
    const gone = candidate({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000003',
    });
    const { service, deleteMany } = buildMediaService({
      candidates: [[kept, gone], []],
      referencedIds: [kept.id as string],
    });
    const result = await service.expireForTenantDetailed(TENANT, 30, NOW);
    expect(result.mediaDeleted).toBe(1);
    expect(result.mediaRetained).toBe(1);
    expect(deleteMany).toHaveBeenCalledTimes(1);
    expect(deleteMany).toHaveBeenCalledWith({
      where: { id: gone.id, tenantId: TENANT },
    });
  });

  it('cross-tenant key and library provenance survive (JS guard)', async () => {
    const crossTenant = candidate({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000004',
      filename: `tenants/${OTHER_TENANT}/inbox/images/x.jpg`,
    });
    const library = candidate({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000005',
      folder: 'products',
      uploadedBy: 'user-uuid',
    });
    const { service, storageDelete, deleteMany } = buildMediaService({
      candidates: [[crossTenant, library], []],
    });
    const result = await service.expireForTenantDetailed(TENANT, 30, NOW);
    expect(result.mediaDeleted).toBe(0);
    expect(result.mediaRetained).toBe(2);
    expect(storageDelete).not.toHaveBeenCalled();
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it('storage failure is fail-closed: row kept for next-sweep retry', async () => {
    const row = candidate();
    const { service, deleteMany } = buildMediaService({
      candidates: [[row], []],
      storageError: new Error('R2 unavailable'),
    });
    const result = await service.expireForTenantDetailed(TENANT, 30, NOW);
    expect(result.mediaDeleted).toBe(0);
    expect(result.mediaDeleteFailed).toBe(1);
    // Row delete never attempted: the row stays discoverable.
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it('reference-check failure retains every candidate (fail-closed)', async () => {
    const row = candidate();
    const { service, storageDelete, deleteMany } = buildMediaService({
      candidates: [[row], []],
      referencedError: new Error('db down'),
    });
    const result = await service.expireForTenantDetailed(TENANT, 30, NOW);
    expect(result.mediaDeleted).toBe(0);
    expect(result.mediaRetained).toBe(1);
    expect(result.mediaDeleteFailed).toBe(1);
    expect(storageDelete).not.toHaveBeenCalled();
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it('without a storage service, messages expire but media is retained', async () => {
    const { service, queryRawUnsafe } = buildMediaService({
      withStorage: false,
    });
    const result = await service.expireForTenantDetailed(TENANT, 30, NOW);
    expect(result.mediaDeleted).toBe(0);
    // Only the message-expiry UPDATE ran; no candidate query.
    expect(
      queryRawUnsafe.mock.calls.every(([sql]) =>
        String(sql).includes('UPDATE "InboxMessage"'),
      ),
    ).toBe(true);
  });

  it('already-expired leaked rows are rediscovered without new expiries', async () => {
    // No messages expire this sweep (UPDATE returns []), yet the
    // orphaned chat-origin row from a past sweep is still cleaned.
    const row = candidate({ uploadedBy: 'staff:u1', folder: '' });
    const { service, deleteMany } = buildMediaService({
      candidates: [[row], []],
    });
    const result = await service.expireForTenantDetailed(TENANT, 30, NOW);
    expect(result.messagesExpired).toBe(0);
    expect(result.mediaDeleted).toBe(1);
    expect(deleteMany).toHaveBeenCalledTimes(1);
  });
});

describe('PlatformRetentionClient', () => {
  const OLD_ENV = { ...process.env };
  const OLD_FETCH = globalThis.fetch;

  afterEach(() => {
    process.env = { ...OLD_ENV };
    globalThis.fetch = OLD_FETCH;
    jest.restoreAllMocks();
  });

  function stubFetch(impl: unknown): jest.Mock {
    const mock = jest.fn(impl as (...args: unknown[]) => unknown);
    globalThis.fetch = mock as unknown as typeof fetch;
    return mock;
  }

  it('returns null (fail-closed) when the platform env is unconfigured', async () => {
    delete process.env.PLATFORM_API_URL;
    delete process.env.INTERNAL_SERVICE_SECRET;
    stubFetch(async () => {
      throw new Error('must not fetch');
    });
    const client = new PlatformRetentionClient();
    await expect(client.getRetentionDays('tenant-1')).resolves.toBeNull();
  });

  it('parses the internal endpoint response and caches it', async () => {
    process.env.PLATFORM_API_URL = 'https://api.example.test';
    process.env.INTERNAL_SERVICE_SECRET = 'secret';
    const fetchImpl = stubFetch(async () => ({
      ok: true,
      json: async () => ({
        tenantId: 'tenant-1',
        days: 90,
        source: 'plan',
        tenantOverrideDays: null,
        planDays: 90,
      }),
    }));
    const client = new PlatformRetentionClient();
    await expect(client.getRetentionDays('tenant-1')).resolves.toEqual({
      tenantId: 'tenant-1',
      days: 90,
      source: 'plan',
      tenantOverrideDays: null,
      planDays: 90,
    });
    await client.getRetentionDays('tenant-1');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://api.example.test/internal/tenants/tenant-1/media-retention',
      expect.objectContaining({
        headers: { 'x-platform-service-token': 'secret' },
      }),
    );
  });

  it('returns null on a non-200 or invalid payload', async () => {
    process.env.PLATFORM_API_URL = 'https://api.example.test';
    process.env.INTERNAL_SERVICE_SECRET = 'secret';
    const failing = new PlatformRetentionClient();
    stubFetch(async () => ({ ok: false, status: 500, json: async () => ({}) }));
    await expect(failing.getRetentionDays('tenant-1')).resolves.toBeNull();
    const invalid = new PlatformRetentionClient();
    stubFetch(async () => ({
      ok: true,
      json: async () => ({ tenantId: 'tenant-1', days: 7, source: 'plan' }),
    }));
    await expect(invalid.getRetentionDays('tenant-1')).resolves.toBeNull();
  });
});
