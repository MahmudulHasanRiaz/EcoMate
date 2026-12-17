import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { FinancialPeriodsService } from '../financial-periods.service';

/**
 * Dual-path write tests (packet18-B, 'financial-periods.writes').
 * Real flags + injected registry (key not yet in shipped
 * registry; coordinator registers it); fakes for Prisma/db.
 * Golden: packet18b (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'financial-periods.reads': { owner: 'd', description: 't', expiry: 't' },
  'financial-periods.writes': { owner: 'd', description: 't', expiry: 't' },
};
const makeFlags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'financial-periods.writes',
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const ROW = {
  tenantId: TENANT_ID,
  id: 'per-1',
  name: 'December 2026',
  startDate: new Date('2026-12-01T00:00:00.000Z'),
  endDate: new Date('2026-12-31T23:59:59.999Z'),
  isClosed: false,
  createdAt: new Date('2026-11-30T10:00:00.000Z'),
  updatedAt: new Date('2026-11-30T10:00:00.000Z'),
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
function makePrisma() {
  const tx = {
    financialPeriod: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue(ROW),
      update: jest.fn().mockResolvedValue(ROW),
    },
    journalEntry: { count: jest.fn().mockResolvedValue(1) },
  };
  return {
    financialPeriod: {
      findFirst: jest.fn().mockResolvedValue(ROW),
      findMany: jest.fn().mockResolvedValue([ROW]),
    },
    $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    tx,
  };
}
const dto = {
  name: 'December 2026',
  startDate: ROW.startDate,
  endDate: ROW.endDate,
};

describe('financial-periods.writes dual-path', () => {
  it('default off: create/close/open stay Prisma, db untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const svc = new FinancialPeriodsService(
      prisma as never,
      database as never,
      makeFlags({}) as never,
    );
    await inTenant(() => svc.create(dto as never));
    expect(prisma.$transaction).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flag on create: overlap check + INSERT one write tx, tenant-bound', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase((text) =>
      text.startsWith('INSERT') ? [ROW] : [],
    );
    const svc = new FinancialPeriodsService(
      prisma as never,
      database as never,
      enabled() as never,
    );
    const res = await inTenant(() => svc.create(dto as never));
    expect(res).toEqual(ROW);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
    expect(calls[0].text).toContain('p.tenant_id = $1');
    expect(calls[0].params?.[0]).toBe(TENANT_ID);
    expect(calls[1].text).toContain('INSERT INTO "FinancialPeriod"');
  });

  it('flag on create: overlap -> Conflict, no INSERT', async () => {
    const { database, calls } = makeDatabase(() => [{ id: 'x' }]);
    const svc = new FinancialPeriodsService(
      makePrisma() as never,
      database as never,
      enabled() as never,
    );
    await expect(inTenant(() => svc.create(dto as never))).rejects.toThrow(
      ConflictException,
    );
    expect(calls.some((c) => c.text.startsWith('INSERT'))).toBe(false);
  });

  it('flag on create: unique race 23505 -> coded P2002 (ensure* parity)', async () => {
    const { database } = makeDatabase((text) => {
      if (text.startsWith('INSERT'))
        throw Object.assign(new Error('dup'), { code: '23505' });
      return [];
    });
    const svc = new FinancialPeriodsService(
      makePrisma() as never,
      database as never,
      enabled() as never,
    );
    await expect(
      inTenant(() => svc.create(dto as never)),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('flag on close: missing -> NotFound; closed -> BadRequest; empty -> BadRequest', async () => {
    const missing = makeDatabase(() => []);
    const svc1 = new FinancialPeriodsService(
      makePrisma() as never,
      missing.database as never,
      enabled() as never,
    );
    await expect(inTenant(() => svc1.closePeriod('nope'))).rejects.toThrow(
      NotFoundException,
    );
    const closed = makeDatabase(() => [{ ...ROW, isClosed: true }]);
    const svc2 = new FinancialPeriodsService(
      makePrisma() as never,
      closed.database as never,
      enabled() as never,
    );
    await expect(inTenant(() => svc2.closePeriod('per-1'))).rejects.toThrow(
      'already closed',
    );
    const empty = makeDatabase((text) =>
      text.includes('count(*)') ? [{ cnt: '0' }] : [ROW],
    );
    const svc3 = new FinancialPeriodsService(
      makePrisma() as never,
      empty.database as never,
      enabled() as never,
    );
    await expect(inTenant(() => svc3.closePeriod('per-1'))).rejects.toThrow(
      BadRequestException,
    );
    expect(empty.calls.some((c) => c.text.startsWith('UPDATE'))).toBe(false);
  });

  it('flag on close/open: flip with updatedAt bump; open already-open -> BadRequest', async () => {
    const { database, calls } = makeDatabase((text) =>
      text.includes('count(*)')
        ? [{ cnt: '3' }]
        : text.startsWith('UPDATE')
          ? [{ ...ROW, isClosed: true }]
          : [ROW],
    );
    const svc = new FinancialPeriodsService(
      makePrisma() as never,
      database as never,
      enabled() as never,
    );
    const res = await inTenant(() => svc.closePeriod('per-1'));
    expect(res.isClosed).toBe(true);
    const update = calls.find((c) => c.text.startsWith('UPDATE'))!;
    expect(update.text).toContain('"updatedAt" = (now() AT TIME ZONE');
    expect(update.params).toEqual([TENANT_ID, 'per-1', true]);

    const open = makeDatabase(() => [ROW]);
    const svc2 = new FinancialPeriodsService(
      makePrisma() as never,
      open.database as never,
      enabled() as never,
    );
    await expect(inTenant(() => svc2.openPeriod('per-1'))).rejects.toThrow(
      'already open',
    );
  });

  it('flag on ensurePeriodCovering: covering read + create delegate to Drizzle', async () => {
    const prisma = makePrisma();
    let coveringCalls = 0;
    const { database } = makeDatabase((text) => {
      if (text.startsWith('INSERT')) return [ROW];
      coveringCalls++;
      return coveringCalls === 1 ? [] : [ROW];
    });
    const svc = new FinancialPeriodsService(
      prisma as never,
      database as never,
      enabled() as never,
    );
    const res = await inTenant(() =>
      svc.ensurePeriodCovering(new Date('2026-12-15T00:00:00.000Z')),
    );
    expect(res).toEqual(ROW);
    expect(prisma.financialPeriod.findFirst).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('enabled but unwired throws instead of Prisma fallback', async () => {
    const svc = new FinancialPeriodsService(
      makePrisma() as never,
      undefined,
      enabled() as never,
    );
    await expect(inTenant(() => svc.create(dto as never))).rejects.toThrow(
      'financial-periods.writes',
    );
  });
});
