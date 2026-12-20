import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { AccessPresetsService } from '../access-presets.service';
/** packet17-E 'access-presets.writes': fakes only; golden = real-DB proof. */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
function makeFlags(key: string, on: boolean): ClosureFlagsService {
  return new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: key }
      : {}) as NodeJS.ProcessEnv,
    registry: {
      [key]: {
        owner: 'drizzle-migration',
        description: 'test',
        expiry: 'test',
      },
    },
    auditLog: () => {},
    warnLog: () => {},
  });
}
type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(
    async (
      _t: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      opts?: unknown,
    ) => {
      options.push(opts);
      return fn({ query });
    },
  );
  const readTenantPipelined = jest.fn(async () => []);
  return { database: { withTenant, readTenantPipelined }, withTenant, readTenantPipelined, calls, options };
}
function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}
const WRITE_OPTS = { accessMode: 'read-write', operationClass: 'write' };

const row = {
  tenantId: TENANT_ID,
  id: 'preset-1',
  name: 'Manager',
  description: null,
  permissions: ['orders.view'],
  isSystem: false,
  createdAt: new Date(),
  updatedAt: new Date(),
};
const happy: Handler = (text) => {
  if (text.includes('ap.name = $2')) return [];
  if (text.startsWith('SELECT ap.tenant_id')) return [row];
  if (text.includes('count(*)')) return [{ count: 0 }];
  return [row];
};
function makePrisma() {
  return {
    accessPreset: {
      create: jest.fn().mockResolvedValue(row),
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue(row),
      delete: jest.fn().mockResolvedValue(row),
    },
    employee: { count: jest.fn().mockResolvedValue(0) },
  };
}
const permissions = { assertKnownKeys: jest.fn() };
describe('access-presets.writes', () => {
  it('default off: Prisma, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(happy);
    const svc = new AccessPresetsService(
      prisma as never,
      permissions as never,
      database as never,
      makeFlags('access-presets.writes', false),
    );
    await inTenant(() =>
      svc.create({ name: 'Manager', permissions: ['orders.view'] }),
    );
    expect(prisma.accessPreset.create).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });
  it('enabled: create/update/remove, permissions array bound verbatim, validate called', async () => {
    permissions.assertKnownKeys.mockClear();
    const { database, calls, options } = makeDatabase(happy);
    const svc = new AccessPresetsService(
      makePrisma() as never,
      permissions as never,
      database as never,
      makeFlags('access-presets.writes', true),
    );
    await inTenant(() =>
      svc.create({ name: 'Manager', permissions: ['orders.view'] }),
    );
    const insert = calls.find((c) =>
      c.text.includes('INSERT INTO "AccessPreset" AS ap'),
    )!;
    expect(insert.params?.[0]).toBe(TENANT_ID);
    expect(insert.params).toContainEqual(['orders.view']);
    await inTenant(() => svc.update('preset-1', { description: 'd' }));
    await expect(inTenant(() => svc.remove('preset-1'))).resolves.toEqual({
      message: 'Deleted',
    });
    expect(permissions.assertKnownKeys).toHaveBeenCalledTimes(1);
    expect(options).toEqual(Array(3).fill(WRITE_OPTS));
  });
  it('system preset forbidden; assigned preset conflict; missing -> 404', async () => {
    const systemRow = { ...row, isSystem: true, name: 'Owner' };
    const sys = makeDatabase((t) =>
      t.includes('ap.name = $2') ? [] : [systemRow],
    );
    const svc = new AccessPresetsService(
      makePrisma() as never,
      permissions as never,
      sys.database as never,
      makeFlags('access-presets.writes', true),
    );
    await expect(
      inTenant(() => svc.update('preset-1', { name: 'X' })),
    ).rejects.toThrow('built-in preset and cannot be edited');
    await expect(inTenant(() => svc.remove('preset-1'))).rejects.toThrow(
      'built-in preset and cannot be deleted',
    );
    const assigned = makeDatabase((t) =>
      t.includes('count(*)') ? [{ count: 1 }] : [row],
    );
    const svc2 = new AccessPresetsService(
      makePrisma() as never,
      permissions as never,
      assigned.database as never,
      makeFlags('access-presets.writes', true),
    );
    await expect(inTenant(() => svc2.remove('preset-1'))).rejects.toThrow(
      'Cannot delete preset assigned to employees',
    );
    const missing = makeDatabase(() => []);
    const svc3 = new AccessPresetsService(
      makePrisma() as never,
      permissions as never,
      missing.database as never,
      makeFlags('access-presets.writes', true),
    );
    await expect(inTenant(() => svc3.remove('nope'))).rejects.toThrow(
      'Access preset not found',
    );
  });
});
