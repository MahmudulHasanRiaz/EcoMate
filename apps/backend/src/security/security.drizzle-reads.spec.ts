import { ClosureFlagsService } from '../database/flags';
import { runWithTenant } from '../tenancy/tenant-context';
import { SecurityService } from './security.service';

/**
 * Dual-path read tests (packet16-E substitute slice,
 * hr-schedule pattern). Fakes prove flag selection,
 * SQL/params and shape — NOT golden proof (real-DB golden
 * owed before flag-on). 'security.reads' is not yet in the
 * shipped registry; parent packet adds registry + env
 * pass-throughs.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';

const REGISTERED = {
  'security.reads': {
    owner: 'drizzle-migration',
    description: 'Security read closures served by Drizzle.',
    expiry: 'Remove with the Prisma read path at L3.',
  },
};

function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'security.reads',
  });

function makePrisma() {
  return {
    blockedIp: { count: jest.fn().mockResolvedValue(3) },
    blockedPhone: { count: jest.fn().mockResolvedValue(2) },
    isRestoreWriteBlocked: jest.fn().mockResolvedValue(false),
  };
}

function makeDatabase(rowSets: Record<string, unknown>[][]) {
  const queue = [...rowSets];
  const query = jest.fn(async () => queue.shift() ?? []);
  const withTenant = jest.fn(
    async (
      _t: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _opts?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

const inTenant = <T,>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

function makeService(
  prisma: ReturnType<typeof makePrisma>,
  database: unknown,
  flags: unknown,
) {
  const svc = new SecurityService(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    database as never,
    flags as never,
  );
  return svc;
}

describe('SecurityService closure-flag selection', () => {
  const services: SecurityService[] = [];
  const track = (svc: SecurityService) => {
    services.push(svc);
    return svc;
  };
  afterEach(() => {
    for (const svc of services.splice(0)) svc.onModuleDestroy();
  });

  it('flag off: Prisma counts, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([]);
    const svc = track(makeService(prisma, database, makeFlags({})));
    await expect(inTenant(() => svc.getAutoBlockStats())).resolves.toEqual({
      ipBlocks: { total: 3, auto: 3 },
      phoneBlocks: { total: 2, auto: 2 },
    });
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.blockedIp.count).toHaveBeenCalledTimes(2);
    expect(prisma.blockedPhone.count).toHaveBeenCalledTimes(2);
  });

  it('flag on: four counts in one tenant-bound statement', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [{ ipActive: '5', ipAuto: '2', phoneActive: '7', phoneAuto: '1' }],
    ]);
    const svc = track(makeService(prisma, database, enabled()));
    await expect(inTenant(() => svc.getAutoBlockStats())).resolves.toEqual({
      ipBlocks: { total: 5, auto: 2 },
      phoneBlocks: { total: 7, auto: 1 },
    });
    expect(prisma.blockedIp.count).not.toHaveBeenCalled();
    expect(withTenant).toHaveBeenCalledWith(
      TENANT_ID,
      expect.any(Function),
      { accessMode: 'read-only', operationClass: 'read' },
    );
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0] as unknown as [
      string,
      unknown[],
    ];
    expect(sql.match(/tenant_id = \$1/g)).toHaveLength(4);
    expect(sql).toContain('"BlockedIp"');
    expect(sql).toContain('"BlockedPhone"');
    expect(sql).toContain('"autoBlocked" = true');
    expect(params).toEqual([TENANT_ID]);
  });

  it('flag on: repository error -> zeroed stats, as Prisma path', async () => {
    const query = jest.fn(async () => {
      throw new Error('db down');
    });
    const database = {
      withTenant: jest.fn(
        async (
          _t: string,
          fn: (tx: { query: typeof query }) => Promise<unknown>,
        ) => fn({ query }),
      ),
    };
    const svc = track(makeService(makePrisma(), database, enabled()));
    await expect(inTenant(() => svc.getAutoBlockStats())).resolves.toEqual({
      ipBlocks: { total: 0, auto: 0 },
      phoneBlocks: { total: 0, auto: 0 },
    });
  });

  it('flag on but unwired: throws, never zeroed silently', async () => {
    const svc = track(makeService(makePrisma(), undefined, enabled()));
    await expect(inTenant(() => svc.getAutoBlockStats())).rejects.toThrow(
      /not wired/,
    );
  });
});
