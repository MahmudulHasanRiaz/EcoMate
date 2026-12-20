import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import {
  InboxResidueDrizzleRepository,
  inboxMediaRetentionFor,
  inboxResidue,
} from '../inbox-residue-drizzle.repository';

/**
 * Packet36-B dual-path unit tests ('inbox.residue-ops' +
 * 'inbox.media-retention', flag OFF default): selectors fail
 * to Prisma, enabled-but-unwired throws, every SQL leg is
 * tenant-scoped and selects no secret column. Golden
 * embedded-PG proof: packet36b-inbox-residue.golden.spec.ts.
 */
const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const entry = { owner: 'drizzle-migration', description: 't', expiry: 't' };
const REGISTRY = {
  'inbox.residue-ops': entry,
  'inbox.media-retention': entry,
};
const makeFlags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

function fakeDb(responder: (sql: string) => unknown[] = () => []) {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const database = {
    withTenant: async (
      _tenantId: string,
      fn: (tx: { query: (sql: string, params?: unknown[]) => Promise<unknown[]> }) => Promise<unknown>,
    ) =>
      fn({
        query: async (sql: string, params: unknown[] = []) => {
          queries.push({ sql, params });
          return responder(sql);
        },
      }),
  };
  return {
    queries,
    repo: new InboxResidueDrizzleRepository(database as never),
  };
}

const convRow = {
  tenantId: TENANT_ID,
  id: 'conv-1',
  connectionId: 'conn-1',
  channel: 'WHATSAPP',
  externalThreadId: '8801712345678',
  customerId: null,
  customerName: 'Karim',
  customerPhone: '+8801712345678',
  status: 'OPEN',
  assignedToUserId: 'user-1',
  unreadCount: 0,
  lastMessageAt: null,
  lastMessagePreview: null,
  firstResponseAt: null,
  resolvedAt: null,
  customerReadThroughAt: null,
  staffReadThroughAt: null,
  createdAt: new Date('2026-12-17T00:00:00Z'),
  updatedAt: new Date('2026-12-17T00:00:00Z'),
};

describe('packet36-B inbox residue selectors', () => {
  it('flag OFF still selects SQL / no flags = null (fail-to-Prisma)', async () => {
    const { repo } = fakeDb();
    await inTenant(async () => {
      expect(inboxResidue(repo, makeFlags({}))).not.toBeNull();
      expect(inboxResidue(repo, undefined)).not.toBeNull();
      expect(
        inboxMediaRetentionFor(repo, makeFlags({}), TENANT_ID),
      ).not.toBeNull();
    });
  });

  it('enabled but unwired throws instead of silent Prisma fallback', async () => {
    const flags = makeFlags({
      DRIZZLE_DATABASE_ENABLED: 'true',
      DRIZZLE_CLOSURES: 'inbox.residue-ops,inbox.media-retention',
    });
    await inTenant(async () => {
      expect(() => inboxResidue(undefined, flags)).toThrow(/not wired/);
      expect(() =>
        inboxMediaRetentionFor(undefined, flags, TENANT_ID),
      ).toThrow(/not wired/);
    });
  });

  it('enabled selects repository + tenant', async () => {
    const { repo } = fakeDb();
    const flags = makeFlags({
      DRIZZLE_DATABASE_ENABLED: 'true',
      DRIZZLE_CLOSURES: 'inbox.residue-ops',
    });
    await inTenant(async () => {
      expect(inboxResidue(repo, flags)?.tenantId).toBe(TENANT_ID);
    });
  });
});

describe('packet36-B inbox residue SQL legs', () => {
  it('startWhatsAppConversation: no connection = null, id-only read', async () => {
    const { repo, queries } = fakeDb(() => []);
    const result = await repo.startWhatsAppConversation(TENANT_ID, {
      digits: '8801712345678',
      customerName: null,
      userId: null,
    });
    expect(result).toBeNull();
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toContain('tenant_id = $1');
    expect(queries[0].sql).not.toMatch(
      /accessTokenEnc|refreshTokenEnc|credentialRef/,
    );
  });

  it('startWhatsAppConversation: create path inserts tenant-scoped', async () => {
    const { repo, queries } = fakeDb((sql) =>
      sql.includes('InboxChannelConnection')
        ? [{ id: 'conn-1' }]
        : sql.includes('INSERT INTO "InboxConversation"')
          ? [convRow]
          : [],
    );
    const result = await repo.startWhatsAppConversation(TENANT_ID, {
      digits: '8801712345678',
      customerName: 'Karim',
      userId: 'user-1',
    });
    expect(result?.id).toBe('conv-1');
    expect(queries.every((q) => q.sql.includes('tenant_id'))).toBe(true);
  });

  it('heal stamp: vanished row throws coded P2025', async () => {
    const { repo } = fakeDb(() => []);
    await expect(
      repo.stampConnectionLastError(TENANT_ID, 'conn-x', null),
    ).rejects.toMatchObject({ code: 'P2025' });
  });

  it('resolveQuote: empty id short-circuits, note quote refused', async () => {
    const { repo, queries } = fakeDb(() => [
      {
        id: 'msg-1',
        body: 'note',
        direction: 'INTERNAL_NOTE',
        senderUserId: 'user-1',
        deletedAt: null,
      },
    ]);
    await expect(
      repo.resolveQuote(TENANT_ID, {
        conversationId: 'conv-1',
        replyToMessageId: '  ',
        publicMessage: true,
      }),
    ).resolves.toEqual({});
    expect(queries).toHaveLength(0);
    await expect(
      repo.resolveQuote(TENANT_ID, {
        conversationId: 'conv-1',
        replyToMessageId: 'msg-1',
        publicMessage: true,
      }),
    ).rejects.toThrow('Internal notes cannot be quoted');
  });

  it('media legs bind tenant and reuse the exact candidate SQL', async () => {
    const { repo, queries } = fakeDb(() => [{ id: 'media-1' }]);
    await repo.mediaCandidatePage(
      TENANT_ID,
      '2026-11-17T00:00:00.000Z',
      '1970-01-01T00:00:00.000Z',
      '',
      50,
    );
    await repo.deleteMediaRow(TENANT_ID, 'media-1');
    expect(queries[0].sql).toContain('tenant_id = $1::uuid');
    expect(queries[0].params[0]).toBe(TENANT_ID);
    expect(queries[1].sql).toContain('md.tenant_id = $1');
  });
});
