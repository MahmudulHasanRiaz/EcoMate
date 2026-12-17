import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { AccountingService } from '../accounting.service';
import { AccountingDrizzleRepository } from '../accounting-drizzle.repository';

/** Packet11-E dual-path tests, 'accounting.reads' (stock pattern). */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const CREATED = new Date('2026-12-01T10:00:00.000Z');

function makeDatabase(responses: Record<string, unknown>[][] = [[]]) {
  const queue = [...responses];
  const query = jest.fn(async (_t: string, _p?: unknown[]) =>
    queue.length > 1 ? queue.shift()! : queue[0],
  );
  const withTenant = jest.fn(async (_id: string, fn: any, _o?: unknown) =>
    fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}
const REGISTERED = {
  'accounting.reads': {
    owner: 'drizzle-migration',
    description: 'Accounting read closures served by Drizzle.',
    expiry: 'Remove with the accounting Prisma read path at L3.',
  },
  // Packet22-B: selector resolves here; flag stays off in this suite.
  'accounting.journal-posting': {
    owner: 'drizzle-migration',
    description: 'Accounting journal-posting money closure.',
    expiry: 'Remove with the Prisma journal path at L3.',
  },
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'accounting.reads',
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const entryRow = {
  tenantId: TENANT_ID,
  id: 'je-1',
  entryNo: 'JE-261201-0001',
  periodId: 'per-1',
  entryDate: CREATED,
  description: 'বিক্রয়',
  totalDebit: '1234567.89',
  totalCredit: '1234567.89',
  isOpening: false,
  referenceNo: null,
  createdBy: 'u1',
  updatedBy: null,
  createdAt: CREATED,
  updatedAt: CREATED,
  per__tenantId: TENANT_ID,
  per__id: 'per-1',
  per__name: 'Dec 2026',
  per__startDate: CREATED,
  per__endDate: CREATED,
  per__isClosed: false,
  per__createdAt: CREATED,
  per__updatedAt: CREATED,
};
const lineRow = {
  tenantId: TENANT_ID,
  id: 'jl-1',
  entryId: 'je-1',
  accountId: 'acc-1',
  debit: '1234567.89',
  credit: '0.00',
  description: null,
  createdAt: CREATED,
  updatedAt: CREATED,
  acc__tenantId: TENANT_ID,
  acc__id: 'acc-1',
  acc__code: '1000',
  acc__name: 'Cash',
  acc__type: 'asset',
  acc__parentId: null,
  acc__description: null,
  acc__isActive: true,
  acc__isGroup: false,
  acc__isSystem: true,
  acc__createdBy: null,
  acc__updatedBy: null,
  acc__createdAt: CREATED,
  acc__updatedAt: CREATED,
};

describe('accounting.reads selection', () => {
  it('flag off: Prisma serves getEntry', async () => {
    const prisma = {
      journalEntry: { findFirst: jest.fn().mockResolvedValue({ id: 'je-1' }) },
    };
    const { database, withTenant } = makeDatabase();
    const svc = new AccountingService(
      prisma as never,
      database as never,
      makeFlags({}),
    );
    await inTenant(() => svc.getEntry('je-1'));
    expect(prisma.journalEntry.findFirst).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: getEntry Decimal exact, lines+account+period nested', async () => {
    const { database, query } = makeDatabase([[entryRow], [lineRow]]);
    const svc = new AccountingService(
      {} as never,
      database as never,
      enabled(),
    );
    const entry: any = await inTenant(() => svc.getEntry('je-1'));
    expect(entry.totalDebit).toBeInstanceOf(Prisma.Decimal);
    expect(entry.totalDebit.toString()).toBe('1234567.89');
    expect(entry.lines[0].debit.toString()).toBe('1234567.89');
    expect(entry.lines[0].account.code).toBe('1000');
    expect(entry.period.name).toBe('Dec 2026');
    for (const call of query.mock.calls) {
      expect(call[0]).toContain('tenant_id = $1');
      expect(call[1][0]).toBe(TENANT_ID);
    }
  });

  it('enabled but unwired: throws', async () => {
    const svc = new AccountingService({} as never, undefined, enabled());
    await expect(inTenant(() => svc.getEntry('je-1'))).rejects.toThrow(
      /not wired/,
    );
  });
});

describe('AccountingDrizzleRepository reports', () => {
  it('trialBalance rows: tenant predicates on all joins, sums ::text', async () => {
    const rows = [
      {
        type: 'asset',
        account_id: 'acc-1',
        account_code: '1000',
        account_name: 'Cash',
        total_debit: '10.10',
        total_credit: '0.20',
      },
    ];
    const { database, query } = makeDatabase([rows]);
    const repo = new AccountingDrizzleRepository(database as never);
    await expect(repo.trialBalanceRows(TENANT_ID, 'per-1')).resolves.toEqual(
      rows,
    );
    const sql = query.mock.calls[0][0];
    expect(sql).toContain('a.tenant_id = $1');
    expect(sql).toContain('jel.tenant_id = $1');
    expect(sql).toContain('je.tenant_id = $1');
    expect(sql).toContain('::text AS total_debit');
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, 'per-1']);
  });

  it('listEntries: count + parent-first lines in one tx', async () => {
    const { database, query, withTenant } = makeDatabase([
      [entryRow],
      [{ total: '1' }],
      [lineRow],
    ]);
    const repo = new AccountingDrizzleRepository(database as never);
    const r = await repo.listEntries(TENANT_ID, 1, 10, 'per-1');
    expect(r.total).toBe(1);
    expect(r.data[0].lines).toHaveLength(1);
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[2][1]).toEqual([TENANT_ID, ['je-1']]);
  });
});
