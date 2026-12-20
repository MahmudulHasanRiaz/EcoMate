import { Inject, Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AttendanceModeSetting } from '../database/shared-types';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  AttendanceDevicesDrizzleRepository,
} from './attendance-devices-drizzle.repository';

@Injectable()
export class AttendanceSettingsService {
  private readonly drizzleCrud?: AttendanceDevicesDrizzleRepository;

  /**
   * DatabaseService/ClosureFlagsService optional (fail-to-Prisma),
   * same contract as AttendanceDevicesService: settings ride the
   * 'attendance-devices.crud' closure (packet9 batch D). Registry
   * entry + env companions land in the packet9 integration packet;
   * the cast below goes away then. Defaults off.
   */
  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleCrud = database
      ? new AttendanceDevicesDrizzleRepository(database)
      : undefined;
  }

  private drizzle(): {
    repository: AttendanceDevicesDrizzleRepository;
    tenantId: string;
  } {
    
    const tenantId = getTenantContext()?.tenantId;
    
    if (!this.drizzleCrud) {
      throw new Error(
        'Closure "attendance-devices.crud" is enabled but ' +
          'DatabaseService is not wired into AttendanceDevicesModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleCrud, tenantId: requireTenantId() };
  }

  async getSettings() {
    const drizzle = this.drizzle();
    const settings = (await drizzle.repository.findSettings(drizzle.tenantId));
    if (!settings) {
      return { id: 'global', mode: 'APP' as const };
    }
    return settings;
  }

  async updateSettings(mode: AttendanceModeSetting, updatedById?: string) {
    const drizzle = this.drizzle();
    {
      return drizzle.repository.upsertSettings(
        drizzle.tenantId,
        mode,
        updatedById,
      );
    }
  }
}
