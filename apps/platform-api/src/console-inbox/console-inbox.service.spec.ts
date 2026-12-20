import 'reflect-metadata';
import { PLATFORM_ROLES_KEY } from '../auth/roles.decorator';
import { ConsoleInboxController } from './console-inbox.controller';
import { ConsoleInboxService, toQueryString } from './console-inbox.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

/**
 * Console inbox proxy contract: role table per handler, forwarded
 * URL/headers/body, system-tenant ensure, and the public path's
 * rate-limit + no-operator-identity rules. Fetch and Prisma are
 * mocked; no network, no DB.
 */

const OPERATOR = {
  id: 'op-1',
  email: 'support@ecomate.bd',
  name: 'Support One',
  role: 'SUPPORT',
};

function makeService(tenantRow: any = null) {
  const prisma = {
    tenant: {
      findUnique: jest.fn(async () => tenantRow),
      create: jest.fn(async ({ data }: any) => ({
        id: 'sys-1',
        slug: data.slug,
      })),
      update: jest.fn(async () => ({})),
    },
  };
  const rateLimit = { assert: jest.fn(async () => undefined) };
  const refresh = { pushRefresh: jest.fn(async () => ({ ok: true })) };
  const service = withActor(new ConsoleInboxService(rateLimit as any, refresh as any, attachSqlFake(prisma) as any));
  return { service, prisma, rateLimit, refresh };
}

function mockFetch(status = 200, body: unknown = { ok: true }) {
  const fetchMock = jest.fn(async () => ({
    status,
    text: async () => (body === null ? '' : JSON.stringify(body)),
  }));
  (globalThis as any).fetch = fetchMock;
  return fetchMock;
}

describe('ConsoleInboxController role table', () => {
  const rolesOf = (method: string) =>
    Reflect.getMetadata(
      PLATFORM_ROLES_KEY,
      (ConsoleInboxController.prototype as any)[method],
    );

  it('reads follow READ_ROLES (SUPERADMIN/BILLING/SUPPORT)', () => {
    for (const method of [
      'overview',
      'channels',
      'conversations',
      'conversation',
      'messages',
      'tags',
      'savedReplies',
      'staffCandidates',
    ]) {
      expect(rolesOf(method)).toEqual(['SUPERADMIN', 'BILLING', 'SUPPORT']);
    }
  });

  it('conversation/tag/reply writes are SUPERADMIN + SUPPORT only', () => {
    for (const method of [
      'startConversation',
      'updateConversation',
      'sendMessage',
      'createTag',
      'updateTag',
      'deleteTag',
      'createSavedReply',
      'updateSavedReply',
      'deleteSavedReply',
    ]) {
      expect(rolesOf(method)).toEqual(['SUPERADMIN', 'SUPPORT']);
    }
  });

  it('channel connect/disconnect/website toggle are SUPERADMIN only', () => {
    for (const method of [
      'enableWebsite',
      'disableWebsite',
      'connectIntent',
      'disconnect',
    ]) {
      expect(rolesOf(method)).toEqual(['SUPERADMIN']);
    }
  });
});

describe('ConsoleInboxService forwarding', () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    process.env.INTERNAL_SERVICE_SECRET = 'test-secret';
    delete process.env.TENANT_BACKEND_URL;
    delete process.env.PLATFORM_ADMIN_EMAIL;
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    jest.restoreAllMocks();
  });

  it('creates the system tenant on first use and forwards operator headers', async () => {
    const { service, prisma, refresh } = makeService(null);
    const fetchMock = mockFetch(201, { id: 'msg-1' });

    const result = await service.forwardOperator({
      method: 'POST',
      path: 'conversations/c-1/messages',
      body: { body: 'hello', direction: 'OUTBOUND' },
      operator: OPERATOR,
    });

    expect(prisma.tenant.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          slug: 'ecomate-support',
          name: 'EcoMate Support',
          status: 'ACTIVE',
          isSystem: true,
          ownerEmail: 'support@ecomate.bd',
        }),
      }),
    );
    expect(refresh.pushRefresh).toHaveBeenCalledWith('ecomate-support');
    expect(result).toEqual({ status: 201, body: { id: 'msg-1' } });

    const [url, init] = fetchMock.mock.calls[0] as any[];
    expect(url).toBe(
      'http://tenant-api:4000/api/internal/console-inbox/conversations/c-1/messages',
    );
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      'content-type': 'application/json',
      'x-platform-service-token': 'test-secret',
      'x-system-tenant-id': expect.any(String),
      'x-operator-id': 'op-1',
      'x-operator-name': 'Support One',
      'x-operator-role': 'SUPPORT',
      'x-operator-email': 'support@ecomate.bd',
    });
    expect(JSON.parse(init.body)).toEqual({
      body: 'hello',
      direction: 'OUTBOUND',
    });
  });

  it('reuses an existing system tenant and serialises the query', async () => {
    const { service, prisma } = makeService({
      id: 'sys-9',
      slug: 'ecomate-support',
      isSystem: true,
      status: 'ACTIVE',
    });
    const fetchMock = mockFetch(200, { items: [] });

    await service.forwardOperator({
      method: 'GET',
      path: 'conversations',
      query: { status: 'OPEN', channel: ['WEBSITE', 'WHATSAPP'], page: 2 },
      operator: OPERATOR,
    });
    // Second call hits the per-process cache: no second lookup.
    await service.forwardOperator({
      method: 'GET',
      path: 'overview',
      operator: OPERATOR,
    });

    expect(prisma.__sqlCalls.filter((c: any) => c.sql.includes('FROM "Tenant"')).length).toBeGreaterThanOrEqual(1);
    expect(prisma.tenant.create).not.toHaveBeenCalled();
    const [url, init] = fetchMock.mock.calls[0] as any[];
    expect(url).toBe(
      'http://tenant-api:4000/api/internal/console-inbox/conversations?status=OPEN&channel=WEBSITE&channel=WHATSAPP&page=2',
    );
    expect(init.body).toBeUndefined();
    expect(init.headers['x-system-tenant-id']).toBe('sys-9');
  });

  it('refuses to hijack a non-system tenant owning the slug', async () => {
    const { service } = makeService({
      id: 'cust-1',
      slug: 'ecomate-support',
      isSystem: false,
      status: 'ACTIVE',
    });
    mockFetch();
    await expect(
      service.forwardOperator({
        method: 'GET',
        path: 'overview',
        operator: OPERATOR,
      }),
    ).rejects.toThrow(/non-system tenant/);
  });

  it('public forward rate-limits per IP and sends no operator headers', async () => {
    const { service, rateLimit } = makeService({
      id: 'sys-1',
      slug: 'ecomate-support',
      isSystem: true,
      status: 'ACTIVE',
    });
    const fetchMock = mockFetch(200, { enabled: true });

    const result = await service.forwardPublic({
      action: 'status',
      ip: '203.0.113.7',
      method: 'GET',
      path: 'public/status',
    });

    expect(rateLimit.assert).toHaveBeenCalledWith(
      'live-chat:status:ip:203.0.113.7',
      120,
      60_000,
      expect.any(String),
    );
    expect(result).toEqual({ status: 200, body: { enabled: true } });
    const [url, init] = fetchMock.mock.calls[0] as any[];
    expect(url).toBe(
      'http://tenant-api:4000/api/internal/console-inbox/public/status',
    );
    expect(init.headers['x-operator-id']).toBeUndefined();
    expect(init.headers['x-system-tenant-id']).toBe('sys-1');
    expect(init.headers['x-platform-service-token']).toBe('test-secret');
  });

  it('passes upstream error status/body through verbatim', async () => {
    const { service } = makeService({
      id: 'sys-1',
      slug: 'ecomate-support',
      isSystem: true,
      status: 'ACTIVE',
    });
    mockFetch(409, { message: 'channel already connected' });
    await expect(
      service.forwardOperator({
        method: 'POST',
        path: 'channels/website/enable',
        body: {},
        operator: { ...OPERATOR, role: 'SUPERADMIN' },
      }),
    ).resolves.toEqual({
      status: 409,
      body: { message: 'channel already connected' },
    });
  });

  it('fails closed when INTERNAL_SERVICE_SECRET is missing', async () => {
    delete process.env.INTERNAL_SERVICE_SECRET;
    const { service } = makeService(null);
    await expect(
      service.forwardOperator({
        method: 'GET',
        path: 'overview',
        operator: OPERATOR,
      }),
    ).rejects.toThrow(/INTERNAL_SERVICE_SECRET is not configured/);
  });
});

describe('toQueryString', () => {
  it('handles scalars, arrays, nested objects and empties', () => {
    expect(toQueryString(undefined)).toBe('');
    expect(toQueryString({})).toBe('');
    expect(
      toQueryString({ a: 1, b: ['x', 'y'], c: { d: 'z' }, e: null }),
    ).toBe('?a=1&b=x&b=y&c%5Bd%5D=z');
  });
});
