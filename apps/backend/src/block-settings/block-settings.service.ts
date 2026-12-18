import { Inject, Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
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
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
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
   * an error. Writes have their own closure
   * ('block-settings.writes', drizzleWrite below): with writes on,
   * a missing row is created by the Drizzle leg and updateSettings
   * merges+upserts in one tx; with writes off both stay Prisma.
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

  /**
   * Dual-path write selection (packet17-G, designations pattern):
   * 'block-settings.writes' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_BLOCK_SETTINGS_WRITES (+ cohort), gated by
   * DRIZZLE_DATABASE_ENABLED. Default off = Prisma. Registry entry
   * + env companions land in the packet17 integration packet.
   */
  private drizzleWrite(): {
    repository: BlockSettingsDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled(
        'block-settings.writes' as ClosureKey,
        tenantId,
      )
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "block-settings.writes" is enabled but DatabaseService ' +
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
      // Missing row + writes closure on: create defaults through
      // the Drizzle leg (one tx, conflict-safe) and merge identically.
      const write = this.drizzleWrite();
      if (write) {
        const created = await write.repository.createSingletonIfMissing(
          write.tenantId,
          DEFAULT_SETTINGS,
        );
        return this.deepMerge(
          JSON.parse(JSON.stringify(DEFAULT_SETTINGS)),
          created.data,
        ) as typeof DEFAULT_SETTINGS;
      }
      // Missing row: fall through to the untouched Prisma path below,
      // whose findFirst + create-with-defaults is the ONLY creation
      // route. The Drizzle leg never inserts, so first-read creation
      // (payload, tenant fill, concurrent-create race) keeps its
      // exact pre-existing semantics — see the repository header.
    }
    const writeOnly = this.drizzleWrite();
    if (writeOnly) {
      // Reads off, writes on: create-if-missing returns the existing
      // row untouched or inserts defaults — same payload the Prisma
      // findFirst+create below would serve, one tx.
      const row = await writeOnly.repository.createSingletonIfMissing(
        writeOnly.tenantId,
        DEFAULT_SETTINGS,
      );
      return this.deepMerge(
        JSON.parse(JSON.stringify(DEFAULT_SETTINGS)),
        row.data,
      ) as typeof DEFAULT_SETTINGS;
    }
    // Packet47-G shadow dual-read (block-settings.reads), OFF
    // default: existing-row read only. Create-if-missing below is
    // a write leg — never shadowed/dual-executed; it runs exactly
    // once on Prisma when both legs see no row (null == null).
    const merge = (data: unknown) =>
      this.deepMerge(
        JSON.parse(JSON.stringify(DEFAULT_SETTINGS)),
        data,
      ) as typeof DEFAULT_SETTINGS;
    const prismaRead = async () => {
      const row = await this.prisma.blockSettings.findFirst({
        where: { id: 'singleton' },
      });
      return row ? merge(row.data) : null;
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const existing = await (shadowReadOrNull(
      this.shadow,
      'block-settings.reads',
      tenantId,
      prismaRead,
      repo && tenantId
        ? async () => {
            const row = await repo.findSingleton(tenantId);
            return row ? merge(row.data) : null;
          }
        : null,
    ) ?? prismaRead());
    if (existing) return existing;
    const settings = await this.prisma.blockSettings.create({
      data: { id: 'singleton', data: DEFAULT_SETTINGS },
    });
    return merge(settings.data);
  }

  async updateSettings(data: BlockSettingsDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      const row = await drizzle.repository.updateSettings(
        drizzle.tenantId,
        (stored) => {
          // Identical merge chain to the Prisma leg:
          // deepMerge(deepMerge(defaults, stored ?? {}), dto).
          // Missing row: Prisma getSettings creates defaults first,
          // so stored = defaults there; merging defaults over
          // defaults is identity, hence {} here.
          const current = this.deepMerge(
            JSON.parse(JSON.stringify(DEFAULT_SETTINGS)),
            stored ?? {},
          );
          return this.deepMerge(current, data);
        },
      );
      return row.data as typeof DEFAULT_SETTINGS;
    }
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
