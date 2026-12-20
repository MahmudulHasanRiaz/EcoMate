import { attachSqlFake, withSqlWriteFallback } from './sql-fake';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { InboxChannelsService } from '../inbox-channels.service';
import {
  InboxClaimOutboxDrizzleRepository,
  inboxClaimOutbox,
} from '../inbox-claim-outbox-drizzle.repository';

/**
 * Packet28-D dual-path unit tests ('inbox.claim-outbox', flag
 * OFF default): selector, already-claimed attemptSend no-op,
 * markFailed routing. Golden embedded-PG concurrency proof:
 * packet28d-inbox-claim-outbox.golden.spec.ts (DEC-22).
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

function messageRow(metadata: unknown) {
  return {
    tenantId: TENANT_ID,
    id: 'msg-1',
    conversationId: 'conv-1',
    direction: 'OUTBOUND',
    body: 'hello',
    senderUserId: 'user-1',
    replyToMessageId: null,
    quotedBody: null,
    quotedDirection: null,
    quotedSenderLabel: null,
    externalMessageId: null,
    status: 'QUEUED',
    attempts: 0,
    lastError: null,
    metadata,
    mediaStatus: 'ACTIVE',
    mediaExpiredAt: null,
    editedAt: null,
    deletedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function makeService(opts: {
  flags: ClosureFlagsService;
  database?: unknown;
}) {
  const prisma: any = {
    inboxMessage: {
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    inboxChannelConnection: { findFirst: jest.fn() },
  };
  const svc = new InboxChannelsService( attachSqlFake(prisma) as never,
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
    (opts.database ? withSqlWriteFallback(opts.database, prisma) : undefined) as never,
    opts.flags);
  return { svc, prisma };
}


describe('packet28-D inbox.claim-outbox', () => {
  it('selector: flag OFF still selects SQL null, flag ON unwired throws', async () => {
    await inTenant(async () => {
      expect(() => inboxClaimOutbox(undefined, disabled())).toThrow(
        'inbox.claim-outbox',
      );
      expect(() => inboxClaimOutbox(undefined, enabled())).toThrow(
        'inbox.claim-outbox',
      );
      const repo = new InboxClaimOutboxDrizzleRepository({
        withTenant: jest.fn(),
      } as never);
      expect(inboxClaimOutbox(repo, enabled())?.tenantId).toBe(TENANT_ID);
    });
  });

  it('flag OFF: markFailed still serves SQL updateMany', async () => {
    const { svc, prisma } = makeService({ flags: disabled() });
    await inTenant(() => svc.markFailed('msg-1', 'boom'));
    expect(prisma.inboxMessage.update).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: 'msg-1' }),
      data: expect.objectContaining({ status: 'FAILED', lastError: 'boom' }),
    });
    expect(prisma.__sqlCalls.length).toBeGreaterThan(0);
  });

  it('flag ON: already-claimed attemptSend no-ops, no Prisma read/provider', async () => {
    const liveClaim = {
      send: {
        claimOwner: 'node:other-worker',
        claimUntil: new Date(Date.now() + 60_000).toISOString(),
      },
    };
    // Packet37-A: claim reads the DB clock before the lease check.
    const query = jest.fn(async (text: string) =>
      text.includes('dbNow') ? [{ dbNow: new Date() }] : [messageRow(liveClaim)],
    );
    const withTenant = jest.fn(async (_t: string, fn: never) =>
      (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
    );
    const { svc, prisma } = makeService({
      flags: enabled(),
      database: { withTenant },
    });
    const fetchSpy = jest.fn();
    global.fetch = fetchSpy as never;
    await expect(inTenant(() => svc.attemptSend('msg-1'))).resolves.toBe(true);
    expect(prisma.inboxMessage.findFirst).not.toHaveBeenCalled();
    expect(prisma.inboxChannelConnection.findFirst).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    // Claim SQL is tenant-scoped and selects no credential columns.
    expect(query.mock.calls[0][0]).toMatch(/tenant_id = \$1/);
    expect(query.mock.calls[0][0]).not.toMatch(/accessTokenEnc/);
  });

  it('flag ON: markFailed routes to ownerless failSend leg', async () => {
    const query = jest.fn(async () => [{ id: 'msg-1' }]);
    const withTenant = jest.fn(async (_t: string, fn: never) =>
      (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
    );
    const { svc, prisma } = makeService({
      flags: enabled(),
      database: { withTenant },
    });
    await inTenant(() => svc.markFailed('msg-1', 'exhausted'));
    expect(prisma.inboxMessage.updateMany).not.toHaveBeenCalled();
    expect(withTenant).toHaveBeenCalledWith(
      TENANT_ID,
      expect.any(Function),
      expect.objectContaining({ operationClass: 'write' }),
    );
    const [text, params] = query.mock.calls[0] as unknown as [
      string,
      unknown[],
    ];
    expect(text).toMatch(/status = 'FAILED'/);
    expect(text).toMatch(/tenant_id = \$1/);
    expect(params[0]).toBe(TENANT_ID);
    expect(params).toContain('exhausted');
  });
});
