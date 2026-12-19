import type { PlatformTx } from '../database';
import { auditLogById, listAuditLogs } from './audit.drizzle';
import { AuditQueryService } from './audit-query.service';

// The 'audit.read' purpose is registered by the coordinator with
// the closure registry (P3 integration); until then the real minter
// rejects it, so wiring tests stub the mint + DI tokens only.
jest.mock('../database', () => ({
  ClosureFlagsService: class {},
  PlatformDatabaseService: class {},
  InjectClosureFlags: () => () => undefined,
  InjectPlatformDatabase: () => () => undefined,
  mintOperatorContext: (input: unknown) => input,
}));

/**
 * Fake-tx spec for the audit.reads closure (P3-A): filter parity
 * with buildWhere (equality, action/search ILIKE escaping, from/to
 * wall-time binds, invalid dates ignored), actor/tenant LEFT JOIN
 * null mapping, Json before/after, and exportRows dual-path
 * (P10-D audit.export: unregistered closure = Prisma; registered
 * + enabled = SQL with D1 audit descriptor).
 */

interface CapturedCall {
  text: string;
  params: unknown[];
}

function fakeTx(responses: Array<Array<Record<string, unknown>>>) {
  const calls: CapturedCall[] = [];
  const queue = [...responses];
  const tx = {
    query: async (text: string, params: readonly unknown[] = []) => {
      calls.push({ text, params: [...params] });
      return queue.shift() ?? [];
    },
  };
  return { tx: tx as unknown as PlatformTx, calls };
}

const RAW_ROW: Record<string, unknown> = {
  id: 'log-1',
  actorType: 'PLATFORM',
  actorId: 'user-1',
  tenantId: null,
  action: 'users.create',
  entity: 'PlatformUser',
  entityId: 'user-2',
  before: null,
  after: '{"email":"n@test.com"}',
  ip: '1.2.3.4',
  userAgent: 'UA',
  createdAt: '2026-12-17 10:00:00.000',
  actor_id: 'user-1',
  actor_email: 'a@test.com',
  actor_name: 'A',
  tenant_id: null,
  tenant_slug: null,
  tenant_name: null,
};

describe('listAuditLogs', () => {
  it('binds every filter, escapes ILIKE, wall-time dates, data+count one tx', async () => {
    const { tx, calls } = fakeTx([[RAW_ROW], [{ total: '7' }]]);
    const result = await listAuditLogs(
      tx,
      {
        actorId: 'user-1',
        tenantId: 'tenant-1',
        entity: 'PlatformUser',
        entityId: 'user-2',
        action: 'users%',
        from: '2026-12-01T00:00:00.000Z',
        to: '2026-12-17T23:59:59.000Z',
        search: ' create ',
      },
      2,
      20,
    );
    expect(calls).toHaveLength(2);
    expect(calls[0].text).toContain('LEFT JOIN "PlatformUser" u');
    expect(calls[0].text).toContain('LEFT JOIN "Tenant" t');
    expect(calls[0].text).toContain('ORDER BY a."createdAt" DESC, a.id DESC');
    expect(calls[0].text).not.toMatch(/SELECT \*/);
    expect(calls[0].params).toEqual([
      'user-1',
      'tenant-1',
      'PlatformUser',
      'user-2',
      '%users\\%%',
      '2026-12-01T00:00:00.000',
      '2026-12-17T23:59:59.000',
      '%create%',
      20,
      20,
    ]);
    expect(calls[1].params).toEqual(calls[0].params.slice(0, 8));
    expect(result.total).toBe(7);
    expect(result.data[0].actor).toEqual({
      id: 'user-1',
      email: 'a@test.com',
      name: 'A',
    });
    expect(result.data[0].tenant).toBeNull();
    // List rows omit the before/after payloads (detail/export keep them).
    expect(calls[0].text).not.toContain('a.before');
    expect(calls[0].text).not.toContain('a.after');
    expect(result.data[0]).not.toHaveProperty('before');
    expect(result.data[0]).not.toHaveProperty('after');
    expect(result.data[0].createdAt.toISOString()).toBe(
      '2026-12-17T10:00:00.000Z',
    );
  });

  it('invalid from/to are ignored, exactly as buildWhere', async () => {
    const { tx, calls } = fakeTx([[], [{ total: '0' }]]);
    await listAuditLogs(tx, { from: 'not-a-date', to: 'also-not' }, 1, 20);
    expect(calls[0].text).not.toContain('WHERE');
    expect(calls[0].params).toEqual([20, 0]);
  });
});

describe('auditLogById', () => {
  it('maps the row; missing = null', async () => {
    const { tx } = fakeTx([[RAW_ROW], []]);
    await expect(auditLogById(tx, 'log-1')).resolves.toMatchObject({
      id: 'log-1',
      actorType: 'PLATFORM',
    });
    await expect(auditLogById(tx, 'nope')).resolves.toBeNull();
  });
});

describe('AuditQueryService dual-path wiring', () => {
  const actor = { id: 'admin-1', role: 'SUPERADMIN' };

  function makeService(enabled: boolean) {
    const prisma: any = {
      auditLog: {
        findMany: jest.fn().mockResolvedValue([{ id: 'prisma-log' }]),
        count: jest.fn().mockResolvedValue(1),
        findUnique: jest.fn().mockResolvedValue({ id: 'prisma-log' }),
      },
      $transaction: jest.fn(async (ops: unknown[]) => Promise.all(ops)),
    };
    const { tx } = fakeTx([[RAW_ROW], [{ total: '1' }], [RAW_ROW]]);
    const platformDb: any = {
      withPlatform: jest.fn(async (_ctx: unknown, fn: any) => fn(tx)),
    };
    const flags: any = {
      isEnabled: jest.fn().mockReturnValue(enabled),
      snapshot: jest.fn().mockReturnValue(
        enabled ? [{ key: 'audit.export' }] : [],
      ),
    };
    const service = new AuditQueryService(prisma, platformDb, flags);
    return { service, prisma, platformDb };
  }

  it('flag ON: list + detail run on SQL, Prisma untouched', async () => {
    const { service, prisma, platformDb } = makeService(true);
    const list = await service.list({}, actor);
    expect(list.data[0].id).toBe('log-1');
    const detail = await service.detail('log-1', actor);
    expect(detail.id).toBe('log-1');
    expect(platformDb.withPlatform).toHaveBeenCalledTimes(2);
    expect(prisma.auditLog.findMany).not.toHaveBeenCalled();
    expect(prisma.auditLog.findUnique).not.toHaveBeenCalled();
  });

  it('export closure unregistered: exportRows stays on Prisma', async () => {
    const { service, prisma, platformDb } = makeService(false);
    const result = await service.exportRows({}, actor);
    expect(result.rows[0].id).toBe('prisma-log');
    expect(platformDb.withPlatform).not.toHaveBeenCalled();
    expect(prisma.auditLog.findMany).toHaveBeenCalled();
  });

  it('export registered+ON: SQL rows with D1 audit descriptor, Prisma untouched', async () => {
    const { service, prisma, platformDb } = makeService(true);
    const result = await service.exportRows({ tenantId: 'tenant-1' }, actor);
    expect(result.rows[0].id).toBe('log-1');
    expect(result.truncated).toBe(false);
    expect(prisma.auditLog.findMany).not.toHaveBeenCalled();
    const [ctx, , options] = platformDb.withPlatform.mock.calls[0];
    expect(ctx).toMatchObject({
      purpose: 'audit.export',
      operationClass: 'write',
    });
    expect(options.audit(result)).toMatchObject({
      action: 'audit.export',
      entity: 'AuditLog',
      after: { rows: 1, truncated: false, tenantId: 'tenant-1' },
    });
  });

  it('flag OFF: Prisma path byte-identical', async () => {
    const { service, prisma, platformDb } = makeService(false);
    const list = await service.list({}, actor);
    expect(list.data[0].id).toBe('prisma-log');
    expect(platformDb.withPlatform).not.toHaveBeenCalled();
    // List count+page run via Promise.all, not a $transaction.
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
