import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CouponsService } from '../coupons.service';

/**
 * Dual-path write tests (packet18a, 'coupons.writes'). Admin CRUD
 * only; validate()/apply() PINNED on Prisma (asserted with the
 * writes flag ON). Real flags + injected registry; fakes else.
 * Golden embedded PG proof: packet18a (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'coupons.reads': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'coupons.writes': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'coupons.validate-apply': { owner: 'drizzle-migration', description: 'packet30e proposed (not enabled here)', expiry: 't' },
};
const rawRow = {
  tenantId: TENANT_ID, id: 'cpn-1', code: 'EID10', type: 'percentage',
  value: '10.50', minOrderValue: '500.00', maxUses: 100, usedCount: 0,
  maxUsesPerCustomer: 1, percentageCap: '200.00',
  startsAt: null, expiresAt: null, isActive: true,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv, registry: REGISTRY as never,
    auditLog: () => {}, warnLog: () => {},
  });
}
const enabled = () => makeFlags({
  DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'coupons.writes',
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
  const couponRow = {
    ...rawRow, value: new Prisma.Decimal('10.5'),
    minOrderValue: new Prisma.Decimal('500'),
    percentageCap: new Prisma.Decimal('200'),
    _count: { usages: 0 },
  };
  return {
    coupon: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue(couponRow),
      update: jest.fn().mockResolvedValue(couponRow),
      delete: jest.fn().mockResolvedValue(couponRow),
    },
    couponUsage: { count: jest.fn().mockResolvedValue(0) },
    $transaction: jest.fn(),
    couponRow,
  };
}
const makeService = (prisma: unknown, database: unknown, flags: ClosureFlagsService) =>
  new CouponsService(prisma as never, undefined, database as never, flags);
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
/** code-dup empty; current flat 500; writes return raw row. */
const happy: Handler = (text) =>
  text.includes('c.code =')
    ? []
    : text.startsWith('SELECT c.id, c.type')
      ? [{ id: 'cpn-1', type: 'flat', value: '500.00' }]
      : [rawRow];

describe('CouponsService writes closure', () => {
  it('default off: create/update/remove stay Prisma, db untouched', async () => {
    const prisma = makePrisma();
    prisma.coupon.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValue(prisma.couponRow);
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeService(prisma, database, makeFlags({}));
    await inTenant(() => svc.create({ code: 'EID10', type: 'percentage', value: 10.5 }));
    await inTenant(() => svc.update('cpn-1', { value: 12 }));
    await expect(inTenant(() => svc.remove('cpn-1'))).resolves.toEqual({
      message: 'Deleted',
    });
    expect(prisma.coupon.create).toHaveBeenCalledTimes(1);
    expect(prisma.coupon.delete).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled create: code check + INSERT AS c, Decimal exact text ::numeric', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase(happy);
    const svc = makeService(prisma, database, enabled());
    const created = await inTenant(() =>
      svc.create({
        code: 'EID10', type: 'percentage', value: 10.5,
        minOrderValue: 500, percentageCap: 200,
        startsAt: '2026-12-20T00:00:00.000Z',
      }),
    );
    expect(created.value).toBeInstanceOf(Prisma.Decimal);
    expect(created.value.toString()).toBe('10.5');
    expect(options[0]).toEqual({ accessMode: 'read-write', operationClass: 'write' });
    const insert = calls.find((c) => c.text.startsWith('INSERT'));
    expect(insert?.text).toContain('INSERT INTO "Coupon" AS c');
    expect(insert?.text).toContain('$5::numeric');
    expect(insert?.params?.[0]).toBe(TENANT_ID);
    expect(insert?.params?.[4]).toBe('10.5');
    expect(insert?.params?.[10]).toBe('2026-12-20T00:00:00.000Z');
    expect(prisma.coupon.create).not.toHaveBeenCalled();
  });

  it('enabled create duplicate code -> Conflict, no INSERT', async () => {
    const { database, calls } = makeDatabase(() => [{ id: 'cpn-9' }]);
    const svc = makeService(makePrisma(), database, enabled());
    await expect(
      inTenant(() => svc.create({ code: 'EID10', value: 10 })),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(calls.some((c) => c.text.startsWith('INSERT'))).toBe(false);
  });

  it('enabled update: effective type+value validated in tx; missing -> NotFound', async () => {
    const { database, calls } = makeDatabase(happy);
    const svc = makeService(makePrisma(), database, enabled());
    // current flat 500 -> switching type alone to percentage must fail
    await expect(
      inTenant(() => svc.update('cpn-1', { type: 'percentage' })),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(calls.some((c) => c.text.startsWith('UPDATE'))).toBe(false);
    await inTenant(() => svc.update('cpn-1', { value: 450 }));
    const update = calls.find((c) => c.text.startsWith('UPDATE'));
    expect(update?.text).toContain('value = $3::numeric');
    expect(update?.params).toEqual([TENANT_ID, 'cpn-1', '450']);
    const missing = makeDatabase(() => []);
    const svc2 = makeService(makePrisma(), missing.database, enabled());
    await expect(inTenant(() => svc2.update('nope', { value: 1 }))).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(inTenant(() => svc2.remove('nope'))).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('enabled remove with usages: 23503 -> P2003 raw (Prisma parity)', async () => {
    const { database } = makeDatabase((text) => {
      if (text.startsWith('DELETE'))
        throw Object.assign(new Error('x'), { code: '23503' });
      return [{ id: 'cpn-1' }];
    });
    const svc = makeService(makePrisma(), database, enabled());
    await expect(inTenant(() => svc.remove('cpn-1'))).rejects.toMatchObject({
      code: 'P2003',
    });
  });

  it('PINNED: validate + apply stay Prisma even with writes flag ON', async () => {
    const prisma = makePrisma();
    prisma.coupon.findFirst.mockResolvedValue({
      ...prisma.couponRow, isActive: true, maxUses: null,
      usedCount: 0, expiresAt: null, startsAt: null,
      maxUsesPerCustomer: null,
    });
    const tx = {
      $queryRawUnsafe: jest.fn().mockResolvedValue([{
        id: 'cpn-1', isActive: true, maxUses: null, usedCount: 0,
        maxUsesPerCustomer: null, expiresAt: null, startsAt: null,
      }]),
      coupon: { update: jest.fn().mockResolvedValue({}) },
      couponUsage: {
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockResolvedValue({}),
      },
    };
    prisma.$transaction.mockImplementation(async (fn: never) =>
      (fn as (t: typeof tx) => Promise<unknown>)(tx),
    );
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeService(prisma, database, enabled());
    const validated = await inTenant(() => svc.validate('EID10'));
    expect(validated.valid).toBe(true);
    const applied = await inTenant(() => svc.apply('EID10', 'ord-1', 'user-1', 50));
    expect(applied).toEqual({ success: true, discount: 50 });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.coupon.update).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });
});
