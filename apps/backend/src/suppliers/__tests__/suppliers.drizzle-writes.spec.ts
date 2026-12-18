import { ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { SuppliersService } from '../suppliers.service';

/**
 * Dual-path write tests (packet17-D, 'suppliers.writes' CRUD only).
 * createPayment is MONEY and PINNED on Prisma even with the flag
 * on — asserted below. Money columns are never SET by the write
 * repo. Golden: packet17d (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'suppliers.reads': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'suppliers.writes': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};
const rawRow = {
  tenantId: TENANT_ID,
  id: 'sup-1',
  name: 'Dhaka Textiles',
  slug: 'dhaka-textiles',
  contactPerson: null,
  email: null,
  phone: null,
  address: null,
  city: null,
  country: 'Bangladesh',
  taxId: null,
  paymentTerms: null,
  notes: null,
  isActive: true,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
  totalPurchases: '0.00',
  totalPaid: '0.00',
  balance: '0.00',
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
    DRIZZLE_CLOSURES: 'suppliers.writes',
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
    supplier: {
      findFirst: jest.fn().mockResolvedValue({
        ...rawRow,
        balance: new Prisma.Decimal(1000),
        _count: { purchases: 0 },
        payments: [],
      }),
      create: jest.fn().mockResolvedValue(rawRow),
      update: jest.fn().mockResolvedValue(rawRow),
      delete: jest.fn().mockResolvedValue(rawRow),
    },
    $transaction: jest.fn(),
  };
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
const happy: Handler = (text) =>
  text.includes('count(*)')
    ? [{ count: 0 }]
    : text.startsWith('SELECT s.id FROM')
      ? text.includes('s.slug')
        ? []
        : [{ id: 'sup-1' }]
      : [rawRow];
const makeSvc = (
  prisma: unknown,
  database: unknown,
  flags: ClosureFlagsService,
) => new SuppliersService(prisma as never, undefined, database as never, flags);

describe('SuppliersService writes closure', () => {
  it('default off: CRUD stays Prisma, db untouched', async () => {
    const prisma = makePrisma();
    prisma.supplier.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ ...rawRow, _count: { purchases: 0 }, payments: [] });
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeSvc(prisma, database, makeFlags({}));
    await inTenant(() =>
      svc.create({ name: 'Dhaka Textiles', slug: 'dhaka-textiles' }),
    );
    await inTenant(() => svc.update('sup-1', { city: 'Dhaka' }));
    await inTenant(() => svc.remove('sup-1'));
    expect(prisma.supplier.create).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled create: INSERT AS s, money columns never written, Decimals mapped', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase(happy);
    const svc = makeSvc(prisma, database, enabled());
    const result = await inTenant(() =>
      svc.create({ name: 'Dhaka Textiles', slug: 'dhaka-textiles' }),
    );
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
    expect(result.balance).toBeInstanceOf(Prisma.Decimal);
    expect(result.balance.toString()).toBe('0');
    const insert = calls.find((c) => c.text.startsWith('INSERT'));
    expect(insert?.text).toContain('INSERT INTO "Supplier" AS s');
    const insertCols = insert?.text.split('VALUES')[0] ?? '';
    expect(insertCols).not.toContain('totalPurchases');
    expect(insertCols).not.toContain('balance');
    expect(insert?.params?.[0]).toBe(TENANT_ID);
    expect(prisma.supplier.create).not.toHaveBeenCalled();
  });

  it('enabled update/remove: slug conflict, purchase guard, missing -> NotFound', async () => {
    const { database, calls } = makeDatabase(happy);
    const svc = makeSvc(makePrisma(), database, enabled());
    await inTenant(() => svc.update('sup-1', { city: 'Dhaka' }));
    const upd = calls.find((c) => c.text.startsWith('UPDATE'));
    expect(upd?.text).toContain('UPDATE "Supplier" AS s SET city = $3');
    expect(upd?.text.split('RETURNING')[0]).not.toContain('balance');
    await inTenant(() => svc.remove('sup-1'));
    expect(
      calls.some((c) => c.text.startsWith('DELETE FROM "Supplier" AS s')),
    ).toBe(true);

    const blocked = makeDatabase((text) =>
      text.includes('count(*)') ? [{ count: 3 }] : [{ id: 'sup-1' }],
    );
    const svc2 = makeSvc(makePrisma(), blocked.database, enabled());
    await expect(inTenant(() => svc2.remove('sup-1'))).rejects.toThrow(
      'Cannot delete supplier with 3 associated purchase(s)',
    );
    expect(blocked.calls.some((c) => c.text.startsWith('DELETE'))).toBe(false);

    const missing = makeDatabase(() => []);
    const svc3 = makeSvc(makePrisma(), missing.database, enabled());
    await expect(
      inTenant(() => svc3.update('nope', { city: 'x' })),
    ).rejects.toBeInstanceOf(NotFoundException);
    const dup = makeDatabase(() => [{ id: 'sup-9' }]);
    const svc4 = makeSvc(makePrisma(), dup.database, enabled());
    await expect(
      inTenant(() => svc4.create({ name: 'X', slug: 'dhaka-textiles' })),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('PINNED: createPayment stays Prisma with writes flag ON (money)', async () => {
    const prisma = makePrisma();
    // Over-balance payment proves the Prisma path ran (conflict from
    // the service check) and no Drizzle tx was opened.
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeSvc(prisma, database, enabled());
    await expect(
      inTenant(() => svc.createPayment('sup-1', { amount: 5000 })),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.supplier.findFirst).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('23503 on delete (payments FK) -> P2003 raw parity', async () => {
    const fk = makeDatabase((text) => {
      if (text.startsWith('DELETE'))
        throw Object.assign(new Error('fk'), { code: '23503' });
      return text.includes('count(*)') ? [{ count: 0 }] : [{ id: 'sup-1' }];
    });
    const svc = makeSvc(makePrisma(), fk.database, enabled());
    await expect(inTenant(() => svc.remove('sup-1'))).rejects.toMatchObject({
      code: 'P2003',
    });
  });
});
