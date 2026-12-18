import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { AttendanceDevicesService } from '../attendance-devices.service';
import { AttendanceSettingsService } from '../attendance-settings.service';
import { mapAttendanceDeviceRow } from '../attendance-devices-drizzle.repository';

/**
 * Dual-path CRUD tests (packet9 batch D, 'attendance-devices.crud').
 * Selection goes through the real ClosureFlagsService built from env
 * objects with a test registry containing the closure (the shipped
 * registry entry lands in the packet9 integration packet). Fakes
 * only for Prisma/DatabaseService: these prove flag selection,
 * SQL/parameter shape and row mapping — NOT golden/equivalence
 * proof against a real DB (DEC-22), which must pass on staging
 * before the flag is turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';

const deviceRow = {
  tenantId: TENANT_ID,
  id: 'dev-1',
  name: 'zk-teco',
  deviceType: 'BIOMETRIC',
  vendor: 'ZKTeco',
  identifier: null,
  location: 'Reception',
  connectionMethod: 'API',
  host: '192.168.1.10',
  port: 4370,
  enabled: false,
  syncStatus: 'IDLE',
  lastSyncAt: null,
  lastSyncError: null,
  credentialsEncrypted: 'enc:secret',
  createdById: 'user-1',
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-01T10:00:00.000Z'),
};

const REGISTRY = {
  'attendance-devices.crud': {
    owner: 'drizzle-migration',
    description: 'test registry entry',
    expiry: 'test',
  },
  // Packet50-C: create/update/delete check this selector first.
  'attendance-devices.credential-presence': {
    owner: 'drizzle-migration',
    description: 'test registry entry',
    expiry: 'test',
  },
  // Packet51-C: testConnection/syncDevice check this selector first.
  'attendance-devices.sync-status-presence': {
    owner: 'drizzle-migration',
    description: 'test registry entry',
    expiry: 'test',
  },
  // Packet52-C: mappings/events/ingest existence gate selector.
  'attendance-devices.device-existence-presence': {
    owner: 'drizzle-migration',
    description: 'test registry entry',
    expiry: 'test',
  },
};

function makeFlags(env: Record<string, string>): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY,
    auditLog: () => {},
    warnLog: () => {},
  });
}

function enabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'attendance-devices.crud',
  });
}

type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];

function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, calls };
}

function makePrisma() {
  return {
    attendanceDevice: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    employee: { findFirst: jest.fn() },
    userProfile: { findMany: jest.fn().mockResolvedValue([]) },
    deviceEmployeeMapping: {
      findFirst: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
      deleteMany: jest.fn(),
    },
    rawAttendanceEvent: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    attendanceSettings: {
      findFirst: jest.fn().mockResolvedValue(null),
      upsert: jest.fn(),
    },
  };
}

function makeService(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
) {
  return new AttendanceDevicesService(
    prisma as never,
    { encrypt: jest.fn((p: string) => `enc:${p}`) } as never,
    { ingestMachineEvent: jest.fn() } as never,
    database as never,
    flags,
  );
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('mapAttendanceDeviceRow', () => {
  it('returns Prisma shape: key order and Date objects', () => {
    const mapped = mapAttendanceDeviceRow({
      ...deviceRow,
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
    });
    expect(Object.keys(mapped)).toEqual(Object.keys(deviceRow));
    expect(mapped).toEqual(deviceRow);
  });
});

describe('AttendanceDevicesService closure selection', () => {
  it('default off: listDevices stays on Prisma, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const service = makeService(prisma, database, makeFlags({}));
    await inTenant(() => service.listDevices());
    expect(prisma.attendanceDevice.findMany).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService unwired: throws, no Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma, undefined, enabledFlags());
    await expect(inTenant(() => service.listDevices())).rejects.toThrow(
      /attendance-devices\.crud.*DatabaseService is not wired/,
    );
    expect(prisma.attendanceDevice.findMany).not.toHaveBeenCalled();
  });

  it('ingestEvents stays on Prisma even with the closure enabled', async () => {
    const prisma = makePrisma();
    prisma.attendanceDevice.findFirst.mockResolvedValue(deviceRow);
    prisma.rawAttendanceEvent.findFirst.mockResolvedValue({ id: 'ev-1' });
    const { database, withTenant } = makeDatabase(() => []);
    const service = makeService(prisma, database, enabledFlags());
    const counters = await inTenant(() =>
      service.ingestEvents('dev-1', {
        events: [
          {
            deviceEmployeeId: 'E1',
            eventType: 'CHECK_IN',
            occurredAt: '2026-12-01T09:00:00.000Z',
          },
        ],
      }),
    );
    expect(counters.duplicates).toBe(1);
    expect(withTenant).not.toHaveBeenCalled();
  });
});

describe('AttendanceDevicesService Drizzle CRUD legs', () => {
  it('listDevices: counts in SQL, credentials never selected', async () => {
    const { database, calls } = makeDatabase(() => [
      {
        id: 'dev-1',
        name: 'zk-teco',
        deviceType: 'BIOMETRIC',
        vendor: 'ZKTeco',
        identifier: null,
        location: 'Reception',
        connectionMethod: 'API',
        host: '192.168.1.10',
        port: 4370,
        enabled: false,
        syncStatus: 'IDLE',
        lastSyncAt: null,
        lastSyncError: null,
        createdById: 'user-1',
        createdAt: deviceRow.createdAt,
        updatedAt: deviceRow.updatedAt,
        mappingCount: 2,
        unmappedEventCount: 3,
      },
    ]);
    const service = makeService(makePrisma(), database, enabledFlags());
    const result = await inTenant(() => service.listDevices());
    expect(result[0].mappingCount).toBe(2);
    expect(result[0].unmappedEventCount).toBe(3);
    expect(result[0]).not.toHaveProperty('credentialsEncrypted');
    expect(result[0]).not.toHaveProperty('tenantId');
    expect(calls[0].text).not.toContain('credentialsEncrypted');
    expect(calls[0].text).toContain("e.status = 'UNMAPPED'");
    expect(calls[0].params).toEqual([TENANT_ID]);
  });

  it('createDevice encrypts credentials and strips them from response', async () => {
    const { database, calls } = makeDatabase(() => [deviceRow]);
    const service = makeService(makePrisma(), database, enabledFlags());
    const result = await inTenant(() =>
      service.createDevice(
        {
          name: 'zk-teco',
          deviceType: 'BIOMETRIC',
          credentialsEncrypted: 'plain:secret',
        },
        'user-1',
      ),
    );
    expect(result).not.toHaveProperty('credentialsEncrypted');
    expect(result.tenantId).toBe(TENANT_ID);
    expect(calls[0].params).toContain('enc:plain:secret');
    expect(calls[0].params).toContain('IDLE');
    expect(calls[0].params?.[0]).toBe(TENANT_ID);
  });

  it('updateDevice whitelists SET columns; syncStatus/credentials stripped', async () => {
    const { database, calls } = makeDatabase(() => [
      { ...deviceRow, name: 'renamed' },
    ]);
    const service = makeService(makePrisma(), database, enabledFlags());
    const result = await inTenant(() =>
      service.updateDevice('dev-1', {
        name: 'renamed',
        syncStatus: 'CONNECTED',
        credentialsEncrypted: 'x',
        tenantId: 'evil',
        bogus: 1,
      }),
    );
    expect(result.name).toBe('renamed');
    expect(result).not.toHaveProperty('credentialsEncrypted');
    expect(calls[0].text).toContain('"name" = $3');
    expect(calls[0].text).not.toContain('syncStatus" =');
    expect(calls[0].text).not.toContain('credentialsEncrypted" =');
    expect(calls[0].text).not.toContain('bogus');
    expect(calls[0].params).toEqual([TENANT_ID, 'dev-1', 'renamed']);
  });

  it('updateDevice missing row: exact NotFound', async () => {
    const { database } = makeDatabase(() => []);
    const service = makeService(makePrisma(), database, enabledFlags());
    await expect(
      inTenant(() => service.updateDevice('dev-9', { name: 'x' })),
    ).rejects.toThrow('Attendance device not found');
  });

  it('deleteDevice returns the full row incl. credentials (Prisma shape)', async () => {
    const { database } = makeDatabase(() => [deviceRow]);
    const service = makeService(makePrisma(), database, enabledFlags());
    const result = await inTenant(() => service.deleteDevice('dev-1'));
    expect(result).toEqual(deviceRow);
  });

  it('testConnection without host/port: BadRequest after repo read', async () => {
    const { database, calls } = makeDatabase(() => [
      { ...deviceRow, host: null, port: null },
    ]);
    const service = makeService(makePrisma(), database, enabledFlags());
    await expect(
      inTenant(() => service.testConnection('dev-1')),
    ).rejects.toThrow(
      'Device must have host and port configured before testing the connection.',
    );
    expect(calls).toHaveLength(1);
  });

  it('listMappings shapes employee.betterAuthUser.name from profiles', async () => {
    const { database } = makeDatabase((text) => {
      if (text.includes('SELECT d.id')) return [{ id: 'dev-1' }];
      if (text.includes('"DeviceEmployeeMapping" m')) {
        return [
          {
            tenantId: TENANT_ID,
            id: 'map-1',
            deviceId: 'dev-1',
            employeeId: 'emp-1',
            deviceEmployeeId: 'E1',
            createdAt: deviceRow.createdAt,
            updatedAt: deviceRow.updatedAt,
            empEmployeeId: 'EMP-001',
            empBetterAuthUserId: 'auth-1',
          },
        ];
      }
      return [
        {
          betterAuthUserId: 'auth-1',
          firstName: 'Ayesha',
          lastName: 'Rahman',
          email: 'a@example.com',
        },
      ];
    });
    const service = makeService(makePrisma(), database, enabledFlags());
    const result = await inTenant(() => service.listMappings('dev-1'));
    expect(result[0].employee).toEqual({
      employeeId: 'EMP-001',
      betterAuthUserId: 'auth-1',
      betterAuthUser: { name: 'Ayesha Rahman' },
    });
  });

  it('createMapping conflict pre-check: exact Conflict message, no insert', async () => {
    const { database, calls } = makeDatabase((text) => {
      if (text.includes('SELECT d.id')) return [{ id: 'dev-1' }];
      if (text.includes('FROM "Employee"')) {
        return [{ id: 'emp-1', attendanceMethod: 'MACHINE' }];
      }
      return [{ id: 'map-1' }];
    });
    const service = makeService(makePrisma(), database, enabledFlags());
    await expect(
      inTenant(() =>
        service.createMapping('dev-1', {
          employeeId: 'emp-1',
          deviceEmployeeId: 'E1',
        }),
      ),
    ).rejects.toThrow(
      'This device employee ID is already mapped to an employee.',
    );
    expect(calls.some((c) => c.text.startsWith('INSERT'))).toBe(false);
  });

  it('createMapping NONE method: exact BadRequest', async () => {
    const { database } = makeDatabase((text) => {
      if (text.includes('SELECT d.id')) return [{ id: 'dev-1' }];
      return [{ id: 'emp-1', attendanceMethod: 'NONE' }];
    });
    const service = makeService(makePrisma(), database, enabledFlags());
    await expect(
      inTenant(() =>
        service.createMapping('dev-1', {
          employeeId: 'emp-1',
          deviceEmployeeId: 'E1',
        }),
      ),
    ).rejects.toThrow('NONE method employees cannot be mapped to devices.');
  });

  it('createMapping unique race (23505): generic Conflict, P2002 twin', async () => {
    const { database } = makeDatabase((text) => {
      if (text.includes('SELECT d.id')) return [{ id: 'dev-1' }];
      if (text.includes('FROM "Employee"')) {
        return [{ id: 'emp-1', attendanceMethod: 'MACHINE' }];
      }
      if (text.startsWith('INSERT')) {
        throw Object.assign(new Error('duplicate key'), { code: '23505' });
      }
      return [];
    });
    const service = makeService(makePrisma(), database, enabledFlags());
    await expect(
      inTenant(() =>
        service.createMapping('dev-1', {
          employeeId: 'emp-1',
          deviceEmployeeId: 'E1',
        }),
      ),
    ).rejects.toThrow(
      'A mapping with the same device employee ID or employee already exists for this device.',
    );
  });

  it('deleteMapping missing: exact NotFound', async () => {
    const { database } = makeDatabase(() => []);
    const service = makeService(makePrisma(), database, enabledFlags());
    await expect(
      inTenant(() => service.deleteMapping('dev-1', 'map-9')),
    ).rejects.toThrow('Device mapping not found');
  });

  it('listEvents: status bound, items+total+page shape', async () => {
    const eventRow = {
      tenantId: TENANT_ID,
      id: 'ev-1',
      deviceId: 'dev-1',
      deviceEmployeeId: 'E1',
      employeeId: 'emp-1',
      eventType: 'CHECK_IN',
      occurredAt: new Date('2026-12-01T09:00:00.000Z'),
      rawPayload: null,
      idempotencyKey: 'dev-1:E1:1',
      status: 'UNMAPPED',
      ingestedAt: new Date('2026-12-01T09:01:00.000Z'),
    };
    const { database, calls } = makeDatabase((text) => {
      if (text.includes('SELECT d.id')) return [{ id: 'dev-1' }];
      if (text.includes('count(*)')) return [{ count: 1 }];
      return [eventRow];
    });
    const service = makeService(makePrisma(), database, enabledFlags());
    const result = await inTenant(() =>
      service.listEvents('dev-1', 'UNMAPPED', 1, 50),
    );
    expect(result).toEqual({
      items: [eventRow],
      total: 1,
      page: 1,
      perPage: 50,
    });
    expect(calls[1].params).toEqual([TENANT_ID, 'dev-1', 'UNMAPPED', 50, 0]);
  });
});

describe('AttendanceSettingsService Drizzle legs', () => {
  it('getSettings missing row: APP default, no create', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase(() => []);
    const service = new AttendanceSettingsService(
      prisma as never,
      database as never,
      enabledFlags(),
    );
    const result = await inTenant(() => service.getSettings());
    expect(result).toEqual({ id: 'global', mode: 'APP' });
    expect(calls[0].text).not.toContain('INSERT');
    expect(prisma.attendanceSettings.findFirst).not.toHaveBeenCalled();
  });

  it('updateSettings upserts on composite PK with updatedBy flag', async () => {
    const settingsRow = {
      tenantId: TENANT_ID,
      id: 'global',
      mode: 'BOTH',
      updatedById: 'user-1',
      createdAt: deviceRow.createdAt,
      updatedAt: deviceRow.updatedAt,
    };
    const { database, calls } = makeDatabase(() => [settingsRow]);
    const service = new AttendanceSettingsService(
      makePrisma() as never,
      database as never,
      enabledFlags(),
    );
    const result = await inTenant(() =>
      service.updateSettings('BOTH' as never, 'user-1'),
    );
    expect(result).toEqual(settingsRow);
    expect(calls[0].text).toContain('ON CONFLICT (tenant_id, id)');
    expect(calls[0].params).toEqual([
      TENANT_ID,
      'global',
      'BOTH',
      'user-1',
      true,
    ]);
  });

  it('default off: settings stay on Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const service = new AttendanceSettingsService(
      prisma as never,
      database as never,
      makeFlags({}),
    );
    await inTenant(() => service.getSettings());
    expect(prisma.attendanceSettings.findFirst).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });
});
