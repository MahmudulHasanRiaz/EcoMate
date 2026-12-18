import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import * as net from 'net';
import { PrismaService } from '../prisma/prisma.service';
import { EncryptionService } from '../common/utils/encryption';
import { HrAttendanceService } from '../hr-attendance/hr-attendance.service';
import { CreateAttendanceDeviceDto } from './dto/create-attendance-device.dto';
import { CreateDeviceMappingDto } from './dto/create-device-mapping.dto';
import { loadProfileDisplays } from '../common/identity/profile-display';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { AttendanceDevicesDrizzleRepository } from './attendance-devices-drizzle.repository';
import {
  AttendanceDeviceCredentialPresenceDrizzleRepository,
  selectAttendanceDeviceCredentialPresence,
} from './attendance-device-credential-presence-drizzle.repository';
import {
  AttendanceDeviceSyncStatusPresenceDrizzleRepository,
  selectAttendanceDeviceSyncStatusPresence,
} from './attendance-device-sync-status-presence-drizzle.repository';
import {
  AttendanceDeviceExistencePresenceDrizzleRepository,
  selectAttendanceDeviceExistencePresence,
} from './attendance-device-existence-presence-drizzle.repository';

type DeviceWhereUniqueInput = Prisma.AttendanceDeviceWhereUniqueInput;

const DEVICE_SAFE_SELECT = {
  id: true,
  name: true,
  deviceType: true,
  vendor: true,
  identifier: true,
  location: true,
  connectionMethod: true,
  host: true,
  port: true,
  enabled: true,
  syncStatus: true,
  lastSyncAt: true,
  lastSyncError: true,
  createdById: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.AttendanceDeviceSelect;

const EVENT_TYPES = [
  'CHECK_IN',
  'CHECK_OUT',
  'BREAK_START',
  'BREAK_END',
  'PUNCH',
];

const CSV_HEADER = 'deviceEmployeeId,eventType,occurredAt';

type ParsedEvent = {
  deviceEmployeeId: string;
  eventType: string;
  occurredAt: Date;
  occurredAtMs: number;
};

type IngestCounters = {
  total: number;
  ingested: number;
  duplicates: number;
  unmapped: number;
  skipped: number;
  failed: number;
};

@Injectable()
export class AttendanceDevicesService {
  private readonly probeTimeoutMs = 3000;
  private readonly drizzleCrud?: AttendanceDevicesDrizzleRepository;
  private readonly drizzleCredentialPresence?: AttendanceDeviceCredentialPresenceDrizzleRepository;
  private readonly drizzleSyncStatusPresence?: AttendanceDeviceSyncStatusPresenceDrizzleRepository;
  private readonly drizzleExistencePresence?: AttendanceDeviceExistencePresenceDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional (appended
   * after the existing params) so existing tests and any boot
   * without those modules keep working on the Prisma path
   * (fail-to-Prisma). AttendanceDevicesModule imports both;
   * construction never connects (lazy pool), so flag-off boot is
   * unchanged.
   */
  constructor(
    private readonly prisma: PrismaService,
    private readonly encryption: EncryptionService,
    private readonly hrAttendance: HrAttendanceService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    // Packet58-G shadow (OFF): device-existence-presence
    // dual-read compare only.
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleCrud = database
      ? new AttendanceDevicesDrizzleRepository(database)
      : undefined;
    this.drizzleCredentialPresence = database
      ? new AttendanceDeviceCredentialPresenceDrizzleRepository(database)
      : undefined;
    this.drizzleSyncStatusPresence = database
      ? new AttendanceDeviceSyncStatusPresenceDrizzleRepository(database)
      : undefined;
    this.drizzleExistencePresence = database
      ? new AttendanceDeviceExistencePresenceDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path selection (packet9 batch D, settings.writes pattern):
   * the closure-flag system is the only enable path —
   * 'attendance-devices.crud' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_ATTENDANCE_DEVICES_CRUD (+ optional tenant
   * cohort), gated by the DRIZZLE_DATABASE_ENABLED master switch.
   * Anything else — flags unwired, default off, master off, cohort
   * mismatch — is the Prisma path. Rollback is flipping the closure
   * flag off. Evaluated once per operation, never per query.
   *
   * Scope: device/mapping/event-list CRUD + settings (see the
   * repository header). ingestEvents stays on Prisma even with the
   * closure enabled — its PROCESSED leg writes through
   * HrAttendanceService, and splitting that operation across pools
   * is banned (PLAN-v3 §3.6).
   *
   * The cohort check uses the tenant from request context when one
   * is present; requireTenantId() runs only once Drizzle is
   * selected, so the Prisma path never gains a tenant-context
   * requirement it did not have. Enabled but no DatabaseService
   * wired throws instead of silently serving Prisma; a Drizzle
   * error likewise surfaces instead of falling back.
   *
   * The 'attendance-devices.crud' registry entry + env companions
   * land in the packet9 integration packet (not touched here; the
   * cast below goes away then); defaults off until then. The
   * flags-unwired short-circuit runs before getTenantContext() so
   * hand-constructed instances never touch tenant context on the
   * Prisma path.
   */
  private drizzle(): {
    repository: AttendanceDevicesDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled(
        'attendance-devices.crud' as ClosureKey,
        tenantId,
      )
    ) {
      return null;
    }
    if (!this.drizzleCrud) {
      throw new Error(
        'Closure "attendance-devices.crud" is enabled but ' +
          'DatabaseService is not wired into AttendanceDevicesModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleCrud, tenantId: requireTenantId() };
  }

  /**
   * Packet50-C 'attendance-devices.credential-presence'
   * (flag OFF, fail-to-Prisma): create/update/delete device
   * legs only, taking precedence over 'attendance-devices.crud'
   * for them — credential write-only on create, presence
   * boolean in SQL, stored value never selected (delete no
   * longer returns it). Context-less / flags-unwired stays
   * Prisma; enabled-but-unwired throws (selector).
   */
  private drizzleCredentialPresenceSel() {
    return selectAttendanceDeviceCredentialPresence(
      this.drizzleCredentialPresence,
      this.flags,
    );
  }

  /**
   * Packet51-C 'attendance-devices.sync-status-presence'
   * (flag OFF, fail-to-Prisma): testConnection/syncDevice
   * whole operations only, taking precedence over
   * 'attendance-devices.crud' for them — device read and
   * status writes presence-only, stored credential never
   * selected; the TCP probe stays shared outside any tx.
   * Context-less / flags-unwired stays Prisma;
   * enabled-but-unwired throws (selector).
   */
  private drizzleSyncStatusPresenceSel() {
    return selectAttendanceDeviceSyncStatusPresence(
      this.drizzleSyncStatusPresence,
      this.flags,
    );
  }

  /**
   * Packet52-C 'attendance-devices.device-existence-presence'
   * (flag OFF, fail-to-Prisma): the requireDevice existence
   * gate for listMappings/createMapping/listEvents on the
   * Prisma path (crud checks id-only in its own tx and
   * keeps precedence there) and ingestEvents (Prisma
   * whole-op) — presence boolean in SQL, stored credential
   * never selected. Context-less / flags-unwired stays
   * Prisma; enabled-but-unwired throws (selector).
   */
  private drizzleExistencePresenceSel() {
    return selectAttendanceDeviceExistencePresence(
      this.drizzleExistencePresence,
      this.flags,
    );
  }

  async listDevices() {
    const drizzle = this.drizzle();
    if (drizzle) {
      return drizzle.repository.listDevices(drizzle.tenantId);
    }
    const devices = await this.prisma.attendanceDevice.findMany({
      select: {
        ...DEVICE_SAFE_SELECT,
        _count: { select: { mappings: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const deviceIds = (devices as any[]).map((d) => d.id);

    // G-13: batch-unmapped counts in a single query
    const unmappedCounts = deviceIds.length
      ? await this.prisma.rawAttendanceEvent.groupBy({
          by: ['deviceId'],
          where: { deviceId: { in: deviceIds }, status: 'UNMAPPED' as any },
          _count: { id: true },
        })
      : [];

    const countMap = new Map<string, number>();
    for (const row of unmappedCounts) {
      if (row.deviceId) countMap.set(row.deviceId, row._count.id);
    }

    return (
      devices as Array<
        Record<string, unknown> & {
          credentialsEncrypted?: unknown;
          _count: { mappings: number };
        }
      >
    ).map(({ _count, credentialsEncrypted: _omit, ...device }) => ({
      ...device,
      mappingCount: _count.mappings,
      unmappedEventCount: countMap.get((device as any).id) ?? 0,
    }));
  }

  async createDevice(dto: CreateAttendanceDeviceDto, actorId?: string) {
    const data: Prisma.AttendanceDeviceCreateInput = {
      name: dto.name,
      deviceType: dto.deviceType,
      vendor: dto.vendor,
      identifier: dto.identifier,
      location: dto.location,
      connectionMethod: dto.connectionMethod ?? 'API',
      host: dto.host,
      port: dto.port,
      enabled: dto.enabled,
      syncStatus: 'IDLE',
      createdById: actorId,
    };
    if (dto.credentialsEncrypted) {
      data.credentialsEncrypted = this.encryption.encrypt(
        dto.credentialsEncrypted,
      );
    }
    const presence = this.drizzleCredentialPresenceSel();
    if (presence) {
      return presence.repository.createDevice(presence.tenantId, {
        name: data.name,
        deviceType: data.deviceType,
        vendor: data.vendor as string | undefined,
        identifier: data.identifier as string | undefined,
        location: data.location as string | undefined,
        connectionMethod: data.connectionMethod as string,
        host: data.host as string | undefined,
        port: data.port as number | undefined,
        enabled: data.enabled as boolean | undefined,
        syncStatus: data.syncStatus as string,
        credentialsEncrypted: data.credentialsEncrypted as string | undefined,
        createdById: data.createdById as string | undefined,
      });
    }
    const drizzle = this.drizzle();
    const created = drizzle
      ? await drizzle.repository.createDevice(drizzle.tenantId, {
          name: data.name,
          deviceType: data.deviceType,
          vendor: data.vendor as string | undefined,
          identifier: data.identifier as string | undefined,
          location: data.location as string | undefined,
          connectionMethod: data.connectionMethod as string,
          host: data.host as string | undefined,
          port: data.port as number | undefined,
          enabled: data.enabled as boolean | undefined,
          syncStatus: data.syncStatus as string,
          credentialsEncrypted: data.credentialsEncrypted as string | undefined,
          createdById: data.createdById as string | undefined,
        })
      : await this.prisma.attendanceDevice.create({ data });
    const { credentialsEncrypted: _omit, ...safe } = created as any;
    return safe;
  }

  async updateDevice(id: string, dto: Record<string, any>) {
    const presence = this.drizzleCredentialPresenceSel();
    if (presence) {
      const {
        syncStatus: _omitStatus,
        credentialsEncrypted: _omitCreds,
        ...rest
      } = dto as any;
      const updated = await presence.repository.updateDevice(
        presence.tenantId,
        id,
        rest,
      );
      if (!updated) {
        throw new NotFoundException('Attendance device not found');
      }
      return updated;
    }
    const drizzle = this.drizzle();
    if (drizzle) {
      const {
        syncStatus: _omitStatus,
        credentialsEncrypted: _omitCreds,
        ...rest
      } = dto as any;
      const updated = await drizzle.repository.updateDevice(
        drizzle.tenantId,
        id,
        rest,
      );
      if (!updated) {
        throw new NotFoundException('Attendance device not found');
      }
      const { credentialsEncrypted: _omit, ...safe } = updated as any;
      return safe;
    }
    await this.requireExistingDevicePresence(id);
    const {
      syncStatus: _omitStatus,
      credentialsEncrypted: _omitCreds,
      ...rest
    } = dto as any;
    const updated = await this.prisma.attendanceDevice.update({
      where: { id },
      data: rest,
    });
    const { credentialsEncrypted: _omit, ...safe } = updated as any;
    return safe;
  }

  async deleteDevice(id: string) {
    const presence = this.drizzleCredentialPresenceSel();
    if (presence) {
      const deleted = await presence.repository.deleteDevice(
        presence.tenantId,
        id,
      );
      if (!deleted) {
        throw new NotFoundException('Attendance device not found');
      }
      return deleted;
    }
    const drizzle = this.drizzle();
    if (drizzle) {
      const deleted = await drizzle.repository.deleteDevice(
        drizzle.tenantId,
        id,
      );
      if (!deleted) {
        throw new NotFoundException('Attendance device not found');
      }
      return deleted;
    }
    await this.requireExistingDevicePresence(id);
    return this.prisma.attendanceDevice.delete({ where: { id } });
  }

  async testConnection(id: string) {
    const presence = this.drizzleSyncStatusPresenceSel();
    const drizzle = presence ? null : this.drizzle();
    const device = await this.requireDeviceForSync(id, presence, drizzle);
    if (!device.host || !device.port) {
      throw new BadRequestException(
        'Device must have host and port configured before testing the connection.',
      );
    }
    try {
      await this.probeTcp(device.host, device.port);
    } catch (err: any) {
      const error = err?.message ?? 'Connection failed';
      await this.writeSyncState(
        id,
        drizzle,
        { syncStatus: 'DISCONNECTED', lastSyncError: error },
        presence,
      );
      return { syncStatus: 'DISCONNECTED', error };
    }
    await this.writeSyncState(
      id,
      drizzle,
      { syncStatus: 'CONNECTED', lastSyncError: null },
      presence,
    );
    return { syncStatus: 'CONNECTED', lastSyncAt: device.lastSyncAt };
  }

  async syncDevice(id: string) {
    const presence = this.drizzleSyncStatusPresenceSel();
    const drizzle = presence ? null : this.drizzle();
    const device = await this.requireDeviceForSync(id, presence, drizzle);
    if (!device.host || !device.port) {
      throw new BadRequestException(
        'Device must have host and port configured before syncing.',
      );
    }
    await this.writeSyncState(
      id,
      drizzle,
      { syncStatus: 'SYNCING', lastSyncError: null },
      presence,
    );
    try {
      await this.probeTcp(device.host, device.port);
    } catch (err: any) {
      const error = err?.message ?? 'Connection failed';
      await this.writeSyncState(
        id,
        drizzle,
        { syncStatus: 'FAILED', lastSyncError: error },
        presence,
      );
      return { syncStatus: 'FAILED', error };
    }
    const lastSyncAt = new Date(Date.now());
    await this.writeSyncState(
      id,
      drizzle,
      { syncStatus: 'CONNECTED', lastSyncAt },
      presence,
    );
    return { syncStatus: 'CONNECTED', lastSyncAt };
  }

  async listMappings(deviceId: string) {
    const drizzle = this.drizzle();
    let mappings: any[];
    let displays: Map<string, { name: string }>;
    if (drizzle) {
      const result = await drizzle.repository.listMappings(
        drizzle.tenantId,
        deviceId,
      );
      if (!result) {
        throw new NotFoundException('Attendance device not found');
      }
      mappings = result.mappings;
      displays = new Map(
        result.profiles
          .filter((row) => row.betterAuthUserId)
          .map((row) => [
            row.betterAuthUserId as string,
            {
              name: `${row.firstName ?? ''} ${row.lastName ?? ''}`.trim(),
            },
          ]),
      );
    } else {
      await this.requireDeviceGate(deviceId);
      mappings = await this.prisma.deviceEmployeeMapping.findMany({
        where: { deviceId },
        include: {
          employee: {
            select: { employeeId: true, betterAuthUserId: true },
          },
        },
        orderBy: { createdAt: 'desc' },
      });
      // Names live on UserProfile now — re-attach the
      // `employee.betterAuthUser.name` shape the admin device page reads
      // (tenant BA row deleted).
      displays = await loadProfileDisplays(
        this.prisma,
        mappings
          .map((m) => m.employee?.betterAuthUserId)
          .filter(Boolean) as string[],
      );
    }
    return mappings.map((m: any) => ({
      ...m,
      employee: m.employee
        ? {
            ...m.employee,
            betterAuthUser: {
              name: displays.get(m.employee.betterAuthUserId)?.name ?? '',
            },
          }
        : m.employee,
    }));
  }

  async createMapping(deviceId: string, dto: CreateDeviceMappingDto) {
    const drizzle = this.drizzle();
    if (drizzle) {
      try {
        const outcome = await drizzle.repository.createMapping(
          drizzle.tenantId,
          deviceId,
          dto.employeeId,
          dto.deviceEmployeeId,
        );
        switch (outcome.kind) {
          case 'created':
            return outcome.mapping;
          case 'device-not-found':
            throw new NotFoundException('Attendance device not found');
          case 'employee-not-found':
            throw new NotFoundException('Employee not found');
          case 'none-method':
            throw new BadRequestException(
              'NONE method employees cannot be mapped to devices.',
            );
          case 'conflict-device-employee':
            throw new ConflictException(
              'This device employee ID is already mapped to an employee.',
            );
          case 'conflict-employee':
            throw new ConflictException(
              'This employee is already mapped to this device.',
            );
        }
      } catch (err: any) {
        // Unique-index race past the in-tx pre-checks: SQLSTATE
        // 23505 is the Drizzle-path twin of Prisma's P2002 below.
        if (err?.code === '23505') {
          throw new ConflictException(
            'A mapping with the same device employee ID or employee already exists for this device.',
          );
        }
        throw err;
      }
    }
    await this.requireDeviceGate(deviceId);
    const employee = await this.prisma.employee.findFirst({
      where: { id: dto.employeeId },
      select: { id: true, attendanceMethod: true },
    });
    if (!employee) {
      throw new NotFoundException('Employee not found');
    }
    if (employee.attendanceMethod === 'NONE') {
      throw new BadRequestException(
        'NONE method employees cannot be mapped to devices.',
      );
    }
    const byDeviceEmployee = await this.prisma.deviceEmployeeMapping.findFirst({
      where: {
        deviceId,
        deviceEmployeeId: dto.deviceEmployeeId,
      },
    });
    if (byDeviceEmployee) {
      throw new ConflictException(
        'This device employee ID is already mapped to an employee.',
      );
    }
    const byEmployee = await this.prisma.deviceEmployeeMapping.findFirst({
      where: { deviceId, employeeId: dto.employeeId },
    });
    if (byEmployee) {
      throw new ConflictException(
        'This employee is already mapped to this device.',
      );
    }
    try {
      return await this.prisma.deviceEmployeeMapping.create({
        data: {
          deviceId,
          employeeId: dto.employeeId,
          deviceEmployeeId: dto.deviceEmployeeId,
        },
      });
    } catch (err: any) {
      if (err?.code === 'P2002') {
        throw new ConflictException(
          'A mapping with the same device employee ID or employee already exists for this device.',
        );
      }
      throw err;
    }
  }

  async deleteMapping(deviceId: string, mappingId: string) {
    const drizzle = this.drizzle();
    if (drizzle) {
      const deleted = await drizzle.repository.deleteMapping(
        drizzle.tenantId,
        deviceId,
        mappingId,
      );
      if (!deleted) {
        throw new NotFoundException('Device mapping not found');
      }
      return { deleted: true };
    }
    const res = await this.prisma.deviceEmployeeMapping.deleteMany({
      where: { id: mappingId, deviceId },
    });
    if (res.count === 0) {
      throw new NotFoundException('Device mapping not found');
    }
    return { deleted: true };
  }

  async ingestEvents(deviceId: string, body: { events?: any[] } | string) {
    await this.requireDeviceGate(deviceId);
    const { events, malformed } = this.parseEvents(body);
    const counters: IngestCounters = {
      total: events.length + malformed,
      ingested: 0,
      duplicates: 0,
      unmapped: 0,
      skipped: 0,
      failed: malformed,
    };
    for (const event of events) {
      const idempotencyKey = this.idempotencyKey(deviceId, event);
      const existing = await this.prisma.rawAttendanceEvent.findFirst({
        where: { idempotencyKey },
        select: { id: true },
      });
      if (existing) {
        counters.duplicates += 1;
        continue;
      }
      const mapping = await this.prisma.deviceEmployeeMapping.findFirst({
        where: { deviceId, deviceEmployeeId: event.deviceEmployeeId },
        select: {
          employeeId: true,
          employee: { select: { attendanceMethod: true } },
        },
      });
      if (!mapping) {
        const parked = await this.persistRaw(
          event,
          deviceId,
          idempotencyKey,
          'UNMAPPED',
        );
        if (!parked) {
          counters.duplicates += 1;
          continue;
        }
        counters.unmapped += 1;
        continue;
      }
      if (mapping.employee.attendanceMethod === 'NONE') {
        const parked = await this.persistRaw(
          event,
          deviceId,
          idempotencyKey,
          'SKIPPED',
          mapping.employeeId,
        );
        if (!parked) {
          counters.duplicates += 1;
          continue;
        }
        counters.skipped += 1;
        continue;
      }
      try {
        await this.hrAttendance.ingestMachineEvent(
          mapping.employeeId,
          deviceId,
          event.eventType as any,
          event.occurredAt,
        );
      } catch (err: any) {
        const message =
          err instanceof Error ? err.message : 'Unknown ingestion error';
        const parked = await this.persistRaw(
          event,
          deviceId,
          idempotencyKey,
          'FAILED',
          mapping.employeeId,
          { error: message },
        );
        if (!parked) {
          counters.duplicates += 1;
          continue;
        }
        counters.failed += 1;
        continue;
      }
      const parked = await this.persistRaw(
        event,
        deviceId,
        idempotencyKey,
        'PROCESSED',
        mapping.employeeId,
      );
      if (!parked) {
        counters.duplicates += 1;
        continue;
      }
      counters.ingested += 1;
    }
    return counters;
  }

  async listEvents(deviceId: string, status?: string, page = 1, perPage = 50) {
    const safePerPage = Math.min(Math.max(perPage, 1), 100);
    const safePage = Math.max(page, 1);
    const drizzle = this.drizzle();
    if (drizzle) {
      const result = await drizzle.repository.listEvents(
        drizzle.tenantId,
        deviceId,
        status,
        (safePage - 1) * safePerPage,
        safePerPage,
      );
      if (!result) {
        throw new NotFoundException('Attendance device not found');
      }
      return {
        items: result.items,
        total: result.total,
        page: safePage,
        perPage: safePerPage,
      };
    }
    await this.requireDeviceGate(deviceId);
    const where: Prisma.RawAttendanceEventWhereInput = { deviceId };
    if (status) where.status = status as any;
    const [items, total] = await Promise.all([
      this.prisma.rawAttendanceEvent.findMany({
        where,
        orderBy: { occurredAt: 'desc' },
        skip: (safePage - 1) * safePerPage,
        take: safePerPage,
      }),
      this.prisma.rawAttendanceEvent.count({ where }),
    ]);
    return { items, total, page: safePage, perPage: safePerPage };
  }

  // ------------------------------------------------------------------
  // Internals
  // ------------------------------------------------------------------

  private async requireDevice(
    id: string,
    drizzle?: ReturnType<AttendanceDevicesService['drizzle']>,
  ) {
    // No selection passed (ingestEvents) = Prisma, always: ingest is
    // outside this closure (see drizzle() doc).
    const device = drizzle
      ? await drizzle.repository.findDevice(drizzle.tenantId, id)
      : await this.prisma.attendanceDevice.findFirst({
          where: { id },
        });
    if (!device) {
      throw new NotFoundException('Attendance device not found');
    }
    return device;
  }

  /** Packet51-C requireDevice leg: presence-only read or 404. */
  private async requireDevicePresence(
    id: string,
    presence: NonNullable<
      ReturnType<AttendanceDevicesService['drizzleSyncStatusPresenceSel']>
    >,
  ) {
    const device = await presence.repository.findDeviceForSync(
      presence.tenantId,
      id,
    );
    if (!device) {
      throw new NotFoundException('Attendance device not found');
    }
    return device;
  }

  /**
   * Packet60-G shadow (OFF): sync device read leg only —
   * id/host/port/lastSyncAt/hasCredentials dual-read compare
   * on the Prisma path (Prisma leg projected, stored
   * credential never compared); status writes + TCP probe
   * never dual-executed. Presence/crud selections keep
   * their exact legs.
   */
  private async requireDeviceForSync(
    id: string,
    presence: ReturnType<
      AttendanceDevicesService['drizzleSyncStatusPresenceSel']
    >,
    drizzle: ReturnType<AttendanceDevicesService['drizzle']>,
  ) {
    if (presence) return this.requireDevicePresence(id, presence);
    if (drizzle) return this.requireDevice(id, drizzle);
    const prismaLeg = async () => {
      const row = await this.prisma.attendanceDevice.findFirst({
        where: { id },
      });
      return row
        ? {
            id: row.id,
            host: row.host,
            port: row.port,
            lastSyncAt: row.lastSyncAt,
            hasCredentials: Boolean(row.credentialsEncrypted),
          }
        : null;
    };
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleSyncStatusPresence;
    const device =
      (await shadowReadOrNull(
        this.shadow,
        'attendance-devices.sync-status-presence',
        tenantId,
        prismaLeg,
        repo && tenantId ? () => repo.findDeviceForSync(tenantId, id) : null,
      )) ?? (await prismaLeg());
    if (!device) {
      throw new NotFoundException('Attendance device not found');
    }
    return device;
  }

  /**
   * Packet61-G shadow (OFF): update/delete existing-probe
   * read leg only — id/hasCredentials dual-read compare
   * (Prisma leg projected/redacted, stored credential
   * never compared); device create/update/delete writes
   * never dual-executed. Presence/crud selections return
   * before this probe, exactly as before.
   */
  private async requireExistingDevicePresence(id: string) {
    const prismaLeg = async () => {
      const row = await this.prisma.attendanceDevice.findFirst({
        where: { id },
      });
      return row
        ? { id: row.id, hasCredentials: Boolean(row.credentialsEncrypted) }
        : null;
    };
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleCredentialPresence;
    const existing =
      (await shadowReadOrNull(
        this.shadow,
        'attendance-devices.credential-presence',
        tenantId,
        prismaLeg,
        repo && tenantId
          ? () => repo.findDevicePresence(tenantId, id)
          : null,
      )) ?? (await prismaLeg());
    if (!existing) {
      throw new NotFoundException('Attendance device not found');
    }
    return existing;
  }

  /**
   * Packet52-C existence gate: presence-only read when the
   * closure is on, exact Prisma requireDevice otherwise.
   * Callers consume no device field beyond existence.
   */
  private async requireDeviceGate(id: string) {
    const presence = this.drizzleExistencePresenceSel();
    if (!presence) {
      // Packet58-G shadow (OFF): id/hasCredentials presence
      // dual-read compare (Prisma leg projected/redacted
      // before compare, stored credential never compared);
      // mapping/ingest writes never dual-executed. Prisma
      // leg stays the exact requireDevice existence read.
      const prismaLeg = async () => {
        const row = await this.prisma.attendanceDevice.findFirst({
          where: { id },
        });
        return row
          ? { id: row.id, hasCredentials: Boolean(row.credentialsEncrypted) }
          : null;
      };
      const tenantId = getTenantContext()?.tenantId;
      const repo = this.drizzleExistencePresence;
      const gated =
        (await shadowReadOrNull(
          this.shadow,
          'attendance-devices.device-existence-presence',
          tenantId,
          prismaLeg,
          repo && tenantId
            ? () => repo.findDeviceExistence(tenantId, id)
            : null,
        )) ?? (await prismaLeg());
      if (!gated) {
        throw new NotFoundException('Attendance device not found');
      }
      return gated;
    }
    const device = await presence.repository.findDeviceExistence(
      presence.tenantId,
      id,
    );
    if (!device) {
      throw new NotFoundException('Attendance device not found');
    }
    return device;
  }

  /**
   * testConnection/syncDevice status write on the selected path.
   * The TCP probe runs between the device read and this write,
   * outside any transaction, on both paths.
   */
  private async writeSyncState(
    id: string,
    drizzle: ReturnType<AttendanceDevicesService['drizzle']>,
    fields: {
      syncStatus: string;
      lastSyncError?: string | null;
      lastSyncAt?: Date;
    },
    presence?: ReturnType<
      AttendanceDevicesService['drizzleSyncStatusPresenceSel']
    >,
  ) {
    if (presence) {
      const updated = await presence.repository.updateSyncState(
        presence.tenantId,
        id,
        fields,
      );
      if (!updated) {
        // Deleted between read and write: pinned packet51-C
        // divergence (Prisma P2025 / crud silent no-op).
        throw new NotFoundException('Attendance device not found');
      }
    } else if (drizzle) {
      await drizzle.repository.updateSyncState(drizzle.tenantId, id, fields);
    } else {
      await this.prisma.attendanceDevice.update({
        where: { id },
        data: fields as any,
      });
    }
  }

  private probeTcp(host: string, port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = new net.Socket();
      const fail = (err: Error) => {
        socket.destroy();
        reject(err);
      };
      socket.setTimeout(this.probeTimeoutMs);
      socket.once('connect', () => {
        socket.destroy();
        resolve();
      });
      socket.once('timeout', () =>
        fail(new Error(`Connection timed out after ${this.probeTimeoutMs}ms`)),
      );
      socket.once('error', (err) => fail(err));
      socket.connect(port, host);
    });
  }

  private idempotencyKey(deviceId: string, event: ParsedEvent) {
    return `${deviceId}:${event.deviceEmployeeId}:${event.occurredAtMs}`;
  }

  private parseEvents(body: { events?: any[] } | string): {
    events: ParsedEvent[];
    malformed: number;
  } {
    if (typeof body === 'string') {
      return this.parseCsv(body);
    }
    if (!Array.isArray(body?.events)) {
      throw new BadRequestException(
        'Expected JSON body { events: [...] } or CSV text.',
      );
    }
    const events: ParsedEvent[] = [];
    let malformed = 0;
    for (const raw of body.events) {
      const event = this.parseSingleEvent(raw);
      if (event) events.push(event);
      else malformed += 1;
    }
    return { events, malformed };
  }

  private parseCsv(text: string): { events: ParsedEvent[]; malformed: number } {
    const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
    if (lines.length === 0 || lines[0]?.trim() !== CSV_HEADER) {
      throw new BadRequestException(
        `CSV must start with header: ${CSV_HEADER}`,
      );
    }
    const events: ParsedEvent[] = [];
    let malformed = 0;
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line) continue;
      const cols = line.split(',');
      if (cols.length < 3) continue;
      const event = this.parseSingleEvent({
        deviceEmployeeId: cols[0],
        eventType: cols[1],
        occurredAt: cols[2],
      });
      if (event) events.push(event);
      else malformed += 1;
    }
    return { events, malformed };
  }

  private parseSingleEvent(raw: any): ParsedEvent | null {
    const occurredAtMs = Date.parse(raw?.occurredAt);
    if (
      !raw?.deviceEmployeeId ||
      typeof raw.deviceEmployeeId !== 'string' ||
      !EVENT_TYPES.includes(raw?.eventType) ||
      !Number.isFinite(occurredAtMs)
    ) {
      return null;
    }
    return {
      deviceEmployeeId: raw.deviceEmployeeId,
      eventType: raw.eventType,
      occurredAt: new Date(occurredAtMs),
      occurredAtMs,
    };
  }

  private async persistRaw(
    event: ParsedEvent,
    deviceId: string,
    idempotencyKey: string,
    status: 'UNMAPPED' | 'SKIPPED' | 'PROCESSED' | 'FAILED',
    employeeId?: string,
    rawPayload?: Record<string, unknown>,
  ) {
    try {
      return await this.prisma.rawAttendanceEvent.create({
        data: {
          deviceId,
          deviceEmployeeId: event.deviceEmployeeId,
          employeeId,
          eventType: event.eventType as any,
          occurredAt: event.occurredAt,
          rawPayload: rawPayload as Prisma.InputJsonValue | undefined,
          idempotencyKey,
          status,
        },
      });
    } catch (err: any) {
      if (err?.code === 'P2002') return null;
      throw err;
    }
  }
}
