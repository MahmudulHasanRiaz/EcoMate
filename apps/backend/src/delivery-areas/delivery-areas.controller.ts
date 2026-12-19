import {
  Controller,
  Get,
  Inject,
  Optional,
  Param,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CacheService } from '../cache/cache.service';
import { Public } from '../common/decorators/public.decorator';
import { BD_DISTRICTS } from './data/bd-districts';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { DeliveryAreasDrizzleRepository } from './delivery-areas-drizzle.repository';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';

const CHARGES_CACHE_KEY = 'delivery_areas:district_charges';
const CHARGES_CACHE_TTL = 600_000;

@Controller('delivery-areas')
export class DeliveryAreasController {
  private readonly logger = new Logger(DeliveryAreasController.name);
  private readonly drizzleReads?: DeliveryAreasDrizzleRepository;

  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new DeliveryAreasDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path selection (packet13e, tags pattern): 'delivery-areas.reads'
   * via closure flags only, fail-to-Prisma otherwise. Enabled but
   * DatabaseService unwired throws (caught by getCachedCharges' existing
   * catch, which logs and propagates).
   * Registry entry + env companions land in the integration packet.
   */
  private drizzleRead(): {
    repository: DeliveryAreasDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('delivery-areas.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "delivery-areas.reads" is enabled but DatabaseService ' +
          'is not wired into DeliveryAreasModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  @Public()
  @Get('districts')
  async getDistricts() {
    const charges = await this.getCachedCharges();

    return BD_DISTRICTS.map((d) => ({
      name: d.name,
      nameBn: d.nameBn,
      charge: charges[d.name] ?? null,
      thanaCount: d.thanas.length,
    })).sort((a, b) => a.name.localeCompare(b.name));
  }

  private async getCachedCharges(): Promise<Record<string, number>> {
    const cached =
      await this.cache.get<Record<string, number>>(CHARGES_CACHE_KEY);
    if (cached) return cached;

    try {
      const drizzle = this.drizzleRead();
      // Packet49-G shadow dual-read (delivery-areas.reads), OFF
      // default; public route w/o tenant never shadows, cache
      // hit above bypasses both reads (existing behaviour).
      const prismaRead = () =>
        this.prisma.systemSetting.findFirst({
          where: { key: 'district_charges' },
        });
      const repo = this.drizzleReads;
      const tenantId = getTenantContext()?.tenantId;
      const chargesRaw = drizzle
        ? await drizzle.repository.settingByKey(
            drizzle.tenantId,
            'district_charges',
          )
        : await (shadowReadOrNull(
            this.shadow,
            'delivery-areas.reads',
            tenantId,
            prismaRead,
            repo && tenantId
              ? () => repo.settingByKey(tenantId, 'district_charges')
              : null,
          ) ?? prismaRead());
      const charges: Record<string, number> = {};
      if (chargesRaw) {
        Object.assign(charges, JSON.parse(chargesRaw.value));
      }
      await this.cache.set(CHARGES_CACHE_KEY, charges, CHARGES_CACHE_TTL);
      return charges;
    } catch (err) {
      // Never silently return {}: checkout would show every district
      // charge as null with no trace. Log and propagate so the failure
      // is visible (and not cached as an empty charge table).
      this.logger.error(
        `Failed to load district delivery charges: ${
          err instanceof Error ? err.message : String(err)
        }`,
        err instanceof Error ? err.stack : undefined,
      );
      throw err;
    }
  }

  @Public()
  @Get('districts/:district/thanas')
  getThanas(@Param('district') district: string) {
    const found = BD_DISTRICTS.find(
      (d) =>
        d.name.toLowerCase() === decodeURIComponent(district).toLowerCase(),
    );
    if (!found) throw new NotFoundException('District not found');
    return found.thanas
      .map((t) => ({ name: t.name, nameBn: t.nameBn }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
}
