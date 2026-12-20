import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { TenantMediaService } from './tenant-media.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const MEDIA_ID = '22222222-2222-4222-8222-222222222222';
const ORIGINAL_ENV = { ...process.env };
const originalFetch = global.fetch;

function makeAsset(overrides: Record<string, any> = {}) {
  return {
    id: MEDIA_ID,
    filename: 'shoe.jpg',
    url: '/uploads/t/11111111-1111-4111-8111-111111111111/shoe.jpg',
    mimeType: 'image/jpeg',
    kind: 'image',
    size: 1200,
    alt: null,
    width: 800,
    height: 600,
    createdAt: '2026-12-01T10:00:00.000Z',
    attachments: [{ entityType: 'product', entityId: 'prod-1' }],
    attachedCount: 1,
    category: 'products',
    folder: '',
    scopePath: `tenants/${TENANT_ID}/products`,
    ...overrides,
  };
}

function makeService(tenant: any = { id: TENANT_ID, slug: 'acme' }) {
  const prisma: any = {
    tenant: { findUnique: jest.fn().mockResolvedValue(tenant) },
  };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  return {
    prisma,
    audit,
    service: withActor(new TenantMediaService(audit as any, attachSqlFake(prisma, audit) as any)),
  };
}

function okJson(payload: unknown, headers: Record<string, string> = {}) {
  return {
    ok: true,
    status: 200,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    json: async () => payload,
    text: async () => JSON.stringify(payload),
    arrayBuffer: async () => new TextEncoder().encode('bytes').buffer,
  };
}

beforeEach(() => {
  process.env = { ...ORIGINAL_ENV };
  process.env.TENANT_BACKEND_URL = 'http://tenant.test/api';
  process.env.INTERNAL_SERVICE_SECRET = 'service-secret';
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  global.fetch = originalFetch;
  jest.restoreAllMocks();
});

describe('TenantMediaService.list', () => {
  it('resolves the tenant in the platform DB, then calls the backend internal endpoint', async () => {
    const { service, prisma } = makeService();
    const payload = {
      data: [makeAsset()],
      meta: { total: 1, page: 1, perPage: 48, totalPages: 1 },
    };
    const fetchMock = jest.fn().mockResolvedValue(okJson(payload));
    global.fetch = fetchMock as any;

    const result = await service.list(TENANT_ID, {
      q: 'shoe',
      category: 'products',
      page: 1,
      perPage: 48,
    });

    expect(
      prisma.__sqlCalls.some(
        (c: any) =>
          c.sql.includes('"Tenant"') &&
          c.sql.includes('slug') &&
          c.params.includes(TENANT_ID),
      ),
    ).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      `http://tenant.test/api/internal/media?tenantId=${TENANT_ID}&slug=acme&q=shoe&category=products&page=1&perPage=48`,
      expect.objectContaining({
        headers: { 'x-platform-service-token': 'service-secret' },
      }),
    );
    expect(result.meta.total).toBe(1);
    expect(result.data[0]!.scopePath).toBe(`tenants/${TENANT_ID}/products`);
  });

  it('drops an unknown category instead of forwarding it', async () => {
    const { service } = makeService();
    const fetchMock = jest.fn().mockResolvedValue(
      okJson({ data: [], meta: { total: 0, page: 1, perPage: 48, totalPages: 1 } }),
    );
    global.fetch = fetchMock as any;
    await service.list(TENANT_ID, { category: 'nope' });
    const url = String(fetchMock.mock.calls[0]![0]);
    expect(url).not.toContain('category=');
  });

  it('404s for a tenant the platform does not own, without calling the backend', async () => {
    const { service } = makeService(null);
    const fetchMock = jest.fn();
    global.fetch = fetchMock as any;
    await expect(service.list(TENANT_ID, {})).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails closed when the service secret is not configured', async () => {
    const { service } = makeService();
    delete process.env.INTERNAL_SERVICE_SECRET;
    const fetchMock = jest.fn();
    global.fetch = fetchMock as any;
    await expect(service.list(TENANT_ID, {})).rejects.toBeInstanceOf(
      BadGatewayException,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps backend 404 / 409 / 500 to the matching platform error', async () => {
    const { service } = makeService();
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 404,
      text: async () => 'not found',
    }) as any;
    await expect(service.detail(TENANT_ID, MEDIA_ID)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 409,
      text: async () => 'attached to 2 item(s)',
    }) as any;
    await expect(
      service.delete(TENANT_ID, MEDIA_ID, false, 'op-1'),
    ).rejects.toBeInstanceOf(ConflictException);
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 500,
      text: async () => 'boom',
    }) as any;
    await expect(service.folders(TENANT_ID)).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });
});

describe('TenantMediaService mutations', () => {
  it('renames via PATCH and audit-logs the change with the tenant id', async () => {
    const { service, audit } = makeService();
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(okJson(makeAsset()))
      .mockResolvedValueOnce(okJson(makeAsset({ filename: 'shoe-2.jpg' })));
    global.fetch = fetchMock as any;

    const result = await service.rename(
      TENANT_ID,
      MEDIA_ID,
      'shoe-2.jpg',
      'operator-1',
    );

    expect(result.filename).toBe('shoe-2.jpg');
    expect(fetchMock.mock.calls[1]![0]).toContain(
      `/internal/media/${MEDIA_ID}/rename?`,
    );
    expect(fetchMock.mock.calls[1]![1]).toMatchObject({ method: 'PATCH' });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: 'operator-1',
        tenantId: TENANT_ID,
        action: 'tenant-media.rename',
        entity: 'TenantMedia',
        entityId: MEDIA_ID,
        after: { filename: 'shoe-2.jpg' },
      }),
    );
  });

  it('moves via PATCH and audit-logs the folder change', async () => {
    const { service, audit } = makeService();
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(okJson(makeAsset()))
      .mockResolvedValueOnce(okJson(makeAsset({ folder: 'branding' })));
    global.fetch = fetchMock as any;

    const result = await service.move(
      TENANT_ID,
      MEDIA_ID,
      'branding',
      'operator-1',
    );

    expect(result.folder).toBe('branding');
    expect(fetchMock.mock.calls[1]![0]).toContain(
      `/internal/media/${MEDIA_ID}/move?`,
    );
    expect(fetchMock.mock.calls[1]![1]).toMatchObject({ method: 'PATCH' });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: 'operator-1',
        tenantId: TENANT_ID,
        action: 'tenant-media.move',
        entity: 'TenantMedia',
        entityId: MEDIA_ID,
        after: { folder: 'branding' },
      }),
    );
  });

  it('rejects a rename with a path separator before any fetch', async () => {
    const { service, audit } = makeService();
    const fetchMock = jest.fn();
    global.fetch = fetchMock as any;
    await expect(
      service.rename(TENANT_ID, MEDIA_ID, '../evil.jpg', 'operator-1'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('deletes via DELETE and audit-logs with force=false by default', async () => {
    const { service, audit } = makeService();
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(okJson(makeAsset()))
      .mockResolvedValueOnce(okJson({ message: 'Media deleted' }));
    global.fetch = fetchMock as any;

    const result = await service.delete(TENANT_ID, MEDIA_ID, false, 'operator-1');
    expect(result.message).toBe('Media deleted');
    const url = String(fetchMock.mock.calls[1]![0]);
    expect(url).not.toContain('force=');
    expect(fetchMock.mock.calls[1]![1]).toMatchObject({ method: 'DELETE' });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'tenant-media.delete',
        tenantId: TENANT_ID,
        after: { force: false },
      }),
    );
  });

  it('returns content bytes with the backend MIME type', async () => {
    const { service } = makeService();
    global.fetch = jest.fn().mockResolvedValue(
      okJson(null, {
        'content-type': 'image/png',
        'content-disposition': 'inline; filename="shoe.png"',
      }),
    ) as any;
    const content = await service.content(TENANT_ID, MEDIA_ID);
    expect(content.mimeType).toBe('image/png');
    expect(content.filename).toBe('shoe.png');
    expect(content.bytes).toBeInstanceOf(Buffer);
  });
});
