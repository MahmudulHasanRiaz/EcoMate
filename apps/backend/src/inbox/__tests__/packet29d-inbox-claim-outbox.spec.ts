import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { InboxChannelsService } from '../inbox-channels.service';

/**
 * Packet29-D dual-path unit tests ('inbox.claim-outbox' safe
 * expansion, flag OFF default): messaging-window legs route
 * Prisma flag-OFF / tenant-scoped SQL flag-ON, TikTok cap
 * parity. Golden embedded-PG proof:
 * packet29d-inbox-claim-outbox.golden.spec.ts (DEC-22).
 */
const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const REGISTRY = {
  'inbox.claim-outbox': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};
const makeFlags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'inbox.claim-outbox',
  });
const disabled = () => makeFlags({});
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

function makeService(opts: {
  flags: ClosureFlagsService;
  database?: unknown;
  prismaOver?: Record<string, unknown>;
}) {
  const prisma: any = {
    inboxMessage: {
      findFirst: jest.fn().mockResolvedValue({ createdAt: new Date() }),
      count: jest.fn().mockResolvedValue(0),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      ...(opts.prismaOver ?? {}),
    },
    inboxChannelConnection: { findFirst: jest.fn() },
  };
  const svc = new InboxChannelsService(
    prisma,
    { getApps: jest.fn() } as never,
    { encrypt: (v: string) => v, decrypt: (v: string) => v } as never,
    { publish: jest.fn(), publishMessage: jest.fn() } as never,
    { canUse: () => true } as never,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    opts.database as never,
    opts.flags,
  );
  return { svc: svc as any, prisma };
}

describe('packet29-D inbox.claim-outbox safe expansion', () => {
  it('flag OFF: messagingWindow is Prisma findFirst+count, db untouched', async () => {
    const withTenant = jest.fn();
    const { svc, prisma } = makeService({
      flags: disabled(),
      database: { withTenant },
      prismaOver: { count: jest.fn().mockResolvedValue(10) },
    });
    const res = await inTenant(() =>
      svc.messagingWindow(TENANT_ID, 'conv-1', 'TIKTOK', {}, {}),
    );
    expect(res.error).toMatch(/at most 10 replies/);
    expect(prisma.inboxMessage.findFirst).toHaveBeenCalledWith({
      where: { tenantId: TENANT_ID, conversationId: 'conv-1', direction: 'INBOUND' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { createdAt: true },
    });
    expect(prisma.inboxMessage.count).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flag ON: window legs are tenant-scoped SQL, Prisma untouched', async () => {
    const now = new Date();
    const query = jest
      .fn()
      .mockResolvedValueOnce([{ createdAt: now }])
      .mockResolvedValueOnce([{ n: 10 }]);
    const withTenant = jest.fn(async (_t: string, fn: never) =>
      (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
    );
    const { svc, prisma } = makeService({
      flags: enabled(),
      database: { withTenant },
    });
    const res = await inTenant(() =>
      svc.messagingWindow(TENANT_ID, 'conv-1', 'TIKTOK', {}, {}),
    );
    expect(res.error).toMatch(/at most 10 replies/);
    expect(prisma.inboxMessage.findFirst).not.toHaveBeenCalled();
    expect(prisma.inboxMessage.count).not.toHaveBeenCalled();
    const [inboundSql, inboundParams] = query.mock.calls[0] as unknown as [
      string,
      unknown[],
    ];
    expect(inboundSql).toMatch(/tenant_id = \$1/);
    expect(inboundSql).toMatch(/direction = 'INBOUND'/);
    expect(inboundSql).toMatch(/ORDER BY m\."createdAt" DESC, m\.id DESC/);
    expect(inboundSql).not.toMatch(/accessTokenEnc/);
    expect(inboundParams).toEqual([TENANT_ID, 'conv-1']);
    const [countSql, countParams] = query.mock.calls[1] as unknown as [
      string,
      unknown[],
    ];
    expect(countSql).toMatch(/tenant_id = \$1/);
    expect(countSql).toMatch(/status IN \('SENT', 'DELIVERED', 'READ'\)/);
    expect(countParams).toEqual([TENANT_ID, 'conv-1', now.toISOString()]);
    // Read legs run read-only.
    expect(withTenant).toHaveBeenCalledWith(
      TENANT_ID,
      expect.any(Function),
      expect.objectContaining({ accessMode: 'read-only' }),
    );
  });

  it('flag ON: no inbound inside window fails clear, count leg skipped', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const withTenant = jest.fn(async (_t: string, fn: never) =>
      (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
    );
    const { svc } = makeService({
      flags: enabled(),
      database: { withTenant },
    });
    const res = await inTenant(() =>
      svc.messagingWindow(TENANT_ID, 'conv-1', 'WHATSAPP', {}, {}),
    );
    expect(res.error).toMatch(/Outside the 24-hour messaging window/);
    expect(query).toHaveBeenCalledTimes(1);
  });
});
