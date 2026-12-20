import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { AccountsService } from '../accounts.service';

/**
 * Dual-path write tests (packet20b, 'accounts.writes'). Real
 * ClosureFlagsService + injected registry; fakes for Prisma/
 * DatabaseService only — selection, SQL/params, error mapping.
 * Real-DB equivalence is the packet20b golden spec (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
installTenantContext(TENANT_ID);
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';
const REGISTRY = {
  'accounts.reads': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'accounts.writes': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};
const rawRow = {
  tenantId: TENANT_ID,
  id: 'acc-1',
  code: '1000',
  name: 'Cash',
  type: 'asset',
  parentId: null,
  description: null,
  isActive: true,
  isGroup: false,
  isSystem: false,
  createdBy: 'user-1',
  updatedBy: null,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'accounts.writes',
  });
type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never, opts?: unknown) => {
    options.push(opts);
    return (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query });
  });
  return { database: { withTenant }, withTenant, calls, options };
}
function makePrisma() {
  return {
    account: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ ...rawRow, children: [] }),
      update: jest.fn().mockResolvedValue({ ...rawRow, children: [] }),
      delete: jest.fn().mockResolvedValue(rawRow),
    },
    journalEntryLine: { count: jest.fn().mockResolvedValue(0) },
    paymentGateway: { count: jest.fn().mockResolvedValue(0) },
  };
}
const inTenant = <T>(fn: () => Promise<T>, t = TENANT_ID) =>
  runWithTenant({ tenantId: t, slug: 'test' }, fn);
/** Pre-checks empty; load hit; counts 0; writes return row. */
const happy: Handler = (text) =>
  text.includes('count(*)')
    ? [{ count: 0 }]
    : text.includes('a.code = $2') || text.includes('"isGroup" FROM')
      ? []
      : text.includes('"parentId" = ANY')
        ? []
        : [rawRow];

describe('AccountsService writes closure', () => {
  it('default off + master off + cohort mismatch: Prisma, db untouched; cohort match: Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(happy);
    const dto = { code: '1000', name: 'Cash', type: 'asset' as never };
    const off = new AccountsService(
      attachSqlFake(prisma) as never,
      (database ?? attachSqlFake(prisma)) as never,
      makeFlags({}),
    );
    await inTenant(() => off.create(dto, 'user-1'));
    const masterOff = new AccountsService(
      attachSqlFake(prisma) as never,
      (database ?? attachSqlFake(prisma)) as never,
      makeFlags({ DRIZZLE_CLOSURES: 'accounts.writes' }),
    );
    await inTenant(() => masterOff.create(dto, 'user-1'));
    const cohort = new AccountsService(
      attachSqlFake(prisma) as never,
      (database ?? attachSqlFake(prisma)) as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'accounts.writes',
        DRIZZLE_CLOSURE_ACCOUNTS_WRITES_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await inTenant(() => cohort.create(dto, 'user-1'));
    expect(prisma.account.create).toHaveBeenCalledTimes(3);
    expect(withTenant).not.toHaveBeenCalled();
    await inTenant(() => cohort.create(dto, 'user-1'), OTHER_TENANT_ID);
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant.mock.calls[0][0]).toBe(OTHER_TENANT_ID);
  });

  it('enabled create: code check + INSERT AS a in one write tx, children []', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase(happy);
    const svc = new AccountsService(
      attachSqlFake(prisma) as never,
      (database ?? attachSqlFake(prisma)) as never,
      enabled(),
    );
    await expect(
      inTenant(() =>
        svc.create(
          { code: '1000', name: 'Cash', type: 'asset' as never },
          'user-1',
        ),
      ),
    ).resolves.toEqual({ ...rawRow, children: [] });
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
    expect(calls[0].params).toEqual([TENANT_ID, '1000']);
    expect(calls[1].text).toContain('INSERT INTO "Account" AS a');
    expect(calls[1].params?.[0]).toBe(TENANT_ID);
    expect(calls[1].params?.slice(2)).toEqual([
      '1000',
      'Cash',
      'asset',
      null,
      null,
      true,
      false,
      'user-1',
    ]);
    expect(prisma.account.create).not.toHaveBeenCalled();
  });

  it('enabled create duplicate code -> Conflict, no INSERT; 23505 race -> P2002', async () => {
    const dup = makeDatabase(() => [{ id: 'acc-9' }]);
    const svc = new AccountsService(
      makePrisma() as never,
      dup.database as never,
      enabled(),
    );
    await expect(
      inTenant(() =>
        svc.create({ code: '1000', name: 'Cash', type: 'asset' as never }),
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(dup.calls).toHaveLength(1);
    const race = makeDatabase((text) => {
      if (text.startsWith('INSERT'))
        throw Object.assign(new Error('dup'), { code: '23505' });
      return [];
    });
    const svc2 = new AccountsService(
      makePrisma() as never,
      race.database as never,
      enabled(),
    );
    await expect(
      inTenant(() =>
        svc2.create({ code: '1000', name: 'Cash', type: 'asset' as never }),
      ),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('enabled update: provided fields only + updatedAt bump; missing -> NotFound; self-parent -> BadRequest', async () => {
    const { database, calls } = makeDatabase(happy);
    const svc = new AccountsService(
      makePrisma() as never,
      database as never,
      enabled(),
    );
    const result: any = await inTenant(() =>
      svc.update('acc-1', { name: 'Cash 2' }),
    );
    expect(result.children).toEqual([]);
    const upd = calls.find((c) => c.text.startsWith('UPDATE'));
    expect(upd?.text).toContain('UPDATE "Account" AS a SET name = $3');
    expect(upd?.text).toContain('"updatedAt" = (now() AT TIME ZONE');
    expect(upd?.params).toEqual([TENANT_ID, 'acc-1', 'Cash 2']);
    const missing = makeDatabase(() => []);
    const svc2 = new AccountsService(
      makePrisma() as never,
      missing.database as never,
      enabled(),
    );
    await expect(
      inTenant(() => svc2.update('nope', { name: 'x' })),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      inTenant(() => svc.update('acc-1', { parentId: 'acc-1' })),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('enabled remove: system/journal guards exact, no DELETE; clean deletes without children key', async () => {
    const system = makeDatabase((text) =>
      text.includes('count(*)')
        ? [{ count: 0 }]
        : [{ ...rawRow, isSystem: true }],
    );
    const svc = new AccountsService(
      makePrisma() as never,
      system.database as never,
      enabled(),
    );
    await expect(inTenant(() => svc.remove('acc-1'))).rejects.toThrow(
      'System accounts cannot be deleted. Deactivate the account instead.',
    );
    expect(system.calls.some((c) => c.text.startsWith('DELETE'))).toBe(false);
    const journal = makeDatabase((text) =>
      text.includes('"JournalEntryLine"')
        ? [{ count: 3 }]
        : text.includes('count(*)')
          ? [{ count: 0 }]
          : [rawRow],
    );
    const svc2 = new AccountsService(
      makePrisma() as never,
      journal.database as never,
      enabled(),
    );
    await expect(inTenant(() => svc2.remove('acc-1'))).rejects.toThrow(
      'Account has journal entries and cannot be deleted. Deactivate it instead.',
    );
    const clean = makeDatabase(happy);
    const svc3 = new AccountsService(
      makePrisma() as never,
      clean.database as never,
      enabled(),
    );
    const removed: any = await inTenant(() => svc3.remove('acc-1'));
    expect(removed).toEqual(rawRow);
    expect(removed).not.toHaveProperty('children');
    expect(
      clean.calls.find((c) => c.text.startsWith('DELETE'))?.text,
    ).toContain('DELETE FROM "Account" AS a');
    // Journal/gateway guards count only — never write those tables.
    for (const c of clean.calls) {
      expect(c.text).not.toMatch(
        /(INSERT INTO|UPDATE|DELETE FROM) "(JournalEntryLine|PaymentGateway)"/,
      );
    }
  });

  it('enabled but unwired / Drizzle error: throws, never Prisma fallback', async () => {
    const prisma = makePrisma();
    const unwired = new AccountsService(attachSqlFake(prisma as never), undefined, enabled());
    await expect(
      inTenant(() =>
        unwired.create({ code: '1', name: 'x', type: 'asset' as never }),
      ),
    ).rejects.toThrow('accounts.writes');
    const boom = makeDatabase(() => {
      throw new Error('boom');
    });
    const svc = new AccountsService(
      attachSqlFake(prisma) as never,
      undefined,
      enabled(),
    );
    await expect(
      inTenant(() =>
        svc.create({ code: '1', name: 'x', type: 'asset' as never }),
      ),
    ).rejects.toThrow('boom');
    expect(prisma.account.create).not.toHaveBeenCalled();
  });
});
