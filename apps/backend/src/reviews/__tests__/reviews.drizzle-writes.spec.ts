import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ReviewsService } from '../reviews.service';

/**
 * Dual-path write tests (packet17-D, 'reviews.writes'). Real flags
 * + injected registry; fakes for Prisma/db. Bridge notify is
 * PINNED in the service (after approve, before remove delete).
 * Golden: packet17d (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'reviews.reads': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'reviews.writes': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};
const rawRow = {
  tenantId: TENANT_ID,
  id: 'rev-1',
  productId: 'prod-1',
  customerName: 'Karim',
  rating: 5,
  text: 'ভালো',
  mobile: '01712345678',
  approved: false,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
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
    DRIZZLE_CLOSURES: 'reviews.writes',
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
    product: { findFirst: jest.fn().mockResolvedValue({ id: 'prod-1' }) },
    review: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue(rawRow),
      update: jest.fn().mockResolvedValue({ ...rawRow, approved: true }),
      delete: jest.fn().mockResolvedValue(rawRow),
    },
  };
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
/** product hit, duplicate empty, exists hit, writes return row. */
const happy: Handler = (text) =>
  text.includes('FROM "Product"')
    ? [{ id: 'prod-1' }]
    : text.startsWith(
          'SELECT r.id FROM "reviews" r WHERE r.tenant_id = $1 AND r."productId"',
        )
      ? []
      : text.startsWith('SELECT r.id FROM')
        ? [{ id: 'rev-1' }]
        : [rawRow];
const dto = {
  productId: 'prod-1',
  customerName: 'Karim',
  rating: 5,
  mobile: '01712345678',
};

describe('ReviewsService writes closure', () => {
  it('default off: create/approve/remove stay Prisma, db untouched', async () => {
    const prisma = makePrisma();
    prisma.review.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValue(rawRow);
    const { database, withTenant } = makeDatabase(happy);
    const svc = new ReviewsService(
      prisma as never,
      undefined,
      database as never,
      makeFlags({}),
    );
    await inTenant(() => svc.create(dto));
    await inTenant(() => svc.approve('rev-1'));
    await inTenant(() => svc.remove('rev-1'));
    expect(prisma.review.create).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled create: product + duplicate checks + INSERT AS r one tx', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase(happy);
    const svc = new ReviewsService(
      prisma as never,
      undefined,
      database as never,
      enabled(),
    );
    await expect(inTenant(() => svc.create(dto))).resolves.toEqual(rawRow);
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
    const dup = calls.find((c) => c.text.includes('r.mobile = $3 OR'));
    expect(dup?.params).toEqual([
      TENANT_ID,
      'prod-1',
      '+8801712345678',
      'Karim',
    ]);
    const insert = calls.find((c) => c.text.startsWith('INSERT'));
    expect(insert?.text).toContain('INSERT INTO "reviews" AS r');
    expect(insert?.params?.[0]).toBe(TENANT_ID);
    expect(prisma.review.create).not.toHaveBeenCalled();
  });

  it('enabled create: missing product 404, duplicate 400, validation before selection', async () => {
    const noProduct = makeDatabase(() => []);
    const svc = new ReviewsService(
      makePrisma() as never,
      undefined,
      noProduct.database as never,
      enabled(),
    );
    await expect(inTenant(() => svc.create(dto))).rejects.toThrow(
      'Product not found',
    );
    const dup = makeDatabase((text) =>
      text.includes('FROM "Product"') ? [{ id: 'prod-1' }] : [{ id: 'rev-9' }],
    );
    const svc2 = new ReviewsService(
      makePrisma() as never,
      undefined,
      dup.database as never,
      enabled(),
    );
    await expect(inTenant(() => svc2.create(dto))).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(dup.calls.some((c) => c.text.startsWith('INSERT'))).toBe(false);
    await expect(
      inTenant(() => svc2.create({ ...dto, rating: 9 })),
    ).rejects.toThrow('Rating must be between 1 and 5');
  });

  it('enabled approve/remove: UPDATE/DELETE AS r; missing approve 404, remove 404 before delete', async () => {
    const { database, calls } = makeDatabase(happy);
    const svc = new ReviewsService(
      makePrisma() as never,
      undefined,
      database as never,
      enabled(),
    );
    await inTenant(() => svc.approve('rev-1'));
    expect(calls.find((c) => c.text.startsWith('UPDATE'))?.text).toContain(
      'UPDATE "reviews" AS r SET approved = true',
    );
    await inTenant(() => svc.remove('rev-1'));
    expect(
      calls.some((c) => c.text.startsWith('DELETE FROM "reviews" AS r')),
    ).toBe(true);

    const missing = makeDatabase(() => []);
    const svc2 = new ReviewsService(
      makePrisma() as never,
      undefined,
      missing.database as never,
      enabled(),
    );
    await expect(inTenant(() => svc2.approve('nope'))).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(inTenant(() => svc2.remove('nope'))).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(missing.calls.some((c) => c.text.startsWith('DELETE'))).toBe(false);
  });
});
