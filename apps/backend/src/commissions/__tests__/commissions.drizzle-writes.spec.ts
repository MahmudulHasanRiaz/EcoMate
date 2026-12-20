import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CommissionRulesService } from '../commission-rules.service';
import { CommissionsService } from '../commissions.service';

/** Packet20f 'commissions.writes': rule config only, money pinned. */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const CREATED = new Date('2026-12-01T10:00:00.000Z');
const REGISTRY = {
  'commissions.writes': { owner: 't', description: 't', expiry: 't' },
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
    DRIZZLE_CLOSURES: 'commissions.writes',
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const legacyRow = {
  tenantId: TENANT_ID,
  id: 'lr-1',
  employeeId: 'emp-1',
  triggerStatusId: null,
  amountType: 'fixed',
  amount: '50.00',
  valueBasis: 'order_total',
  minOrderAmount: null,
  capPerOrder: null,
  isActive: true,
  createdById: 'u1',
  createdAt: CREATED,
  updatedAt: CREATED,
};
const v2Row = {
  tenantId: TENANT_ID,
  id: 'r-1',
  employeeId: 'emp-1',
  name: null,
  purpose: 'Confirmed',
  amountType: 'percent',
  amount: '5.00',
  valueBasis: 'order_total',
  minOrderAmount: null,
  capPerOrder: '100.00',
  minimumCount: null,
  thresholdPeriod: null,
  effectiveFrom: null,
  effectiveTo: null,
  isActive: false,
  createdById: null,
  createdAt: CREATED,
  updatedAt: CREATED,
  employee__id: 'emp-1',
  employee__employeeId: 'E-001',
  employee__betterAuthUserId: 'ba-1',
  employee__profilePictureUrl: null,
};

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
/** Guards pass, no overlap, writes ok, decorate/row reads hit. */
const happy: Handler = (text) => {
  if (
    text.includes('FROM "CommissionRuleV2"') &&
    text.includes('"isActive" = true')
  )
    return [];
  if (text.includes('LEFT JOIN "Employee"')) return [v2Row];
  if (text.includes('FROM "User"'))
    return [
      {
        betterAuthUserId: 'ba-1',
        firstName: 'Rahim',
        lastName: 'Khan',
        email: 'r@x.com',
      },
    ];
  if (text.includes('FROM "CommissionRule"')) return [legacyRow];
  if (text.includes('FROM "CommissionRuleV2"')) return [v2Row];
  return [{ id: 'x' }];
};

describe('commissions.writes packet20f', () => {
  it('flag off: legacy create stays Prisma, db untouched', async () => {
    const prisma = {
      employee: { findFirst: jest.fn().mockResolvedValue({ id: 'emp-1' }) },
      commissionRule: { create: jest.fn().mockResolvedValue(legacyRow) },
    };
    const { database, withTenant } = makeDatabase(happy);
    const svc = new CommissionsService(
      prisma as never,
      {} as never,
      database as never,
      makeFlags({}),
    );
    await inTenant(() =>
      svc.createRule(
        { employeeId: 'emp-1', amountType: 'fixed', amount: 50 } as never,
        'u1',
      ),
    );
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.commissionRule.create).toHaveBeenCalled();
  });

  it('flag on legacy create/update/setActive: tenant $1, no ledger writes', async () => {
    const prisma = { commissionRule: { create: jest.fn() } };
    const { database, calls, options } = makeDatabase(happy);
    const svc = new CommissionsService(
      prisma as never,
      {} as never,
      database as never,
      enabled(),
    );
    const created: any = await inTenant(() =>
      svc.createRule(
        { employeeId: 'emp-1', amountType: 'fixed', amount: 50 } as never,
        'u1',
      ),
    );
    expect(created.amount.toString()).toBe('50');
    await inTenant(() => svc.updateRule('lr-1', { amount: 60 } as never));
    await inTenant(() => svc.setActive('lr-1', false));
    for (const c of calls) {
      expect(c.params?.[0]).toBe(TENANT_ID);
      expect(c.text).not.toMatch(/CommissionEarning|CommissionLedger|Reversal/);
    }
    expect(
      options.every(
        (o: any) =>
          o.accessMode === 'read-write' && o.operationClass === 'write',
      ),
    ).toBe(true);
    expect(prisma.commissionRule.create).not.toHaveBeenCalled();
  });

  it('flag on V2 create: decorate folded, createdById dropped (parity)', async () => {
    const { database, calls } = makeDatabase(happy);
    const svc = new CommissionRulesService(
      {} as never,
      database as never,
      enabled(),
    );
    const out: any = await inTenant(() =>
      svc.create({
        employeeId: 'emp-1',
        purpose: 'Confirmed',
        amountType: 'percent',
        amount: 5,
        capPerOrder: 100,
        createdById: 'u1',
      }),
    );
    expect(out.employeeName).toBe('Rahim Khan');
    expect(out.amount).toBe(5);
    const ins = calls.find((c) =>
      c.text.startsWith('INSERT INTO "CommissionRuleV2"'),
    )!;
    expect(ins.text).toContain('"createdById", "createdAt"');
    expect(ins.text).toContain('NULL, (now()');
    for (const c of calls) expect(c.params?.[0]).toBe(TENANT_ID);
  });

  it('V2 validate errors exact + overlap conflict', async () => {
    const badPurpose = makeDatabase(happy);
    const svc1 = new CommissionRulesService(
      {} as never,
      badPurpose.database as never,
      enabled(),
    );
    await expect(
      inTenant(() =>
        svc1.create({
          employeeId: 'emp-1',
          purpose: 'Nope',
          amountType: 'fixed',
          amount: 5,
        }),
      ),
    ).rejects.toThrow(BadRequestException);

    const overlap: Handler = (text) =>
      text.includes('"isActive" = true')
        ? [{ id: 'other', effectiveFrom: null, effectiveTo: null }]
        : happy(text);
    const db2 = makeDatabase(overlap);
    const svc2 = new CommissionRulesService(
      {} as never,
      db2.database as never,
      enabled(),
    );
    await expect(
      inTenant(() =>
        svc2.create({
          employeeId: 'emp-1',
          purpose: 'Confirmed',
          amountType: 'fixed',
          amount: 5,
        }),
      ),
    ).rejects.toThrow(
      new ConflictException(
        'This employee already has an active commission rule for that action. Edit or deactivate the existing rule instead of adding a second one.',
      ),
    );
  });

  it('missing rule 404 exact on V2 setActive/endNow + legacy setActive', async () => {
    const none: Handler = () => [];
    const { database } = makeDatabase(none);
    const rules = new CommissionRulesService(
      {} as never,
      database as never,
      enabled(),
    );
    await expect(
      inTenant(() => rules.setActive('nope', false)),
    ).rejects.toThrow(new NotFoundException('Commission rule not found'));
    await expect(inTenant(() => rules.endNow('nope'))).rejects.toThrow(
      new NotFoundException('Commission rule not found'),
    );
    const legacy = new CommissionsService(
      {} as never,
      {} as never,
      database as never,
      enabled(),
    );
    await expect(
      inTenant(() => legacy.setActive('nope', true)),
    ).rejects.toThrow(new NotFoundException('Commission rule not found'));
  });

  it('endNow already-ended is no-op (no UPDATE)', async () => {
    const ended: Handler = (text) =>
      text.includes('SELECT ("effectiveTo"')
        ? [{ effectiveTo: CREATED }]
        : happy(text);
    const { database, calls } = makeDatabase(ended);
    const svc = new CommissionRulesService(
      {} as never,
      database as never,
      enabled(),
    );
    await inTenant(() => svc.endNow('r-1'));
    expect(calls.some((c) => c.text.startsWith('UPDATE'))).toBe(false);
  });
});
