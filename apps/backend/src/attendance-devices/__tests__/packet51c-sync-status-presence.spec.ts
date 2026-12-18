import * as net from 'net';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { AttendanceDevicesService } from '../attendance-devices.service';
import {
  AttendanceDeviceSyncStatusPresenceDrizzleRepository,
  selectAttendanceDeviceSyncStatusPresence,
} from '../attendance-device-sync-status-presence-drizzle.repository';

/**
 * Packet51-C unit: 'attendance-devices.sync-status-presence'
 * selection + SQL shape + service parity. Flag OFF /
 * context-less = Prisma (selector null, exact pre-packet
 * legs); enabled-but-unwired throws; stored credential
 * never a projection on read or RETURNING, presence
 * boolean in SQL only. TCP probe is real (loopback
 * server / closed port), shared outside any tx. Real-DB
 * equivalence + isolation + sentinel is the packet51c
 * golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const SENTINEL = 'SENTINEL-51C-SECRET';
const REGISTRY = {
  'attendance-devices.crud': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'attendance-devices.sync-status-presence': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};

function makeFlags(on: boolean) {
  return new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: 'attendance-devices.sync-status-presence',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}

const LAST_SYNC = new Date('2026-11-30T10:00:00Z');
const readRow = (port: number) => ({
  id: 'dev-1',
  host: '127.0.0.1',
  port,
  lastSyncAt: LAST_SYNC,
  hasCredentials: true,
});
const writeRow = (syncStatus: string) => ({
  id: 'dev-1',
  syncStatus,
  lastSyncAt: LAST_SYNC,
  lastSyncError: null,
  hasCredentials: true,
});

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
    repo: new AttendanceDeviceSyncStatusPresenceDrizzleRepository(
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

let server: net.Server;
let openPort: number;
let closedPort: number;

beforeAll(async () => {
  server = net.createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  openPort = (server.address() as net.AddressInfo).port;
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  closedPort = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('packet51-C sync-status-presence selector', () => {
  it('flag OFF = Prisma (null), even in tenant context', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(
        selectAttendanceDeviceSyncStatusPresence(repo, makeFlags(false)),
      ).toBeNull();
      expect(
        selectAttendanceDeviceSyncStatusPresence(repo, undefined),
      ).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { repo } = makeRepo();
    expect(
      selectAttendanceDeviceSyncStatusPresence(repo, makeFlags(true)),
    ).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(
        selectAttendanceDeviceSyncStatusPresence(repo, makeFlags(true)),
      ).toEqual({ repository: repo, tenantId: TENANT });
      expect(() =>
        selectAttendanceDeviceSyncStatusPresence(undefined, makeFlags(true)),
      ).toThrow(/sync-status-presence.*not wired/);
    });
  });
});

describe('packet51-C sync-status-presence SQL shape', () => {
  it('read: one read-only tx, tenant_id=$1, presence-only projection', async () => {
    const { repo, calls, options, tenants } = makeRepo([[readRow(4370)]]);
    const row = await repo.findDeviceForSync(TENANT, 'dev-1');
    expect(row).toEqual({
      id: 'dev-1',
      host: '127.0.0.1',
      port: 4370,
      lastSyncAt: LAST_SYNC,
      hasCredentials: true,
    });
    expect(JSON.stringify(row)).not.toContain(SENTINEL);
    expect(tenants).toEqual([TENANT]);
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('FROM "AttendanceDevice" d');
    expect(calls[0].sql).toContain('WHERE d.tenant_id = $1 AND d.id = $2');
    expect(calls[0].params).toEqual([TENANT, 'dev-1']);
    expectSecretNeverProjected(calls[0].sql);
  });

  it('write: status/error/stamp bound, presence RETURNING; missing = null', async () => {
    const stamp = new Date('2026-12-01T09:00:00Z');
    const { repo, calls, options } = makeRepo([[writeRow('CONNECTED')], []]);
    const row = await repo.updateSyncState(TENANT, 'dev-1', {
      syncStatus: 'CONNECTED',
      lastSyncAt: stamp,
    });
    expect(row?.hasCredentials).toBe(true);
    expect(JSON.stringify(row)).not.toContain(SENTINEL);
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
    expect(calls[0].sql).toContain(
      'UPDATE "AttendanceDevice" d SET "syncStatus" = $3',
    );
    expect(calls[0].sql).toContain(
      '"lastSyncAt" = ($4::timestamptz AT TIME ZONE \'UTC\')',
    );
    expect(calls[0].sql).not.toContain('"lastSyncError" =');
    expect(calls[0].sql).toContain('WHERE d.tenant_id = $1 AND d.id = $2');
    expect(calls[0].params).toEqual([
      TENANT,
      'dev-1',
      'CONNECTED',
      stamp.toISOString(),
    ]);
    expectSecretNeverProjected(calls[0].sql);
    await expect(
      repo.updateSyncState(TENANT, 'gone', {
        syncStatus: 'FAILED',
        lastSyncError: 'boom',
      }),
    ).resolves.toBeNull();
    expect(calls[1].params).toEqual([TENANT, 'gone', 'FAILED', 'boom']);
    const { repo: empty } = makeRepo([[]]);
    await expect(empty.findDeviceForSync(TENANT, 'nope')).resolves.toBeNull();
  });
});

describe('packet51-C service parity', () => {
  const boomPrisma = new Proxy(
    {},
    {
      get: () => {
        throw new Error('Prisma must not be touched on the Drizzle path');
      },
    },
  ) as never;
  const encryption = { encrypt: (s: string) => `enc:${s}` };

  function service(prisma: unknown, database: unknown, on: boolean) {
    return new AttendanceDevicesService(
      prisma as never,
      encryption as never,
      {} as never,
      database as never,
      makeFlags(on),
    );
  }
  const inTenant = <T>(fn: () => Promise<T>) =>
    runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

  it('flag OFF testConnection = exact Prisma legs, sentinel absent', async () => {
    const full = {
      id: 'dev-1',
      host: '127.0.0.1',
      port: openPort,
      lastSyncAt: LAST_SYNC,
      credentialsEncrypted: `enc:${SENTINEL}`,
    };
    const findFirst = jest.fn(async () => full);
    const update = jest.fn(async () => full);
    const { database, calls } = makeRepo();
    const svc = service(
      { attendanceDevice: { findFirst, update } },
      database,
      false,
    );
    const out: any = await inTenant(() => svc.testConnection('dev-1'));
    expect(findFirst).toHaveBeenCalledWith({ where: { id: 'dev-1' } });
    expect(update).toHaveBeenCalledWith({
      where: { id: 'dev-1' },
      data: { syncStatus: 'CONNECTED', lastSyncError: null },
    });
    expect(out).toEqual({ syncStatus: 'CONNECTED', lastSyncAt: LAST_SYNC });
    expect(calls).toHaveLength(0);
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
  });

  it('flag ON testConnection success/failure = presence SQL, Prisma untouched', async () => {
    const ok = makeRepo([[readRow(openPort)], [writeRow('CONNECTED')]]);
    const out: any = await inTenant(() =>
      service(boomPrisma, ok.database, true).testConnection('dev-1'),
    );
    expect(out).toEqual({ syncStatus: 'CONNECTED', lastSyncAt: LAST_SYNC });
    expect(ok.calls.map((c) => c.params?.[2])).toEqual([
      undefined,
      'CONNECTED',
    ]);
    ok.calls.forEach((c) => expectSecretNeverProjected(c.sql));

    const bad = makeRepo([[readRow(closedPort)], [writeRow('DISCONNECTED')]]);
    const failed: any = await inTenant(() =>
      service(boomPrisma, bad.database, true).testConnection('dev-1'),
    );
    expect(failed.syncStatus).toBe('DISCONNECTED');
    expect(failed.error).toContain('ECONNREFUSED');
    expect(bad.calls[1].params?.[2]).toBe('DISCONNECTED');
    expect(String(bad.calls[1].params?.[3])).toContain('ECONNREFUSED');
    expect(JSON.stringify([out, failed])).not.toContain(SENTINEL);
  });

  it('flag ON syncDevice: SYNCING then CONNECTED/FAILED, probe shared', async () => {
    const ok = makeRepo([
      [readRow(openPort)],
      [writeRow('SYNCING')],
      [writeRow('CONNECTED')],
    ]);
    const out: any = await inTenant(() =>
      service(boomPrisma, ok.database, true).syncDevice('dev-1'),
    );
    expect(out.syncStatus).toBe('CONNECTED');
    expect(out.lastSyncAt).toBeInstanceOf(Date);
    expect(ok.calls.map((c) => c.params?.[2])).toEqual([
      undefined,
      'SYNCING',
      'CONNECTED',
    ]);
    expect(ok.calls[2].params?.[3]).toBe(out.lastSyncAt.toISOString());

    const bad = makeRepo([
      [readRow(closedPort)],
      [writeRow('SYNCING')],
      [writeRow('FAILED')],
    ]);
    const failed: any = await inTenant(() =>
      service(boomPrisma, bad.database, true).syncDevice('dev-1'),
    );
    expect(failed.syncStatus).toBe('FAILED');
    expect(failed.error).toContain('ECONNREFUSED');
    expect(bad.calls.map((c) => c.params?.[2])).toEqual([
      undefined,
      'SYNCING',
      'FAILED',
    ]);
    expect(JSON.stringify([out, failed])).not.toContain(SENTINEL);
  });

  it('flag ON missing device/host = 404/400 with no status write', async () => {
    const missing = makeRepo([[]]);
    await expect(
      inTenant(() =>
        service(boomPrisma, missing.database, true).testConnection('nope'),
      ),
    ).rejects.toThrow('Attendance device not found');
    expect(missing.calls).toHaveLength(1);

    const noHost = makeRepo([
      [{ ...readRow(openPort), host: null, port: null }],
    ]);
    await expect(
      inTenant(() =>
        service(boomPrisma, noHost.database, true).syncDevice('dev-1'),
      ),
    ).rejects.toThrow(/host and port/);
    expect(noHost.calls).toHaveLength(1);
  });

  it('flag ON device deleted mid-probe = NotFound (pinned divergence)', async () => {
    const gone = makeRepo([[readRow(openPort)], []]);
    await expect(
      inTenant(() =>
        service(boomPrisma, gone.database, true).testConnection('dev-1'),
      ),
    ).rejects.toThrow('Attendance device not found');
    expect(gone.calls).toHaveLength(2);
  });
});
