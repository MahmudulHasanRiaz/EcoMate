/**
 * Console inbox internal controller — header contract, tenant
 * scoping, operator -> UserProfile mapping, and the honest
 * operator-start rules. Services/prisma are mocked; the guard is
 * exercised directly (its full matrix lives in
 * platform-service-token.guard.spec.ts).
 */
import {
  BadRequestException,
  ConflictException,
  ExecutionContext,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator';
import { PlatformServiceTokenGuard } from '../../entitlements/platform-service-token.guard';
import { SKIP_SUBSCRIPTION_KEY } from '../../tenancy/skip-subscription.decorator';
import { SKIP_TENANT_KEY } from '../../tenancy/skip-tenant.decorator';
import { getTenantContext } from '../../tenancy/tenant-context';
import { InboxInternalController } from '../inbox-internal.controller';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const OPERATOR_HEADERS = {
  'x-system-tenant-id': TENANT_ID,
  'x-operator-id': 'central-operator-1',
  'x-operator-name': 'Support Lead',
  'x-operator-role': 'admin',
};

function makeController() {
  const svc = {
    overview: jest.fn(async () => ({ total: 0 })),
    listChannels: jest.fn(async () => []),
    enableWebsite: jest.fn(async () => ({})),
    disableWebsite: jest.fn(async () => ({})),
    connectIntent: jest.fn(async () => ({})),
    disconnectConnection: jest.fn(async () => ({})),
    listConversations: jest.fn(async () => ({ items: [] })),
    startConversation: jest.fn(async () => ({ conversationId: 'conv-1' })),
    getConversation: jest.fn(async () => ({})),
    updateConversation: jest.fn(async () => ({})),
    listMessages: jest.fn(async () => ({ items: [] })),
    postMessage: jest.fn(async () => ({ id: 'msg-1' })),
    listTags: jest.fn(async () => []),
    listSavedReplies: jest.fn(async () => []),
    createSavedReply: jest.fn(async () => ({})),
    updateSavedReply: jest.fn(async () => ({})),
    deleteSavedReply: jest.fn(async () => ({ removed: true })),
  };
  const channels = {
    websiteStatus: jest.fn(async () => ({ enabled: true })),
    startVisitorConversation: jest.fn(async () => ({
      conversationId: 'conv-v',
      visitorToken: 'token',
    })),
    updateVisitorProfile: jest.fn(async () => ({ ok: true })),
    visitorMessages: jest.fn(async () => ({ items: [] })),
    visitorSend: jest.fn(async () => ({ id: 'msg-v' })),
  };
  const prisma = {
    userProfile: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      create: jest.fn(async ({ data }: any) => ({ id: 'profile-1', ...data })),
      update: jest.fn(async () => ({})),
    },
    inboxChannelConnection: {
      findFirst: jest.fn(async () => null),
    },
    inboxConversation: {
      findFirst: jest.fn(async () => null),
      create: jest.fn(async ({ data }: any) => ({ id: 'conv-1', ...data })),
      update: jest.fn(async ({ data }: any) => ({ id: 'conv-1', ...data })),
    },
  };
  const controller = new InboxInternalController(
    svc as never,
    channels as never,
    prisma as never,
  );
  return { controller, svc, channels, prisma };
}

describe('InboxInternalController metadata', () => {
  it('is public/skip-tenant/skip-subscription behind the service-token guard', () => {
    expect(Reflect.getMetadata(PATH_METADATA, InboxInternalController)).toBe(
      'internal/console-inbox',
    );
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, InboxInternalController)).toBe(
      true,
    );
    expect(Reflect.getMetadata(SKIP_TENANT_KEY, InboxInternalController)).toBe(
      true,
    );
    expect(
      Reflect.getMetadata(SKIP_SUBSCRIPTION_KEY, InboxInternalController),
    ).toBe(true);
    expect(Reflect.getMetadata(GUARDS_METADATA, InboxInternalController)).toEqual(
      [PlatformServiceTokenGuard],
    );
  });
});

describe('PlatformServiceTokenGuard (console inbox gate)', () => {
  const original = process.env.INTERNAL_SERVICE_SECRET;
  const contextWith = (
    headers: Record<string, unknown>,
    peer = '10.0.1.7',
  ): ExecutionContext =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({ headers, socket: { remoteAddress: peer } }),
      }),
    }) as unknown as ExecutionContext;

  afterEach(() => {
    if (original === undefined) delete process.env.INTERNAL_SERVICE_SECRET;
    else process.env.INTERNAL_SERVICE_SECRET = original;
  });

  it('accepts the service token from a direct private peer', () => {
    process.env.INTERNAL_SERVICE_SECRET = 'secret-1';
    expect(
      new PlatformServiceTokenGuard().canActivate(
        contextWith({ 'x-platform-service-token': 'secret-1' }),
      ),
    ).toBe(true);
  });

  it('rejects a forwarded (public-relayed) request even with the token', () => {
    process.env.INTERNAL_SERVICE_SECRET = 'secret-1';
    expect(() =>
      new PlatformServiceTokenGuard().canActivate(
        contextWith(
          {
            'x-platform-service-token': 'secret-1',
            'x-forwarded-for': '203.0.113.9',
          },
          '172.18.0.2',
        ),
      ),
    ).toThrow(UnauthorizedException);
  });
});

describe('InboxInternalController headers + tenant context', () => {
  it('rejects a missing/malformed system tenant id before any service call', async () => {
    const { controller, svc } = makeController();
    await expect(
      controller.overview({ 'x-operator-id': 'op-1' }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      controller.overview({
        'x-system-tenant-id': 'not-a-uuid',
        'x-operator-id': 'op-1',
      }),
    ).rejects.toThrow(BadRequestException);
    expect(svc.overview).not.toHaveBeenCalled();
  });

  it('rejects an operator route without x-operator-id', async () => {
    const { controller, svc } = makeController();
    await expect(
      controller.overview({ 'x-system-tenant-id': TENANT_ID }),
    ).rejects.toThrow(BadRequestException);
    expect(svc.overview).not.toHaveBeenCalled();
  });

  it('runs operator work inside the ecomate-support tenant context', async () => {
    const { controller, svc } = makeController();
    let seen: unknown;
    svc.overview.mockImplementation(async () => {
      seen = getTenantContext();
      return { total: 0 };
    });
    await controller.overview(OPERATOR_HEADERS);
    expect(seen).toMatchObject({ tenantId: TENANT_ID, slug: 'ecomate-support' });
    // Context does not leak past the request.
    expect(getTenantContext()).toBeUndefined();
  });

  it('visitor routes need no operator identity and create no profile', async () => {
    const { controller, channels, prisma } = makeController();
    prisma.inboxChannelConnection.findFirst.mockResolvedValue({
      status: 'CONNECTED',
    } as never);
    let seen: unknown;
    channels.websiteStatus.mockImplementation(async () => {
      seen = getTenantContext();
      return { enabled: true };
    });
    await expect(
      controller.publicStatus({ 'x-system-tenant-id': TENANT_ID }),
    ).resolves.toEqual({ enabled: true });
    expect(seen).toMatchObject({ tenantId: TENANT_ID, slug: 'ecomate-support' });
    expect(prisma.userProfile.create).not.toHaveBeenCalled();
  });
});

describe('website explicit-enable (console widget hidden until enabled)', () => {
  it('status is disabled and visitor start 403s with no website row', async () => {
    const { controller, channels } = makeController();
    await expect(
      controller.publicStatus({ 'x-system-tenant-id': TENANT_ID }),
    ).resolves.toEqual({ enabled: false });
    expect(channels.websiteStatus).not.toHaveBeenCalled();
    await expect(
      controller.publicStart(
        { 'x-system-tenant-id': TENANT_ID },
        { phone: '01712345678' },
      ),
    ).rejects.toThrow(ForbiddenException);
    expect(channels.startVisitorConversation).not.toHaveBeenCalled();
  });

  it('channels row reads DISCONNECTED until explicitly enabled', async () => {
    const { controller, svc } = makeController();
    svc.listChannels.mockResolvedValue([
      { channel: 'WEBSITE', status: 'CONNECTED', isConnected: true },
      { channel: 'WHATSAPP', status: 'NOT_CONFIGURED', isConnected: false },
    ] as never);
    await expect(controller.listChannels(OPERATOR_HEADERS)).resolves.toEqual([
      { channel: 'WEBSITE', status: 'DISCONNECTED', isConnected: false },
      { channel: 'WHATSAPP', status: 'NOT_CONFIGURED', isConnected: false },
    ]);
  });
});

describe('operator -> UserProfile mapping', () => {
  it('creates the profile on first use keyed by betterAuthUserId', async () => {
    const { controller, svc, prisma } = makeController();
    await controller.overview(OPERATOR_HEADERS);
    expect(prisma.userProfile.create).toHaveBeenCalledTimes(1);
    const data = (prisma.userProfile.create.mock.calls[0][0] as any).data;
    expect(data).toMatchObject({
      tenantId: TENANT_ID,
      firstName: 'Support',
      lastName: 'Lead',
      betterAuthUserId: 'central-operator-1',
      phoneNumber: '',
    });
    expect(data.username).toMatch(/^console-operator-[0-9a-f]{24}$/);
    expect(data.email).toBe(`${data.username}@ecomate-support.invalid`);
    // Sender/queue identity is the mapped profile id, never the
    // central operator id.
    expect(svc.overview).toHaveBeenCalledWith('profile-1');
  });

  it('stores a real operator email when the platform sends one', async () => {
    const { controller, prisma } = makeController();
    await controller.overview({
      ...OPERATOR_HEADERS,
      'x-operator-email': 'Lead@EcoMate.bd',
    });
    const data = (prisma.userProfile.create.mock.calls[0][0] as any).data;
    expect(data.email).toBe('lead@ecomate.bd');
  });

  it('reuses the existing profile and heals name drift', async () => {
    const { controller, svc, prisma } = makeController();
    prisma.userProfile.findFirst.mockResolvedValue({
      id: 'profile-9',
      firstName: 'Old',
      lastName: 'Name',
      status: 'active',
    } as never);
    await controller.overview(OPERATOR_HEADERS);
    expect(prisma.userProfile.create).not.toHaveBeenCalled();
    expect(prisma.userProfile.update).toHaveBeenCalledWith({
      where: { id: 'profile-9' },
      data: { firstName: 'Support', lastName: 'Lead', status: 'active' },
    });
    expect(svc.overview).toHaveBeenCalledWith('profile-9');
  });

  it('postMessage sends as the mapped profile and strips catalogProductIds', async () => {
    const { controller, svc } = makeController();
    await controller.postMessage(OPERATOR_HEADERS, 'conv-1', {
      direction: 'OUTBOUND',
      body: 'Hello',
      catalogProductIds: ['prod-1'],
    } as never);
    expect(svc.postMessage).toHaveBeenCalledWith(
      'conv-1',
      { direction: 'OUTBOUND', body: 'Hello' },
      'profile-1',
    );
  });

  it('PATCH translates a central assignee id to the mapped profile id', async () => {
    const { controller, svc, prisma } = makeController();
    prisma.userProfile.findFirst.mockImplementation((async ({ where }: any) =>
      where.betterAuthUserId === 'central-operator-1'
        ? { id: 'profile-1', firstName: 'Support', lastName: 'Lead', status: 'active' }
        : null) as never);
    await controller.updateConversation(OPERATOR_HEADERS, 'conv-1', {
      assignedToUserId: 'central-operator-1',
    } as never);
    expect(svc.updateConversation).toHaveBeenCalledWith('conv-1', {
      assignedToUserId: 'profile-1',
    });
  });

  it('staff-candidates returns mapped operator profiles only', async () => {
    const { controller, prisma } = makeController();
    prisma.userProfile.findFirst.mockResolvedValue({
      id: 'profile-1',
      firstName: 'Support',
      lastName: 'Lead',
      status: 'active',
    } as never);
    prisma.userProfile.findMany.mockResolvedValue([
      {
        id: 'profile-1',
        firstName: 'Support',
        lastName: 'Lead',
        email: 'lead@ecomate.bd',
        betterAuthUserId: 'central-operator-1',
      },
      {
        id: 'profile-2',
        firstName: 'Other',
        lastName: 'Operator',
        email: 'console-operator-x@ecomate-support.invalid',
        betterAuthUserId: 'central-operator-2',
      },
    ] as never);
    await expect(controller.staffCandidates(OPERATOR_HEADERS)).resolves.toEqual([
      {
        id: 'profile-1',
        name: 'Support Lead',
        role: 'admin',
        operatorId: 'central-operator-1',
        email: 'lead@ecomate.bd',
      },
      {
        id: 'profile-2',
        name: 'Other Operator',
        role: 'operator',
        operatorId: 'central-operator-2',
        email: null,
      },
    ]);
    const where = ((prisma.userProfile.findMany.mock.calls as any)[0][0] as any).where;
    expect(where).toMatchObject({
      tenantId: TENANT_ID,
      status: 'active',
      username: { startsWith: 'console-operator-' },
    });
  });
});

describe('operator conversation start (WhatsApp)', () => {
  it('delegates to InboxService.startConversation as the mapped profile', async () => {
    const { controller, svc } = makeController();
    await expect(
      controller.startConversation(OPERATOR_HEADERS, {
        phone: '01712345678',
        name: 'Customer',
        templateName: 'hello_world',
      }),
    ).resolves.toEqual({ conversationId: 'conv-1' });
    expect(svc.startConversation).toHaveBeenCalledWith(
      {
        phone: '01712345678',
        connectionId: undefined,
        templateName: 'hello_world',
        templateLanguage: undefined,
        customerName: 'Customer',
      },
      'profile-1',
    );
  });

  it('rejects non-WhatsApp operator starts before any service call', async () => {
    const { controller, svc } = makeController();
    await expect(
      controller.startConversation(OPERATOR_HEADERS, {
        phone: '01712345678',
        channel: 'WEBSITE',
      }),
    ).rejects.toThrow(BadRequestException);
    expect(svc.startConversation).not.toHaveBeenCalled();
  });

  it('propagates the service 409 when WhatsApp is not connected', async () => {
    const { controller, svc } = makeController();
    svc.startConversation.mockRejectedValue(
      new ConflictException('WhatsApp is not connected') as never,
    );
    await expect(
      controller.startConversation(OPERATOR_HEADERS, {
        phone: '01712345678',
      }),
    ).rejects.toThrow(ConflictException);
  });
});
