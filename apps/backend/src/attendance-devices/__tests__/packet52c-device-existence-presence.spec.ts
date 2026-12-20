import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { AttendanceDevicesService } from '../attendance-devices.service';
import {
  AttendanceDeviceExistencePresenceDrizzleRepository,
  selectAttendanceDeviceExistencePresence,
} from '../attendance-device-existence-presence-drizzle.repository';

/**
 * Packet52-C unit: 'attendance-devices.device-existence-presence'
 * selection + SQL shape + service parity. Flag OFF /
 * context-less = Prisma (selector null, exact pre-packet
 * requireDevice leg); enabled-but-unwired throws on the
 * gate; stored credential never a projection, presence
 * boolean in SQL only; crud keeps precedence for
 * listMappings/createMapping/listEvents (id-only in its
 * tx), ingest gate converts while ingest legs stay
 * Prisma. Real-DB equivalence + isolation + sentinel is
 * the packet52c golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const SENTINEL = 'SENTINEL-52C-SECRET';
const REGISTRY = {
  'attendance-devices.crud': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'attendance-devices.device-existence-presence': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};

function makeFlags(closures: string[]) {
  return new ClosureFlagsService({
    env: (closures.length
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: closures.join(','),
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const ON = () => makeFlags(['attendance-devices.device-existence-presence']);
const OFF = () => makeFlags([]);

/** Fake withTenant: each query shifts the next queued row set. */
function makeRepo(queue: unknown[][] = []) {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const options: unknown[] = [];
  const tenants: string[] = [];
  const database = {
    withTenant: async (
      tenantId: string,
      fn: (tx: {
        query: (sql: string, params?: unknown[]) => Promise<unknown[]>;
      }) => Promise<unknown>,
      opts?: unknown,
    ) => {
      tenants.push(tenantId);
      options.push(opts);
      return fn({
        query: async (sql: string, params?: unknown[]) => {
          calls.push({ sql, params });
          return queue.length > 0 ? queue.shift()! : [];
        },
      });
    },
  };
  return {
    repo: new AttendanceDeviceExistencePresenceDrizzleRepository(
      database as never,
    ),
    database,
    calls,
    options,
    tenants,
  };
}

/** Every credentialsEncrypted mention must be presence-only. */
function expectSecretNeverProjected(sql: string) {
  expect(sql).toContain('AS "hasCredentials"');
  expect(sql).not.toContain('AS "credentialsEncrypted"');
  const stripped = sql.replace(
    /\(d\."credentialsEncrypted" IS NOT NULL AND d\."credentialsEncrypted" <> ''\)/g,
    '',
  );
  expect(stripped).not.toContain('credentialsEncrypted');
}

describe('packet52-C device-existence-presence selector', () => {
  it('flag OFF = Prisma (null), even in tenant context', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectAttendanceDeviceExistencePresence(repo, OFF())).toBeNull();
      expect(
        selectAttendanceDeviceExistencePresence(repo, undefined),
      ).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { repo } = makeRepo();
    expect(selectAttendanceDeviceExistencePresence(repo, ON())).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectAttendanceDeviceExistencePresence(repo, ON())).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() =>
        selectAttendanceDeviceExistencePresence(undefined, ON()),
      ).toThrow(/device-existence-presence.*not wired/);
    });
  });
});

describe('packet52-C device-existence-presence SQL shape', () => {
  it('one read-only tx, tenant_id=$1, id+presence projection only', async () => {
    const { repo, calls, options, tenants } = makeRepo([
      [{ id: 'dev-1', hasCredentials: true }],
    ]);
    const row = await repo.findDeviceExistence(TENANT, 'dev-1');
    expect(row).toEqual({ id: 'dev-1', hasCredentials: true });
    expect(JSON.stringify(row)).not.toContain(SENTINEL);
    expect(tenants).toEqual([TENANT]);
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('SELECT d.id,');
    expect(calls[0].sql).toContain('FROM "AttendanceDevice" d');
    expect(calls[0].sql).toContain('WHERE d.tenant_id = $1 AND d.id = $2');
    expect(calls[0].params).toEqual([TENANT, 'dev-1']);
    expectSecretNeverProjected(calls[0].sql);
  });

  it('missing device = null; empty credential = presence false', async () => {
    const { repo } = makeRepo([[], [{ id: 'dev-2', hasCredentials: false }]]);
    await expect(repo.findDeviceExistence(TENANT, 'nope')).resolves.toBeNull();
    await expect(repo.findDeviceExistence(TENANT, 'dev-2')).resolves.toEqual({
      id: 'dev-2',
      hasCredentials: false,
    });
  });
});

describe('packet52-C service parity', () => {
  const encryption = { encrypt: (s: string) => `enc:${s}` };
  const boomDevice = {
    findFirst: jest.fn(async () => {
      throw new Error('Prisma device read must not run on the gate path');
    }),
  };
  function service(prisma: unknown, database: unknown, flags: unknown) {
    return new AttendanceDevicesService(
      prisma as never,
      encryption as never,
      {} as never,
      database as never,
      flags as never,
    );
  }
  const inTenant = <T>(fn: () => Promise<T>) =>
    runWithTenant({ tenantId: TENANT, slug: 't' }, fn);
  const gateRow = [{ id: 'dev-1', hasCredentials: true }];

  it('flag OFF listEvents = exact Prisma legs, sentinel absent', async () => {
    const full = { id: 'dev-1', credentialsEncrypted: `enc:${SENTINEL}` };
    const findFirst = jest.fn(async () => full);
    const findMany = jest.fn(async () => [{ id: 'evt-1' }]);
    const count = jest.fn(async () => 1);
    const { database, calls } = makeRepo();
    const svc = service(
      {
        attendanceDevice: { findFirst },
        rawAttendanceEvent: { findMany, count },
      },
      database,
      OFF(),
    );
    const out: any = await inTenant(() => svc.listEvents('dev-1'));
    expect(findFirst).toHaveBeenCalledWith({ where: { id: 'dev-1' } });
    expect(out).toEqual({
      items: [{ id: 'evt-1' }],
      total: 1,
      page: 1,
      perPage: 50,
    });
    expect(calls).toHaveLength(0);
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
  });

  it('flag ON listEvents/listMappings: gate SQL, Prisma device untouched', async () => {
    const events = makeRepo([gateRow]);
    const out: any = await inTenant(() =>
      service(
        {
          attendanceDevice: boomDevice,
          rawAttendanceEvent: {
            findMany: jest.fn(async () => []),
            count: jest.fn(async () => 0),
          },
        },
        events.database,
        ON(),
      ).listEvents('dev-1', 'UNMAPPED', 2, 10),
    );
    expect(out).toEqual({ items: [], total: 0, page: 2, perPage: 10 });
    expect(events.calls).toHaveLength(1);
    expectSecretNeverProjected(events.calls[0].sql);

    const mappings = makeRepo([gateRow]);
    const listed: any = await inTenant(() =>
      service(
        {
          attendanceDevice: boomDevice,
          deviceEmployeeMapping: { findMany: jest.fn(async () => []) },
        },
        mappings.database,
        ON(),
      ).listMappings('dev-1'),
    );
    expect(listed).toEqual([]);
    expect(mappings.calls).toHaveLength(1);
    expectSecretNeverProjected(mappings.calls[0].sql);
    expect(JSON.stringify([out, listed])).not.toContain(SENTINEL);
  });

  it('flag ON createMapping: gate then Prisma legs; conflict unchanged', async () => {
    const ok = makeRepo([gateRow]);
    const created: any = await inTenant(() =>
      service(
        {
          attendanceDevice: boomDevice,
          employee: {
            findFirst: jest.fn(async () => ({
              id: 'emp-1',
              attendanceMethod: 'MACHINE',
            })),
          },
          deviceEmployeeMapping: {
            findFirst: jest.fn(async () => null),
            create: jest.fn(async ({ data }: any) => ({
              id: 'map-1',
              ...data,
            })),
          },
        },
        ok.database,
        ON(),
      ).createMapping('dev-1', {
        employeeId: 'emp-1',
        deviceEmployeeId: '42',
      } as never),
    );
    expect(created).toEqual({
      id: 'map-1',
      deviceId: 'dev-1',
      employeeId: 'emp-1',
      deviceEmployeeId: '42',
    });
    expect(ok.calls).toHaveLength(1);
    expect(JSON.stringify(created)).not.toContain(SENTINEL);
  });

  it('flag ON ingestEvents: gate then Prisma ingest, counters unchanged', async () => {
    const { database, calls } = makeRepo([gateRow]);
    const rawCreate = jest.fn(async ({ data }: any) => ({
      id: 'evt-1',
      ...data,
    }));
    const out: any = await inTenant(() =>
      service(
        {
          attendanceDevice: boomDevice,
          rawAttendanceEvent: {
            findFirst: jest.fn(async () => null),
            create: rawCreate,
          },
          deviceEmployeeMapping: { findFirst: jest.fn(async () => null) },
        },
        database,
        ON(),
      ).ingestEvents('dev-1', {
        events: [
          {
            deviceEmployeeId: '42',
            eventType: 'CHECK_IN',
            occurredAt: '2026-12-01T09:00:00Z',
          },
        ],
      }),
    );
    expect(out).toEqual({
      total: 1,
      ingested: 0,
      duplicates: 0,
      unmapped: 1,
      skipped: 0,
      failed: 0,
    });
    expect(calls).toHaveLength(1);
    expectSecretNeverProjected(calls[0].sql);
    expect(rawCreate).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
  });

  it('flag ON missing device = 404 before any Prisma leg', async () => {
    for (const run of [
      (svc: AttendanceDevicesService) => svc.listEvents('nope'),
      (svc: AttendanceDevicesService) => svc.listMappings('nope'),
      (svc: AttendanceDevicesService) =>
        svc.ingestEvents('nope', { events: [] }),
    ]) {
      const { database, calls } = makeRepo([[]]);
      const boom = new Proxy(
        {},
        {
          get: () => {
            throw new Error('Prisma must not be touched before the gate');
          },
        },
      );
      await expect(
        inTenant(() => run(service(boom, database, ON()))),
      ).rejects.toThrow('Attendance device not found');
      expect(calls).toHaveLength(1);
    }
  });

  it('crud precedence: crud+existence ON listEvents = crud tx only', async () => {
    const { database, calls, tenants } = makeRepo([
      [{ id: 'dev-1' }],
      [],
      [{ count: 0 }],
    ]);
    const boom = new Proxy(
      {},
      {
        get: () => {
          throw new Error('Prisma must not be touched on the crud path');
        },
      },
    );
    const out: any = await inTenant(() =>
      service(
        boom,
        database,
        makeFlags([
          'attendance-devices.crud',
          'attendance-devices.device-existence-presence',
        ]),
      ).listEvents('dev-1'),
    );
    expect(out).toEqual({ items: [], total: 0, page: 1, perPage: 50 });
    expect(tenants).toEqual([TENANT]);
    expect(calls).toHaveLength(3);
    expect(calls[0].sql).toContain('SELECT d.id FROM "AttendanceDevice" d');
    calls.forEach((c) => expect(c.sql).not.toContain('credentialsEncrypted'));
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
  });
});
