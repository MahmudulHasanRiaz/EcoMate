import { Inject, Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
} from '../database/flags';
import { BlockSettingsDto } from './dto/block-settings.dto';
import {
  getTenantContext,
  requireTenantId,
  tenantCompound,
} from '../tenancy/tenant-context';
import { BlockSettingsDrizzleRepository } from './block-settings-drizzle.repository';

const DEFAULT_SETTINGS = {
  phoneOrderRestriction: {
    maxOrders: 3,
    timeWindowMinutes: 60,
    blockDurationMinutes: 1440,
  },
  ipOrderRestriction: {
    maxOrders: 10,
    timeWindowMinutes: 60,
    blockDurationMinutes: 1440,
  },
  autoBlock: {
    failedLoginThreshold: 5,
    failedLoginWindowMinutes: 10,
    autoFullBlockIp: true,
    autoOrderBlockIp: true,
    autoOrderBlockPhone: true,
  },
  // WordPress companion plugin (Boss 2026-12-09): features that must run
  // inside WordPress after SaaS connection. Order restriction mode is
  // tenant-selectable: 'global' judges against the tenant's full EcoMate
  // order list via the signed bridge; 'site_only' lets the plugin judge
  // against that WordPress site's local orders only (Jannat Fashion pattern).
  wordpressCompanion: {
    orderRestriction: {
      enabled: false,
      mode: 'global',
      maxOrders: 1,
      timeWindowMinutes: 1440,
      message: '',
      supportPhone: '',
    },
    incompleteCapture: { enabled: true },
    phoneValidation: { enabled: true },
    codCeiling: { enabled: false, maxAmount: 0 },
  },
  blockMessages: {
    orderBlockPhone: {
      title: 'Order Blocked',
      message:
        'Your phone number has been temporarily blocked. Please contact support for assistance.',
      ctaLabel: 'Call Support',
      ctaAction: 'tel:01700000000',
    },
    orderBlockIp: {
      title: 'Order Restricted',
      message: 'Orders from your IP address are temporarily restricted.',
      ctaLabel: 'Need Help?',
      ctaAction: 'tel:01700000000',
    },
    fullBlockIp: {
      title: 'Access Denied',
      message: 'Your IP address has been blocked. Please contact support.',
      ctaLabel: 'Contact Support',
      ctaAction: 'tel:01700000000',
    },
  },
};

@Injectable()
export class BlockSettingsService {
  private readonly drizzleReads?: BlockSettingsDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional so existing
   * tests and any boot without those modules keep working on the
   * Prisma path (fail-to-Prisma). BlockSettingsModule imports both;
   * construction never connects (lazy pool), so flag-off boot is
   * unchanged.
   */
  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleReads = database
      ? new BlockSettingsDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet6, tags pattern): the
   * closure-flag system is the only enable path —
   * 'block-settings.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_BLOCK_SETTINGS_READS (+ optional tenant cohort),
   * gated by the DRIZZLE_DATABASE_ENABLED master switch. Anything
   * else — flags unwired, default off, master off, cohort mismatch —
   * is the Prisma path. Rollback is flipping the closure flag off.
   *
   * The cohort check uses the tenant from request context when one
   * is present (cohort configured + no tenant = off, per closure-flag
   * semantics); requireTenantId() runs only once Drizzle is selected,
   * for the query itself, so the Prisma path never gains a tenant-
   * context requirement it did not have. Enabled but no
   * DatabaseService wired is a misconfiguration and throws — silently
   * serving Prisma would mask it, and a Drizzle error likewise
   * surfaces instead of falling back. The one deliberate fall-through
   * is a missing row (see getSettings), which is a null result, not
   * an error. updateSettings' upsert stays on Prisma; its internal
   * getSettings() read leg follows this same selection.
   *
   * 'block-settings.reads' is registered in
   * closure-flags.registry.ts with env companions by the coordinator
   * (packet6 integration); defaults off.
   */
  private drizzleRead(): {
    repository: BlockSettingsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('block-settings.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "block-settings.reads" is enabled but DatabaseService ' +
          'is not wired into BlockSettingsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  async getSettings() {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      const row = await drizzle.repository.findSingleton(drizzle.tenantId);
      if (row) {
        // Merge defaults under stored data so settings added after a
        // tenant's row was created (e.g. wordpressCompanion) appear
        // without a migration — identical merge to the Prisma leg.
        return this.deepMerge(
          JSON.parse(JSON.stringify(DEFAULT_SETTINGS)),
          row.data,
        ) as typeof DEFAULT_SETTINGS;
      }
      // Missing row: fall through to the untouched Prisma path below,
      // whose findFirst + create-with-defaults is the ONLY creation
      // route. The Drizzle leg never inserts, so first-read creation
      // (payload, tenant fill, concurrent-create race) keeps its
      // exact pre-existing semantics — see the repository header.
    }
    let settings = await this.prisma.blockSettings.findFirst({
      where: { id: 'singleton' },
    });
    if (!settings) {
      settings = await this.prisma.blockSettings.create({
        data: { id: 'singleton', data: DEFAULT_SETTINGS },
      });
    }
    // Merge defaults under stored data so settings added after a tenant's
    // row was created (e.g. wordpressCompanion) appear without a migration.
    return this.deepMerge(
      JSON.parse(JSON.stringify(DEFAULT_SETTINGS)),
      settings.data,
    ) as typeof DEFAULT_SETTINGS;
  }

  async updateSettings(data: BlockSettingsDto) {
    const current = await this.getSettings();
    const merged = this.deepMerge(current, data);

    const settings = await this.prisma.blockSettings.upsert({
      where: { tenantId_id: tenantCompound({ id: 'singleton' }) },
      create: { id: 'singleton', data: merged },
      update: { data: merged },
    });
    return settings.data as typeof DEFAULT_SETTINGS;
  }

  private deepMerge(target: any, source: any): any {
    const output = { ...target };
    for (const key of Object.keys(source)) {
      if (
        source[key] &&
        typeof source[key] === 'object' &&
        !Array.isArray(source[key])
      ) {
        if (!output[key] || typeof output[key] !== 'object') {
          output[key] = source[key];
        } else {
          output[key] = this.deepMerge(output[key], source[key]);
        }
      } else {
        output[key] = source[key];
      }
    }
    return output;
  }
}
