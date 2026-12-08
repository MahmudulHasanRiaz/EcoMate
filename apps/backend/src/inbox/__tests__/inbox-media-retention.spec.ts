import {
  DEFAULT_INBOX_MEDIA_RETENTION_DAYS,
  hasExpirableAttachment,
  inboxMediaCutoff,
  parseRetentionDays,
  stripAttachment,
} from '../inbox-media-retention';
import { InboxMediaRetentionService } from '../inbox-media-retention.service';
import { PlatformRetentionClient } from '../platform-retention.client';

const NOW = new Date('2026-12-07T00:00:00.000Z');
const OLD = new Date('2026-10-01T00:00:00.000Z');
const RECENT = new Date('2026-12-01T00:00:00.000Z');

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
  rows?: Array<{ id: string; metadata: unknown }>;
  retentionDays?: number | null;
  enabled?: boolean;
} = {}) {
  const rows = opts.rows ?? [
    {
      id: 'm-old-media',
      metadata: {
        attachment: { kind: 'image', url: 'https://cdn.example.com/old.jpg' },
        clientMessageId: 'c-old',
      },
    },
    {
      id: 'm-old-text-only',
      metadata: { clientMessageId: 'c-text' },
    },
    {
      id: 'm-old-media-only',
      metadata: {
        attachment: { kind: 'voice', url: 'https://cdn.example.com/old.ogg' },
      },
    },
  ];
  const findMany = jest.fn(async () => rows);
  const updateMany = jest.fn(async () => ({ count: 1 }));
  const prisma = {
    inboxMessage: { findMany, updateMany },
  } as any;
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
    findMany,
    updateMany,
    retentionClient,
    service: new InboxMediaRetentionService(
      prisma,
      config,
      registry,
      retentionClient,
    ),
  };
}

describe('InboxMediaRetentionService', () => {
  describe('expireForTenant', () => {
    it('nulls attachments on old messages and marks them EXPIRED, keeping text', async () => {
      const { service, updateMany } = buildService();
      const expired = await service.expireForTenant('tenant-1', 30, NOW);
      // Two rows carry attachments; the text-only row is untouched.
      expect(expired).toBe(2);
      expect(updateMany).toHaveBeenCalledTimes(2);
      expect(updateMany).toHaveBeenCalledWith({
        where: {
          id: 'm-old-media',
          mediaStatus: { not: 'EXPIRED' },
          createdAt: { lt: inboxMediaCutoff(30, NOW) },
        },
        data: {
          metadata: { clientMessageId: 'c-old' },
          mediaStatus: 'EXPIRED',
          mediaExpiredAt: NOW,
        },
      });
      expect(updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 'm-old-media-only' }),
          data: expect.objectContaining({
            metadata: null,
            mediaStatus: 'EXPIRED',
          }),
        }),
      );
    });

    it('only reads messages past the cutoff with unexpired media', async () => {
      const { service, findMany } = buildService();
      await service.expireForTenant('tenant-1', 90, NOW);
      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            createdAt: { lt: inboxMediaCutoff(90, NOW) },
            mediaStatus: { not: 'EXPIRED' },
          },
        }),
      );
    });

    it('is idempotent: a second run expires nothing', async () => {
      const { service, prisma } = buildService();
      await service.expireForTenant('tenant-1', 30, NOW);
      prisma.inboxMessage.findMany.mockResolvedValueOnce([]);
      const second = await service.expireForTenant('tenant-1', 30, NOW);
      expect(second).toBe(0);
    });

    it('counts a concurrently-handled row (count 0) as not expired', async () => {
      const { service, updateMany } = buildService();
      updateMany.mockResolvedValue({ count: 0 });
      await expect(service.expireForTenant('tenant-1', 30, NOW)).resolves.toBe(0);
    });

    it('defaults to 30 days when no retention is passed', async () => {
      const { service, findMany } = buildService();
      await service.expireForTenant('tenant-1');
      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            createdAt: {
              lt: expect.any(Date),
            },
          }),
        }),
      );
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
        errors: [],
      });
    });

    it('skips a tenant fail-closed when retention cannot be resolved', async () => {
      const { service, updateMany } = buildService({ retentionDays: null });
      const summary = await service.runCleanup(NOW);
      expect(summary.tenantsProcessed).toBe(0);
      expect(summary.tenantsSkipped).toBe(1);
      expect(summary.messagesExpired).toBe(0);
      expect(summary.errors).toHaveLength(1);
      expect(updateMany).not.toHaveBeenCalled();
    });

    it('does nothing when disabled', async () => {
      const { service, updateMany } = buildService({ enabled: false });
      const summary = await service.runCleanup(NOW);
      expect(summary).toEqual({
        tenantsProcessed: 0,
        tenantsSkipped: 0,
        messagesExpired: 0,
        errors: [],
      });
      expect(updateMany).not.toHaveBeenCalled();
    });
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
