import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CheckoutLeadsService } from '../checkout-leads.service';

/**
 * Dual-path write tests (packet18c, 'checkout-leads.writes').
 * convertToOrder + lead create/counter stay PINNED Prisma.
 * PII synthetic. Golden: packet18c (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'checkout-leads.reads': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'checkout-leads.writes': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'checkout-leads.lead-create': { owner: 'drizzle-migration', description: 'packet30e proposed (not enabled here)', expiry: 't' },
  'checkout-leads.convert': { owner: 'drizzle-migration', description: 't', expiry: 't' },
};
const leadRow = {
  tenantId: TENANT_ID, id: 'lead-1', displayId: 'LEAD-1',
  phone: '+8801700000000', name: 'Test', email: 't@example.com',
  address: null, items: null, payload: null, paymentMethod: null,
  status: 'PENDING', fingerprint: 'fp-1', ctxId: null, occurrences: 1,
  firstSeenAt: new Date('2026-12-01T10:00:00Z'),
  lastSeenAt: new Date('2026-12-01T10:00:00Z'),
  assignedToId: null, assignedById: null, assignedAt: null,
  convertedAt: null, convertedById: null, convertedOrderId: null,
  createdAt: new Date('2026-12-01T10:00:00Z'),
  updatedAt: new Date('2026-12-01T10:00:00Z'),
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv, registry: REGISTRY as never,
    auditLog: () => {}, warnLog: () => {},
  });
}
const enabled = () => makeFlags({
  DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'checkout-leads.writes',
});
type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params }); return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never, opts?: unknown) => {
    options.push(opts);
    return (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query });
  });
  return { database: { withTenant }, withTenant, calls, options };
}
function makePrisma() {
  return {
    checkoutLead: {
      findFirst: jest.fn().mockResolvedValue(leadRow),
      update: jest.fn().mockResolvedValue(leadRow),
      updateMany: jest.fn().mockResolvedValue({ count: 2 }),
      create: jest.fn().mockResolvedValue({ ...leadRow, phone: null }),
    },
    order: { findFirst: jest.fn().mockResolvedValue(null) },
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ orderCounter: { upsert: jest.fn().mockResolvedValue({ seq: 1 }) } })),
  };
}
function makeService(prisma: unknown, database: unknown, flags: ClosureFlagsService) {
  return new CheckoutLeadsService(
    prisma as never, {} as never, {} as never, {} as never, {} as never,
    {} as never, {} as never, undefined, database as never, flags,
  );
}
const inTenant = <T,>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
const happy: Handler = (text) =>
  text.startsWith('SELECT l.status') ? [{ status: 'PENDING' }]
    : text.startsWith('SELECT l.id, l.payload')
      ? [{ id: 'lead-1', payload: { prior: 1 } }]
      : text.startsWith('SELECT') ? [{ id: 'lead-1' }]
        : [leadRow];

describe('checkout-leads.writes closure', () => {
  it('default off: updateStatus/assign/bulk stay Prisma, db untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeService(prisma, database, makeFlags({}));
    await inTenant(async () => {
      await svc.updateStatus('lead-1', 'CONTACTED');
      await svc.assign('lead-1', 'user-1', 'admin-1');
      await expect(svc.bulkAssign(['lead-1'], 'user-1', 'admin-1'))
        .resolves.toEqual({ message: '2 leads assigned' });
      await expect(svc.bulkStatus(['lead-1'], 'CONTACTED'))
        .resolves.toEqual({ message: '2 leads updated to CONTACTED' });
    });
    expect(prisma.checkoutLead.update).toHaveBeenCalledTimes(2);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled updateStatus/assign: guard legs + UPDATE AS l tenant-first', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase(happy);
    const svc = makeService(prisma, database, enabled());
    await inTenant(() => svc.updateStatus('lead-1', 'CONVERTED', 'admin-1'));
    await inTenant(() => svc.assign('lead-1', 'user-1', 'admin-1'));
    const updates = calls.filter((c) => c.text.startsWith('UPDATE'));
    expect(updates[0].text).toContain('UPDATE "CheckoutLead" AS l');
    expect(updates[0].text).toContain('"convertedAt"');
    expect(updates[0].params).toEqual([TENANT_ID, 'lead-1', 'CONVERTED', 'admin-1']);
    expect(updates[1].params).toEqual([TENANT_ID, 'lead-1', 'user-1', 'admin-1']);
    expect(options).toContainEqual({ accessMode: 'read-write', operationClass: 'write' });
    expect(prisma.checkoutLead.update).not.toHaveBeenCalled();
  });

  it('enabled converted guard / missing -> BadRequest/NotFound, no UPDATE', async () => {
    const converted = makeDatabase(() => [{ status: 'CONVERTED' }]);
    const svc = makeService(makePrisma(), converted.database, enabled());
    await expect(inTenant(() => svc.updateStatus('lead-1', 'PENDING')))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(converted.calls.some((c) => c.text.startsWith('UPDATE'))).toBe(false);
    const missing = makeDatabase(() => []);
    const svc2 = makeService(makePrisma(), missing.database, enabled());
    await expect(inTenant(() => svc2.assign('nope', null, 'admin-1')))
      .rejects.toBeInstanceOf(NotFoundException);
  });

  it('enabled bulk counts via RETURNING; converted excluded in bulkStatus SQL', async () => {
    const { database, calls } = makeDatabase(() => [{ id: 'a' }, { id: 'b' }]);
    const svc = makeService(makePrisma(), database, enabled());
    await expect(inTenant(() => svc.bulkAssign(['a', 'b'], null, 'admin-1')))
      .resolves.toEqual({ message: '2 leads assigned' });
    await expect(inTenant(() => svc.bulkStatus(['a', 'b'], 'DISMISSED')))
      .resolves.toEqual({ message: '2 leads updated to DISMISSED' });
    expect(calls[0].text).toContain('ANY($2::text[])');
    expect(calls[0].params?.[0]).toBe(TENANT_ID);
    expect(calls[1].text).toContain('l.status <> $4');
    expect(calls[1].params).toEqual([TENANT_ID, ['a', 'b'], 'DISMISSED', 'CONVERTED']);
  });

  it('enabled fingerprint hit: merge + occurrences increment; miss -> pinned Prisma create', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase(happy);
    const svc = makeService(prisma, database, enabled());
    const out = await inTenant(() => svc.upsert({
      fingerprint: 'fp-1', name: 'Test 2', payload: { fresh: 2 },
    }));
    expect(out).toMatchObject({ id: 'lead-1' });
    const upd = calls.find((c) => c.text.startsWith('UPDATE'));
    expect(upd?.text).toContain('occurrences = occurrences + 1');
    expect(upd?.text).toContain('::jsonb');
    expect(upd?.params).toContain(JSON.stringify({ prior: 1, fresh: 2 }));
    expect(prisma.checkoutLead.create).not.toHaveBeenCalled();

    const miss = makeDatabase(() => []);
    const svc2 = makeService(prisma, miss.database, enabled());
    await inTenant(() => svc2.upsert({ fingerprint: 'fp-new' }));
    expect(prisma.checkoutLead.create).toHaveBeenCalledTimes(1);
    expect(prisma.$transaction).toHaveBeenCalled(); // counter pinned
  });

  it('assign FK race 23503 -> P2003 raw', async () => {
    const race = makeDatabase((text) => {
      if (text.startsWith('UPDATE'))
        throw Object.assign(new Error('x'), { code: '23503' });
      return [{ id: 'lead-1' }];
    });
    const svc = makeService(makePrisma(), race.database, enabled());
    await expect(inTenant(() => svc.assign('lead-1', 'ghost', 'admin-1')))
      .rejects.toMatchObject({ code: 'P2003' });
  });
});
