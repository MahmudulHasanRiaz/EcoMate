import { NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CheckoutLeadsService } from '../checkout-leads.service';
import {
  mapCheckoutLeadDetailRow,
  mapCheckoutLeadListRow,
} from '../checkout-leads-drizzle.repository';

/**
 * Dual-path read tests (packet8 batch D, hr-leave pattern).
 * Selection goes through the closure-flag system only
 * ('checkout-leads.reads'); these tests build a real
 * ClosureFlagsService from env objects so the matrix below is
 * the production selection logic, not a stub.
 *
 * Scope under test: ONLY findAll/findOne/getSummary flip.
 * upsert/updateStatus/assign/bulk/convertToOrder stay on
 * Prisma even with the closure enabled — including their
 * internal lead load (private Prisma findOne), asserted below
 * for updateStatus/assign. PII columns (name/phone/email/
 * address/items/payload) pass through exactly; search terms
 * travel only as bound parameters, asserted absent from SQL.
 *
 * 'checkout-leads.reads' is NOT in the shipped registry yet —
 * its registry entry and env pass-throughs land in the
 * integration packet, which this batch must not touch. Every
 * test therefore passes an injected registry containing the
 * key; there is deliberately no real-shipped-registry test.
 * Fakes only for Prisma/DatabaseService: these prove flag
 * selection, SQL/parameter shape and row shape logic — they
 * are NOT golden/equivalence proof against a real DB
 * (DEC-22), which must pass on staging before the flag is
 * turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

const rawLeadRow = {
  tenantId: TENANT_ID,
  id: 'lead-1',
  displayId: 'LEAD-261217-0001',
  phone: '8801712345678',
  name: 'Test Customer',
  email: 'customer@example.com',
  address: { district: 'Dhaka', thana: 'Mirpur' },
  items: [{ productId: 'prod-1', price: 500, quantity: 2 }],
  payload: { attribution: { utmSource: 'facebook' } },
  paymentMethod: 'cash',
  status: 'PENDING',
  fingerprint: 'fp-1',
  ctxId: 'ctx-1',
  occurrences: 3,
  firstSeenAt: new Date('2026-12-17T04:00:00.000Z'),
  lastSeenAt: new Date('2026-12-17T05:00:00.000Z'),
  assignedToId: 'user-1',
  assignedById: 'user-2',
  assignedAt: new Date('2026-12-17T05:30:00.000Z'),
  convertedAt: null,
  convertedById: null,
  convertedOrderId: 'order-1',
  createdAt: new Date('2026-12-17T04:00:00.000Z'),
  updatedAt: new Date('2026-12-17T05:00:00.000Z'),
  assignedTo__id: 'user-1',
  assignedTo__firstName: 'Assigned',
  assignedTo__lastName: 'Staff',
  assignedBy__id: 'user-2',
  assignedBy__firstName: 'Assigner',
  assignedBy__lastName: 'Staff',
  convertedBy__id: null,
  convertedBy__firstName: null,
  convertedBy__lastName: null,
};

const SCALAR_KEYS = [
  'tenantId',
  'id',
  'displayId',
  'phone',
  'name',
  'email',
  'address',
  'items',
  'payload',
  'paymentMethod',
  'status',
  'fingerprint',
  'ctxId',
  'occurrences',
  'firstSeenAt',
  'lastSeenAt',
  'assignedToId',
  'assignedById',
  'assignedAt',
  'convertedAt',
  'convertedById',
  'convertedOrderId',
  'createdAt',
  'updatedAt',
];

function makePrisma() {
  return {
    checkoutLead: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-lead' }]),
      findFirst: jest.fn().mockResolvedValue({
        id: 'lead-1',
        status: 'PENDING',
        convertedOrderId: null,
      }),
      count: jest.fn().mockResolvedValue(41),
      update: jest.fn().mockResolvedValue({ id: 'lead-1' }),
      updateMany: jest.fn().mockResolvedValue({ count: 2 }),
    },
    order: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
  };
}

function makeDatabase(responses: Record<string, unknown>[][] = [[rawLeadRow]]) {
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

const REGISTERED = {
  'checkout-leads.reads': {
    owner: 'drizzle-migration',
    description:
      'Checkout leads module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the checkout-leads Prisma read path at L3.',
  },
  // packet18c: writes closure exists; stays disabled in these
  // reads tests, so write methods remain on Prisma here.
  'checkout-leads.writes': {
    owner: 'drizzle-migration',
    description: 'checkout-leads module writes closures served by Drizzle.',
    expiry: 'Remove with the Prisma write path at L3.',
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

function enabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'checkout-leads.reads',
  });
}

function makeService(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
): CheckoutLeadsService {
  return new CheckoutLeadsService(
    prisma as never,
    {} as never, // customersService
    {} as never, // trackingCapture
    {} as never, // trackingSettings
    {} as never, // customerAddressService
    {} as never, // salesChannelService
    {} as never, // ordersService
    undefined, // paymentJournal
    database as never,
    flags,
  );
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('Row mapping (exact Prisma shape, PII pinned, no widening)', () => {
  it('list row: scalars then assignedTo/convertedBy/convertedOrder', () => {
    const mapped = mapCheckoutLeadListRow(
      { ...rawLeadRow },
      {
        id: 'order-1',
        displayId: 'ORD-261217-0001',
      },
    );
    expect(Object.keys(mapped)).toEqual([
      ...SCALAR_KEYS,
      'assignedTo',
      'convertedBy',
      'convertedOrder',
    ]);
    expect(mapped.phone).toBe('8801712345678');
    expect(mapped.address).toEqual({ district: 'Dhaka', thana: 'Mirpur' });
    expect(mapped.items).toEqual([
      { productId: 'prod-1', price: 500, quantity: 2 },
    ]);
    expect(mapped.assignedTo).toEqual({
      id: 'user-1',
      firstName: 'Assigned',
      lastName: 'Staff',
    });
    // Null FK / cross-tenant join miss -> null, as Prisma include.
    expect(mapped.convertedBy).toBeNull();
    expect(mapped.convertedAt).toBeNull();
  });

  it('detail row: assignedBy between assignedTo and convertedBy; JSON null + date string normalised', () => {
    const mapped = mapCheckoutLeadDetailRow(
      {
        ...rawLeadRow,
        address: null,
        assignedAt: '2026-12-17T05:30:00.000Z',
      },
      null,
    );
    expect(Object.keys(mapped)).toEqual([
      ...SCALAR_KEYS,
      'assignedTo',
      'assignedBy',
      'convertedBy',
      'convertedOrder',
    ]);
    expect(mapped.address).toBeNull();
    expect(mapped.assignedAt).toEqual(new Date('2026-12-17T05:30:00.000Z'));
    expect(mapped.convertedOrder).toBeNull();
  });
});

describe('CheckoutLeadsService closure-flag read selection', () => {
  it('default off: reads stay on Prisma, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, makeFlags({}));

    const list = await service.findAll({ status: 'PENDING' });
    expect(prisma.checkoutLead.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { status: 'PENDING' } }),
    );
    expect(list.meta).toEqual({
      total: 41,
      page: 1,
      perPage: 20,
      totalPages: 3,
    });

    await expect(service.findOne('lead-1')).resolves.toMatchObject({
      id: 'lead-1',
      convertedOrder: null,
    });
    expect(prisma.checkoutLead.findFirst).toHaveBeenCalled();

    prisma.checkoutLead.count.mockResolvedValue(2);
    await expect(service.getSummary()).resolves.toEqual({
      pending: 2,
      converted: 2,
      superseded: 2,
      dismissed: 2,
      notConverted: 2,
      deleted: 2,
      total: 10,
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('master off / cohort mismatch: closure entry alone never enables Drizzle', async () => {
    for (const env of [
      { DRIZZLE_CLOSURES: 'checkout-leads.reads' },
      {
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'checkout-leads.reads',
        DRIZZLE_CLOSURE_CHECKOUT_LEADS_READS_TENANTS: OTHER_TENANT_ID,
      },
    ]) {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase();
      const service = makeService(prisma, database, makeFlags(env));
      await inTenant(() => service.findAll({}));
      expect(prisma.checkoutLead.findMany).toHaveBeenCalled();
      expect(withTenant).not.toHaveBeenCalled();
    }
  });

  it('enabled findAll: tenant-scoped pure SQL, escaped search bound only, joins, meta, convertedOrder', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [rawLeadRow],
      [{ total: '41' }],
      [{ id: 'order-1', displayId: 'ORD-261217-0001' }],
    ]);
    const service = makeService(prisma, database, enabledFlags());

    const result = await inTenant(() =>
      service.findAll({
        page: 2,
        perPage: 20,
        search: '01712345678',
        status: 'PENDING',
        assignedToId: 'unassigned',
        sort: 'name',
        order: 'asc',
      }),
    );

    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "CheckoutLead" l');
    expect(sql).toContain('l.tenant_id AS "tenantId"');
    expect(sql).toContain(`(l."lastSeenAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain(
      'LEFT JOIN "User" at ON at.id = l."assignedToId" AND at.tenant_id = $1',
    );
    expect(sql).toContain(
      'LEFT JOIN "User" cb ON cb.id = l."convertedById" AND cb.tenant_id = $1',
    );
    expect(sql).toContain('WHERE l.tenant_id = $1 AND (');
    expect(sql).toContain("l.name ILIKE $2 ESCAPE '\\'");
    expect(sql).toContain("l.phone LIKE $3 ESCAPE '\\'");
    expect(sql).toContain("l.email ILIKE $4 ESCAPE '\\'");
    expect(sql).toContain('l.status = $5');
    expect(sql).toContain('l."assignedToId" IS NULL');
    expect(sql).toContain('ORDER BY l.name ASC NULLS LAST, l.id ASC');
    expect(sql).toContain('LIMIT $6 OFFSET $7');
    // PII search term never interpolated into SQL text.
    expect(sql).not.toContain('01712345678');
    expect(sql).not.toContain('8801712345678');
    // Phone term service-normalised (017... -> +88017...), name/email raw.
    expect(params).toEqual([
      TENANT_ID,
      '%01712345678%',
      '%+8801712345678%',
      '%01712345678%',
      'PENDING',
      20,
      20,
    ]);

    const [countSql, countParams] = query.mock.calls[1];
    expect(countSql).toContain(
      'SELECT count(*)::text AS total FROM "CheckoutLead" l',
    );
    expect(countSql).not.toContain('JOIN');
    expect(countParams).toEqual(params.slice(0, 5));

    const [orderSql, orderParams] = query.mock.calls[2];
    expect(orderSql).toContain('FROM "Order" o');
    expect(orderSql).toContain('o.tenant_id = $1 AND o.id = ANY($2::text[])');
    expect(orderParams).toEqual([TENANT_ID, ['order-1']]);

    expect(result.meta).toEqual({
      total: 41,
      page: 2,
      perPage: 20,
      totalPages: 3,
    });
    expect(result.data[0].convertedOrder).toEqual({
      id: 'order-1',
      displayId: 'ORD-261217-0001',
    });
    expect(result.data[0].phone).toBe('8801712345678');
    expect(prisma.checkoutLead.findMany).not.toHaveBeenCalled();
  });

  it('enabled findAll defaults: lastSeenAt desc, status all = no filter, LIKE wildcards escaped', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([
      [{ ...rawLeadRow, convertedOrderId: null }],
      [{ total: '1' }],
    ]);
    const service = makeService(prisma, database, enabledFlags());

    const result = await inTenant(() =>
      service.findAll({ search: 'a%b_c\\d', status: 'all' }),
    );
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain(
      'ORDER BY l."lastSeenAt" DESC NULLS FIRST, l.id DESC',
    );
    expect(sql).not.toContain('l.status =');
    expect(params).toEqual([
      TENANT_ID,
      '%a\\%b\\_c\\\\d%',
      '%a\\%b\\_c\\\\d%',
      '%a\\%b\\_c\\\\d%',
      20,
      0,
    ]);
    // No convertedOrderId on page -> no order lookup query.
    expect(query).toHaveBeenCalledTimes(2);
    expect(result.data[0].convertedOrder).toBeNull();
  });

  it('enabled findOne: detail shape + convertedOrder; absent row is exact 404', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([
      [rawLeadRow],
      [{ id: 'order-1', displayId: 'ORD-261217-0001' }],
    ]);
    const service = makeService(prisma, database, enabledFlags());

    const lead = await inTenant(() => service.findOne('lead-1'));
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain(
      'LEFT JOIN "User" ab ON ab.id = l."assignedById" AND ab.tenant_id = $1',
    );
    expect(sql).toContain('WHERE l.tenant_id = $1 AND l.id = $2');
    expect(params).toEqual([TENANT_ID, 'lead-1']);
    expect(lead.assignedBy).toEqual({
      id: 'user-2',
      firstName: 'Assigner',
      lastName: 'Staff',
    });
    expect(lead.convertedOrder).toEqual({
      id: 'order-1',
      displayId: 'ORD-261217-0001',
    });
    expect(prisma.checkoutLead.findFirst).not.toHaveBeenCalled();

    const missing = makeDatabase([[]]);
    const missingService = makeService(
      prisma,
      missing.database,
      enabledFlags(),
    );
    await expect(
      inTenant(() => missingService.findOne('nope')),
    ).rejects.toThrow(new NotFoundException('Checkout lead not found'));
  });

  it('enabled getSummary: one GROUP BY, alias + total exact, missing buckets 0', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([
      [
        { status: 'PENDING', total: '5' },
        { status: 'CONVERTED', total: '2' },
        { status: 'NOT_CONVERTED', total: '1' },
      ],
    ]);
    const service = makeService(prisma, database, enabledFlags());

    await expect(inTenant(() => service.getSummary())).resolves.toEqual({
      pending: 5,
      converted: 2,
      superseded: 0,
      dismissed: 1,
      notConverted: 1,
      deleted: 0,
      total: 8,
    });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain(
      'WHERE l.tenant_id = $1 AND l.status = ANY($2::text[])',
    );
    expect(sql).toContain('GROUP BY l.status');
    expect(params).toEqual([
      TENANT_ID,
      ['PENDING', 'CONVERTED', 'SUPERSEDED', 'NOT_CONVERTED', 'DELETED'],
    ]);
    expect(prisma.checkoutLead.count).not.toHaveBeenCalled();
  });

  it('writes stay Prisma pinned with closure enabled (updateStatus/assign internal load)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, enabledFlags());

    await inTenant(() => service.updateStatus('lead-1', 'NOT_CONVERTED'));
    await inTenant(() => service.assign('lead-1', 'user-9', 'user-2'));
    expect(prisma.checkoutLead.findFirst).toHaveBeenCalledTimes(2);
    expect(prisma.checkoutLead.update).toHaveBeenCalledTimes(2);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService unwired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma, undefined, enabledFlags());
    await expect(inTenant(() => service.findAll({}))).rejects.toThrow(
      'checkout-leads.reads',
    );
    expect(prisma.checkoutLead.findMany).not.toHaveBeenCalled();
  });

  it('unknown sort/order throws before any query (Prisma validation corner)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, enabledFlags());
    await expect(
      inTenant(() => service.findAll({ sort: 'name; DROP TABLE' })),
    ).rejects.toThrow('Unknown checkout-lead sort field');
    await expect(
      inTenant(() => service.findAll({ order: 'sideways' })),
    ).rejects.toThrow('Unknown checkout-lead sort order');
    expect(withTenant).not.toHaveBeenCalled();
  });
});
