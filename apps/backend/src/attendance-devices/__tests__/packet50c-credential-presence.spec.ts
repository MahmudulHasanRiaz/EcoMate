import { installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant, tenantStorage } from '../../tenancy/tenant-context';
import { AttendanceDevicesService } from '../attendance-devices.service';
import {
  AttendanceDeviceCredentialPresenceDrizzleRepository,
  selectAttendanceDeviceCredentialPresence,
} from '../attendance-device-credential-presence-drizzle.repository';

/**
 * Packet50-C unit: 'attendance-devices.credential-presence'
 * selection + SQL shape + service parity. Flag OFF /
 * context-less = Prisma (selector null, exact pre-packet
 * legs); enabled-but-unwired throws; credential write-only
 * on create, presence boolean in SQL, stored value never a
 * projection. Real-DB equivalence + isolation + sentinel
 * is the packet50c golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const SENTINEL = 'SENTINEL-50C-SECRET';
const REGISTRY = {
  'attendance-devices.crud': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'attendance-devices.credential-presence': {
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
          DRIZZLE_CLOSURES: 'attendance-devices.credential-presence',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}

const sqlRow = {
  tenantId: TENANT,
  id: 'dev-1',
  name: 'Gate',
  deviceType: 'ZKTeco',
  vendor: null,
  identifier: null,
  location: null,
  connectionMethod: 'API',
  host: '10.0.0.9',
  port: 4370,
  enabled: true,
  syncStatus: 'IDLE',
  lastSyncAt: null,
  lastSyncError: null,
  hasCredentials: true,
  createdById: 'user-1',
  createdAt: new Date('2026-11-30T10:00:00Z'),
  updatedAt: new Date('2026-11-30T10:00:00Z'),
};

function makeRepo(rows: unknown[] = [sqlRow]) {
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
          return rows;
        },
      });
    },
  };
  return {
    repo: new AttendanceDeviceCredentialPresenceDrizzleRepository(
      database as never,
    ),
    database,
    calls,
    options,
    tenants,
  };
}

/** Every credentialsEncrypted mention must be write/presence-only. */
function expectSecretNeverProjected(sql: string) {
  expect(sql).toContain('AS "hasCredentials"');
  expect(sql).not.toContain('AS "credentialsEncrypted"');
  const stripped = sql
    .replace(/\(d\."credentialsEncrypted" IS NOT NULL AND d\."credentialsEncrypted" <> ''\)/g, '')
    .replace(/"credentialsEncrypted", "createdById"/g, '"createdById"');
  expect(stripped).not.toContain('credentialsEncrypted');
}

describe('packet50-C credential-presence selector', () => {


  it('context-less throws (no Prisma fallback) even with flag ON', () => {
    const { repo } = makeRepo();
    tenantStorage.exit(() =>
      expect(() =>
        selectAttendanceDeviceCredentialPresence(repo, makeFlags(true)),
      ).toThrow(/Tenant context/),
    );
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(
        selectAttendanceDeviceCredentialPresence(repo, makeFlags(true)),
      ).toEqual({ repository: repo, tenantId: TENANT });
      expect(() =>
        selectAttendanceDeviceCredentialPresence(undefined, makeFlags(true)),
      ).toThrow(/credential-presence.*not wired/);
    });
  });
});

describe('packet50-C credential-presence SQL shape', () => {
  it('create: one write tx, ciphertext bound write-only, presence RETURNING', async () => {
    const { repo, calls, options, tenants } = makeRepo();
    const row = await repo.createDevice(TENANT, {
      name: 'Gate',
      deviceType: 'ZKTeco',
      connectionMethod: 'API',
      host: '10.0.0.9',
      port: 4370,
      enabled: true,
      syncStatus: 'IDLE',
      credentialsEncrypted: `enc:${SENTINEL}`,
      createdById: 'user-1',
    });
    expect(row.hasCredentials).toBe(true);
    expect(JSON.stringify(row)).not.toContain(SENTINEL);
    expect(tenants).toEqual([TENANT]);
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('INSERT INTO "AttendanceDevice" AS d');
    expect(calls[0].params?.[0]).toBe(TENANT);
    expect(calls[0].params).toContain(`enc:${SENTINEL}`);
    expectSecretNeverProjected(calls[0].sql);
  });

  it('update: whitelist SET only, tenant_id=$1, presence RETURNING', async () => {
    const { repo, calls } = makeRepo();
    const row = await repo.updateDevice(TENANT, 'dev-1', {
      name: 'Gate 2',
      credentialsEncrypted: SENTINEL,
      syncStatus: 'FAILED',
      tenantId: 'evil',
    });
    expect(row?.hasCredentials).toBe(true);
    const { sql, params } = calls[0];
    expect(sql).toContain('UPDATE "AttendanceDevice" d SET "name" = $3');
    expect(sql).toContain('WHERE d.tenant_id = $1 AND d.id = $2');
    expect(sql).not.toContain('"syncStatus" =');
    expect(params).toEqual([TENANT, 'dev-1', 'Gate 2']);
    expectSecretNeverProjected(sql);
  });

  it('delete: presence RETURNING; missing row maps null', async () => {
    const { repo, calls } = makeRepo();
    const row = await repo.deleteDevice(TENANT, 'dev-1');
    expect(row?.hasCredentials).toBe(true);
    expect(JSON.stringify(row)).not.toContain(SENTINEL);
    expect(calls[0].sql).toContain('DELETE FROM "AttendanceDevice" d');
    expect(calls[0].params).toEqual([TENANT, 'dev-1']);
    expectSecretNeverProjected(calls[0].sql);
    const { repo: empty } = makeRepo([]);
    await expect(empty.deleteDevice(TENANT, 'nope')).resolves.toBeNull();
    await expect(
      empty.updateDevice(TENANT, 'nope', { name: 'x' }),
    ).resolves.toBeNull();
  });
});

describe('packet50-C service parity', () => {
  const prismaRow = {
    ...sqlRow,
    hasCredentials: undefined,
    credentialsEncrypted: `enc:${SENTINEL}`,
  };
  delete (prismaRow as Record<string, unknown>).hasCredentials;
  const encryption = { encrypt: (s: string) => `enc:${s}` };
  const boomPrisma = new Proxy(
    {},
    {
      get: () => {
        throw new Error('Prisma must not be touched on the Drizzle path');
      },
    },
  ) as never;

  function service(prisma: unknown, database: unknown, on: boolean) {
    return new AttendanceDevicesService(
      prisma as never,
      encryption as never,
      {} as never,
      database as never,
      makeFlags(on),
    );
  }





  it('flag ON update/delete missing = NotFound, sentinel absent', async () => {
    const { database } = makeRepo([]);
    const svc = service(boomPrisma, database, true);
    await expect(
      runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
        svc.updateDevice('nope', { name: 'x' }),
      ),
    ).rejects.toThrow('Attendance device not found');
    await expect(
      runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
        svc.deleteDevice('nope'),
      ),
    ).rejects.toThrow('Attendance device not found');
  });
});
