import { ConflictException, NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { DepartmentsService } from '../departments.service';

/**
 * Dual-path write tests (packet18a, 'departments.writes'). Real
 * flags + injected registry; fakes for Prisma/db. Golden embedded
 * PG proof: packet18a (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'departments.reads': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'departments.writes': { owner: 'drizzle-migration', description: 't', expiry: 't' },
};
const rawRow = {
  tenantId: TENANT_ID, id: 'dep-1', name: 'Sales', slug: 'sales',
  description: null, isActive: true,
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
  DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'departments.writes',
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
  const readTenantPipelined = jest.fn(
    async (_t: string, q: { text: string; params?: unknown[] }) =>
      query(q.text, q.params),
  );
  return {
    database: { withTenant, readTenantPipelined },
    withTenant,
    readTenantPipelined,
    calls,
    options,
  };
}
function makePrisma() {
  return {
    department: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue(rawRow),
      update: jest.fn().mockResolvedValue(rawRow),
      delete: jest.fn().mockResolvedValue(rawRow),
    },
    employee: { count: jest.fn().mockResolvedValue(0) },
  };
}
const makeService = (prisma: unknown, database: unknown, flags: ClosureFlagsService) =>
  new DepartmentsService(prisma as never, database as never, flags);
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
/** name-dup empty; existence hit; employee count 0; writes return row. */
const happy: Handler = (text) =>
  text.includes('"Employee"')
    ? [{ total: '0' }]
    : text.includes('d.name =')
      ? []
      : [rawRow];

describe('DepartmentsService writes closure', () => {
  it('default off: create/update/remove stay Prisma, db untouched', async () => {
    const prisma = makePrisma();
    prisma.department.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValue(rawRow);
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeService(prisma, database, makeFlags({}));
    await inTenant(() => svc.create({ name: 'Sales' }));
    await inTenant(() => svc.update('dep-1', { name: 'Sales 2' }));
    await expect(inTenant(() => svc.remove('dep-1'))).resolves.toEqual({
      message: 'Deleted',
    });
    expect(prisma.department.create).toHaveBeenCalledTimes(1);
    expect(prisma.department.delete).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled create: name check + INSERT AS d one tx, slugified, tenant $1', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase(happy);
    const svc = makeService(prisma, database, enabled());
    const created = await inTenant(() => svc.create({ name: 'Human Resources' }));
    expect(created.slug).toBe('sales'); // fake RETURNING row
    expect(options[0]).toEqual({ accessMode: 'read-write', operationClass: 'write' });
    const insert = calls.find((c) => c.text.startsWith('INSERT'));
    expect(insert?.text).toContain('INSERT INTO "Department" AS d');
    expect(insert?.params?.[0]).toBe(TENANT_ID);
    expect(insert?.params?.[3]).toBe('human-resources');
    expect(prisma.department.create).not.toHaveBeenCalled();
  });

  it('enabled create/update duplicate name -> Conflict; missing update/remove -> NotFound', async () => {
    const dup = makeDatabase((text) =>
      text.includes('d.name =') ? [{ id: 'dep-9' }] : [rawRow],
    );
    const svc = makeService(makePrisma(), dup.database, enabled());
    await expect(inTenant(() => svc.create({ name: 'Sales' }))).rejects.toBeInstanceOf(
      ConflictException,
    );
    const missing = makeDatabase(() => []);
    const svc2 = makeService(makePrisma(), missing.database, enabled());
    await expect(inTenant(() => svc2.update('nope', { name: 'x' }))).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(inTenant(() => svc2.remove('nope'))).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('enabled remove: employee guard Conflict, no DELETE', async () => {
    const { database, calls } = makeDatabase((text) =>
      text.includes('"Employee"') ? [{ total: '2' }] : [rawRow],
    );
    const svc = makeService(makePrisma(), database, enabled());
    await expect(inTenant(() => svc.remove('dep-1'))).rejects.toThrow(
      'Department is assigned to employees',
    );
    expect(calls.some((c) => c.text.startsWith('DELETE'))).toBe(false);
  });

  it('23505 race -> Conflict (P2002 mapped); delete 23503 -> P2003 raw', async () => {
    const race = makeDatabase((text) => {
      if (text.startsWith('INSERT'))
        throw Object.assign(new Error('x'), { code: '23505' });
      return [];
    });
    const svc = makeService(makePrisma(), race.database, enabled());
    await expect(inTenant(() => svc.create({ name: 'Sales' }))).rejects.toBeInstanceOf(
      ConflictException,
    );
    const fk = makeDatabase((text) => {
      if (text.startsWith('DELETE'))
        throw Object.assign(new Error('x'), { code: '23503' });
      return text.includes('"Employee"') ? [{ total: '0' }] : [rawRow];
    });
    const svc2 = makeService(makePrisma(), fk.database, enabled());
    await expect(inTenant(() => svc2.remove('dep-1'))).rejects.toMatchObject({
      code: 'P2003',
    });
  });
});
