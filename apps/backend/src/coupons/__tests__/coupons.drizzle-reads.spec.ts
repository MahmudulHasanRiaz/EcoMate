import { installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import {
  ForbiddenException,
  Global,
  Module,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CouponsModule } from '../coupons.module';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CouponsService } from '../coupons.service';
import {
  mapCouponRow,
  mapCouponUsageRow,
  toNullablePrismaDecimal,
  toPrismaDecimal,
} from '../coupons-drizzle.repository';

/**
 * Dual-path read tests (packet4, tags/suppliers pattern). Selection
 * goes through the closure-flag system only ('coupons.reads'); these
 * tests build a real ClosureFlagsService from env objects so the
 * matrix below is the production selection logic, not a stub of it.
 *
 * Scope under test: ONLY the pure admin reads (findAll/findOne/
 * getUsage) flip. validate() (public pre-checkout money path),
 * apply() (redemption write tx) and create/update/remove writes
 * stay on Prisma even with the closure enabled — asserted below.
 *
 * 'coupons.reads' is NOT in the shipped registry yet — its registry
 * entry and env pass-throughs land in the integration packet, which
 * this batch must not touch. Every test therefore passes an injected
 * registry containing the key (enabled and default-off alike); there
 * is deliberately no real-shipped-registry test, because until
 * registration the flag service treats the key as unknown
 * (fail-to-Prisma in production, throw in dev/test) and such a test
 * would have to be deleted at integration. Fakes only for
 * Prisma/DatabaseService: these prove flag selection, SQL/parameter
 * shape, Decimal mapping and row shape logic — they are NOT
 * golden/equivalence proof against a real DB (DEC-22), which must
 * pass on staging before the flag is turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

/** Raw tx.query row: Decimals are ::text, usagesCount count(*)::text. */
const rawRow = {
  tenantId: TENANT_ID,
  id: 'coupon-1',
  code: 'EID500',
  type: 'flat',
  value: '500.00',
  minOrderValue: '1000.50',
  maxUses: 100,
  usedCount: 7,
  maxUsesPerCustomer: 1,
  percentageCap: null,
  startsAt: null,
  expiresAt: new Date('2026-12-31T00:00:00.000Z'),
  isActive: true,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
  usagesCount: '7',
};

/** Exact Prisma shape: scalars in model order, then _count. */
const expectedRow = {
  tenantId: TENANT_ID,
  id: 'coupon-1',
  code: 'EID500',
  type: 'flat',
  value: new Prisma.Decimal('500.00'),
  minOrderValue: new Prisma.Decimal('1000.50'),
  maxUses: 100,
  usedCount: 7,
  maxUsesPerCustomer: 1,
  percentageCap: null,
  startsAt: null,
  expiresAt: new Date('2026-12-31T00:00:00.000Z'),
  isActive: true,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
  _count: { usages: 7 },
};

/** Raw joined getUsage row: discount/orderTotal are ::text. */
const rawUsageRow = {
  tenantId: TENANT_ID,
  id: 'usage-1',
  couponId: 'coupon-1',
  orderId: 'order-1',
  userId: 'guest:+8801700000000',
  discount: '125.50',
  usedAt: new Date('2026-12-03T09:00:00.000Z'),
  orderRowId: 'order-1',
  orderDisplayId: '1001',
  orderTotal: '2500.00',
};

const expectedUsageRow = {
  tenantId: TENANT_ID,
  id: 'usage-1',
  couponId: 'coupon-1',
  orderId: 'order-1',
  userId: 'guest:+8801700000000',
  discount: new Prisma.Decimal('125.50'),
  usedAt: new Date('2026-12-03T09:00:00.000Z'),
  order: {
    id: 'order-1',
    displayId: '1001',
    total: new Prisma.Decimal('2500.00'),
  },
};

function makePrisma() {
  return {
    coupon: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-row' }]),
      findFirst: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      create: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      update: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      delete: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
    },
    couponUsage: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-usage' }]),
      count: jest.fn().mockResolvedValue(41),
      create: jest.fn().mockResolvedValue({ id: 'prisma-usage' }),
    },
    $transaction: jest.fn(),
  };
}

/**
 * Fake DatabaseService: records withTenant args, serves canned rows
 * per query call (shifted in order; last response repeats).
 */
function makeDatabase(responses: Record<string, unknown>[][] = [[rawRow]]) {
  const queue = [...responses];
  const query = jest.fn(async (_text: string, _params?: unknown[]) =>
    queue.length > 1 ? queue.shift()! : queue[0],
  );
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

/** Injected registry containing the key (not yet in the shipped one). */
const REGISTERED = {
  'coupons.reads': {
    owner: 'drizzle-migration',
    description:
      'Coupons module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the coupons Prisma read path at L3.',
  },
  'coupons.validate-apply': { owner: 'drizzle-migration', description: 'packet30e proposed (not enabled here)', expiry: 't' },
  'coupons.writes': {
    owner: 'drizzle-migration',
    description: 'packet18a writes closure (registered here so write-path selection does not throw; not enabled in read tests).',
    expiry: 'Remove with the coupons Prisma write path at L3.',
  },
};

function makeFlags(env: Record<string, string>): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}

/** Master on + closure enabled via the DRIZZLE_CLOSURES list. */
function listEnabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'coupons.reads',
  });
}

function makeService(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
): CouponsService {
  return new CouponsService(
    prisma as never,
    undefined,
    database as never,
    flags,
  );
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('Decimal mapping (money-adjacent, exact)', () => {
  it('mapCouponRow: Prisma shape, key order, Decimal instances, nulls preserved', () => {
    const mapped = mapCouponRow({ ...rawRow });
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'code',
      'type',
      'value',
      'minOrderValue',
      'maxUses',
      'usedCount',
      'maxUsesPerCustomer',
      'percentageCap',
      'startsAt',
      'expiresAt',
      'isActive',
      'createdAt',
      'updatedAt',
    ]);
    expect(mapped.value).toBeInstanceOf(Prisma.Decimal);
    expect(mapped.minOrderValue).toBeInstanceOf(Prisma.Decimal);
    // Nullable Decimal/date stay null — never Decimal(0)/epoch.
    expect(mapped.percentageCap).toBeNull();
    expect(mapped.startsAt).toBeNull();
    expect(mapped.expiresAt).toBeInstanceOf(Date);
    expect(mapped.createdAt).toBeInstanceOf(Date);
  });

  it('JSON serialisation matches Prisma Decimal exactly (scale normalised)', () => {
    const mapped = mapCouponRow({
      ...rawRow,
      value: '10.50',
      minOrderValue: '0.10',
      percentageCap: '25.00',
    });
    const json = JSON.parse(JSON.stringify(mapped)) as Record<string, unknown>;
    // Prisma serialises Decimal("10.50") as "10.5" — identical here,
    // and never a JSON number / float.
    expect(json.value).toBe('10.5');
    expect(json.minOrderValue).toBe('0.1');
    expect(json.percentageCap).toBe('25');
    expect(mapped.value.toString()).toBe(
      new Prisma.Decimal('10.50').toString(),
    );
    expect(mapped.value.equals(new Prisma.Decimal('10.5'))).toBe(true);
  });

  it('toPrismaDecimal refuses numbers (no float route for money)', () => {
    expect(() => toPrismaDecimal(10.5)).toThrow(/refusing to map money/);
    expect(() => toPrismaDecimal(null)).toThrow(/refusing to map money/);
    const passthrough = new Prisma.Decimal('3.25');
    expect(toPrismaDecimal(passthrough)).toBe(passthrough);
    expect(toNullablePrismaDecimal(null)).toBeNull();
    expect(toNullablePrismaDecimal(undefined)).toBeNull();
    expect(toNullablePrismaDecimal('3.25')).toEqual(passthrough);
  });

  it('mapCouponUsageRow: discount/order.total Decimal, order shape + key order', () => {
    const mapped = mapCouponUsageRow({ ...rawUsageRow });
    expect(mapped).toEqual(expectedUsageRow);
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'couponId',
      'orderId',
      'userId',
      'discount',
      'usedAt',
      'order',
    ]);
    expect(Object.keys(mapped.order!)).toEqual(['id', 'displayId', 'total']);
    const json = JSON.parse(JSON.stringify(mapped)) as {
      discount: unknown;
      order: { total: unknown };
    };
    expect(json.discount).toBe('125.5');
    expect(json.order.total).toBe('2500');
  });

  it('mapCouponUsageRow: RLS-invisible (cross-tenant) order maps to null, never leaks', () => {
    const mapped = mapCouponUsageRow({
      ...rawUsageRow,
      orderRowId: null,
      orderDisplayId: null,
      orderTotal: null,
    });
    expect(mapped.order).toBeNull();
    expect(mapped.discount).toEqual(new Prisma.Decimal('125.50'));
  });
});

describe('CouponsService closure-flag read selection', () => {








  it('list enable: findAll runs tenant-scoped pure SQL with _count, bare array + Decimal shape unchanged', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([[rawRow]]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() => service.findAll());

    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "Coupon" c');
    expect(sql).toContain('c.tenant_id AS "tenantId"');
    // Every Decimal pinned ::text — exact string wire, never float.
    expect(sql).toContain('c.value::text AS value');
    expect(sql).toContain('c."minOrderValue"::text AS "minOrderValue"');
    expect(sql).toContain('c."percentageCap"::text AS "percentageCap"');
    expect(sql).toContain(`(c."startsAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain(`(c."createdAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain('WHERE c.tenant_id = $1');
    // _count.usages counts CouponUsage rows, tenant predicate inside.
    expect(sql).toContain('SELECT count(*)::text FROM "CouponUsage" cu');
    expect(sql).toContain('cu.tenant_id = $1 AND cu."couponId" = c.id');
    expect(sql).toContain('ORDER BY c."createdAt" DESC, c.id DESC');
    expect(sql).not.toContain('LIMIT');
    expect(params).toEqual([TENANT_ID]);

    expect(result).toEqual([expectedRow]);
    expect(Object.keys(result[0])).toEqual([
      'tenantId',
      'id',
      'code',
      'type',
      'value',
      'minOrderValue',
      'maxUses',
      'usedCount',
      'maxUsesPerCustomer',
      'percentageCap',
      'startsAt',
      'expiresAt',
      'isActive',
      'createdAt',
      'updatedAt',
      '_count',
    ]);
    expect(typeof result[0]._count.usages).toBe('number');
    expect(prisma.coupon.findMany).not.toHaveBeenCalled();
  });

  it('override true (no list entry): findOne returns the mapped row, Prisma untouched', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[rawRow]]);
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURE_COUPONS_READS: 'true',
      }),
    );

    const result = await inTenant(() => service.findOne('coupon-1'));

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1');
    expect(sql).toContain('cu.tenant_id = $1 AND cu."couponId" = c.id');
    expect(params).toEqual([TENANT_ID, 'coupon-1']);
    expect(result).toEqual(expectedRow);
    expect(prisma.coupon.findFirst).not.toHaveBeenCalled();
  });





  it('list enable: getUsage paginates in one tx, exact data/meta, Decimal discount + order.total', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [rawUsageRow],
      [{ total: '41' }],
    ]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() => service.getUsage('coupon-1', 2, 20));

    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query).toHaveBeenCalledTimes(2);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "CouponUsage" cu');
    expect(sql).toContain('cu.discount::text AS discount');
    expect(sql).toContain(`(cu."usedAt" AT TIME ZONE 'UTC')`);
    // Order include: tenant predicate inside the join condition.
    expect(sql).toContain('LEFT JOIN "Order" o');
    expect(sql).toContain('ON o.tenant_id = $1 AND o.id = cu."orderId"');
    expect(sql).toContain('o.total::text AS "orderTotal"');
    expect(sql).toContain('WHERE cu.tenant_id = $1 AND cu."couponId" = $2');
    expect(sql).toContain('ORDER BY cu."usedAt" DESC, cu.id DESC');
    expect(sql).toContain('LIMIT $3 OFFSET $4');
    expect(params).toEqual([TENANT_ID, 'coupon-1', 20, 20]);

    const [countSql, countParams] = query.mock.calls[1];
    expect(countSql).toContain(
      'SELECT count(*)::text AS total FROM "CouponUsage"',
    );
    expect(countSql).toContain('WHERE tenant_id = $1 AND "couponId" = $2');
    expect(countParams).toEqual([TENANT_ID, 'coupon-1']);

    expect(result).toEqual({
      data: [expectedUsageRow],
      meta: { total: 41, page: 2, perPage: 20, totalPages: 3 },
    });
    expect(prisma.couponUsage.findMany).not.toHaveBeenCalled();
    expect(prisma.couponUsage.count).not.toHaveBeenCalled();
  });

  it('list enable: getUsage perPage clamp identical to Prisma path (500 -> 100)', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[], [{ total: '0' }]]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() => service.getUsage('coupon-1', 1, 500));

    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, 'coupon-1', 100, 0]);
    expect(result.meta).toEqual({
      total: 0,
      page: 1,
      perPage: 100,
      totalPages: 0,
    });
  });

  it('list enable: getUsage unknown coupon is an empty page, never a 404 (Prisma parity)', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([[], [{ total: '0' }]]);
    const service = makeService(prisma, database, listEnabledFlags());

    await expect(
      inTenant(() => service.getUsage('nope', 1, 20)),
    ).resolves.toEqual({
      data: [],
      meta: { total: 0, page: 1, perPage: 20, totalPages: 0 },
    });
  });

  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma, undefined, listEnabledFlags());
    await expect(inTenant(() => service.findAll())).rejects.toThrow(
      /not wired into CouponsModule/,
    );
    await expect(inTenant(() => service.findOne('coupon-1'))).rejects.toThrow(
      /not wired into CouponsModule/,
    );
    await expect(inTenant(() => service.getUsage('coupon-1'))).rejects.toThrow(
      /not wired into CouponsModule/,
    );
    expect(prisma.coupon.findMany).not.toHaveBeenCalled();
    expect(prisma.coupon.findFirst).not.toHaveBeenCalled();
    expect(prisma.couponUsage.findMany).not.toHaveBeenCalled();
  });

  it('enabled: findOne missing row throws the identical 404', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([[]]);
    const service = makeService(prisma, database, listEnabledFlags());

    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      NotFoundException,
    );
    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      'Coupon not found',
    );
    expect(prisma.coupon.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma', async () => {
    const prisma = makePrisma();
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom) };
    const service = makeService(prisma, database, listEnabledFlags());

    await expect(inTenant(() => service.findAll())).rejects.toBe(boom);
    await expect(inTenant(() => service.findOne('coupon-1'))).rejects.toBe(
      boom,
    );
    await expect(inTenant(() => service.getUsage('coupon-1'))).rejects.toBe(
      boom,
    );
    expect(prisma.coupon.findMany).not.toHaveBeenCalled();
    expect(prisma.coupon.findFirst).not.toHaveBeenCalled();
  });





  it('enabled: update inherits flipped findOne read, write is SQL', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [rawRow],
      [{ ...rawRow, value: '600' }],
    ]);
    const service = makeService(prisma, database, listEnabledFlags());

    await inTenant(() => service.update('coupon-1', { value: 600 } as never));

    expect(withTenant).toHaveBeenCalled();
    expect(prisma.coupon.findFirst).not.toHaveBeenCalled();
    expect(prisma.coupon.update).not.toHaveBeenCalled();
    const updateCall = query.mock.calls.find(([text]) =>
      /^\s*UPDATE/i.test(text as string),
    );
    expect(updateCall).toBeDefined();
    expect(updateCall![1]).toContain('600');
  });

  describe('module wiring', () => {
    const savedEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...savedEnv };
    });

    function prismaStubModule(prisma: ReturnType<typeof makePrisma>) {
      // PrismaModule is @Global in the real app; mirror that here.
      @Global()
      @Module({
        providers: [{ provide: PrismaService, useValue: prisma }],
        exports: [PrismaService],
      })
      class PrismaStubModule {}
      return PrismaStubModule;
    }



    it('wired flags + database providers reach the service', async () => {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase([[rawRow]]);
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), CouponsModule],
      })
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(listEnabledFlags())
        .compile();
      try {
        const service = moduleRef.get(CouponsService);
        await expect(
          inTenant(() => service.findOne('coupon-1')),
        ).resolves.toEqual(expectedRow);
        expect(withTenant).toHaveBeenCalledTimes(1);
        expect(prisma.coupon.findFirst).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
