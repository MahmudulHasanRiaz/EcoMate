/**
 * SourcePlatform registry — extensible, capability-aware.
 *
 * Seed semantics are INSERT-ONLY. `ensureDefaults()` uses `skipDuplicates`,
 * which cannot touch an existing row — so an operator who customised a row
 * (renamed it, disabled it, reordered it) keeps that customisation forever,
 * even when the default set changes in a later deploy. Upsert would clobber
 * those edits, which is why it is not used here.
 */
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
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  SOURCE_PLATFORM_SEEDS,
  type SourceCapability,
} from './sales-channel.constants';
import { SalesChannelDrizzleRepository } from './sales-channel-drizzle.repository';

export interface SourcePlatformView {
  slug: string;
  displayName: string;
  enabled: boolean;
  capabilities: string[];
}

@Injectable()
export class SourcePlatformsService {
  private readonly drizzleReads?: SalesChannelDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional so existing
   * tests and any boot without those modules keep working on the
   * Prisma path (fail-to-Prisma). SalesChannelModule imports both;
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
      ? new SalesChannelDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet6, tags pattern): the
   * closure-flag system is the only enable path —
   * 'sales-channel.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_SALES_CHANNEL_READS (+ optional tenant cohort),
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
   * surfaces instead of falling back. ensureDefaults() has its
   * own write closure (drizzleWrite below) and runs whichever
   * path serves the read.
   *
   * 'sales-channel.reads' is registered in
   * closure-flags.registry.ts with env companions (packet6
   * integration); defaults off.
   */
  private drizzleRead(): {
    repository: SalesChannelDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('sales-channel.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "sales-channel.reads" is enabled but DatabaseService ' +
          'is not wired into SalesChannelModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet18-D): 'sales-channel.writes'
   * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_SALES_CHANNEL_WRITES
   * (+ optional _TENANTS cohort), gated by DRIZZLE_DATABASE_ENABLED.
   * Default off = Prisma; rollback is flipping the flag off.
   * Registry entry + env companions land in the packet18
   * integration packet (cast below goes away then).
   */
  private drizzleWrite(): {
    repository: SalesChannelDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled(
        'sales-channel.writes' as ClosureKey,
        tenantId,
      )
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "sales-channel.writes" is enabled but DatabaseService ' +
          'is not wired into SalesChannelModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Insert any missing default rows. Never updates an existing row.
   */
  async ensureDefaults(): Promise<void> {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      await drizzle.repository.ensureDefaults(
        drizzle.tenantId,
        SOURCE_PLATFORM_SEEDS.map((seed) => ({
          slug: seed.slug,
          displayName: seed.displayName,
          capabilities: seed.capabilities as string[],
          sortOrder: seed.sortOrder,
        })),
      );
      return;
    }
    await this.prisma.sourcePlatform.createMany({
      data: SOURCE_PLATFORM_SEEDS.map((s) => ({
        slug: s.slug,
        displayName: s.displayName,
        capabilities: s.capabilities as string[],
        sortOrder: s.sortOrder,
        enabled: true,
      })),
      skipDuplicates: true,
    });
  }

  /** All enabled platforms, in display order. */
  async listAll(): Promise<SourcePlatformView[]> {
    await this.ensureDefaults();
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.listAll(drizzle.tenantId);
    }
    // Packet45-G shadow dual-read (sales-channel.reads), OFF
    // default; ensureDefaults seed write above runs once on the
    // live path only, never dual-executed by the shadow thunk.
    const prismaRead = async (): Promise<SourcePlatformView[]> => {
      const rows = await this.prisma.sourcePlatform.findMany({
        where: { enabled: true },
        orderBy: [{ sortOrder: 'asc' }, { displayName: 'asc' }],
      });
      return rows.map((r) => ({
        slug: r.slug,
        displayName: r.displayName,
        enabled: r.enabled,
        capabilities: r.capabilities,
      }));
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'sales-channel.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.listAll(tenantId) : null,
      ) ?? prismaRead()
    );
  }

  /**
   * Platforms carrying a capability — e.g. the Messaging channel may only
   * offer sources where capabilities contains MESSAGING. Backed by the GIN
   * index on the capabilities array.
   */
  async listByCapability(
    capability: SourceCapability,
  ): Promise<SourcePlatformView[]> {
    await this.ensureDefaults();
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.listByCapability(drizzle.tenantId, capability);
    }
    const prismaRead = async (): Promise<SourcePlatformView[]> => {
      const rows = await this.prisma.sourcePlatform.findMany({
        where: { enabled: true, capabilities: { has: capability } },
        orderBy: [{ sortOrder: 'asc' }, { displayName: 'asc' }],
      });
      return rows.map((r) => ({
        slug: r.slug,
        displayName: r.displayName,
        enabled: r.enabled,
        capabilities: r.capabilities,
      }));
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'sales-channel.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? () => repo.listByCapability(tenantId, capability)
          : null,
      ) ?? prismaRead()
    );
  }

  /**
   * Every known slug → used by the validator so it stays offline-testable.
   * Packet45-G: deliberately NOT shadowed — a Set canonicalises to {}
   * in shadow-compare, which would report a false zero-diff.
   */
  async slugSet(): Promise<Set<string>> {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.slugSet(drizzle.tenantId);
    }
    const rows = await this.prisma.sourcePlatform.findMany({
      select: { slug: true, enabled: true },
    });
    return new Set(rows.filter((r) => r.enabled).map((r) => r.slug));
  }

  async capabilitiesFor(slug: string): Promise<string[] | null> {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.capabilitiesFor(drizzle.tenantId, slug);
    }
    const prismaRead = async (): Promise<string[] | null> => {
      const row = await this.prisma.sourcePlatform.findFirst({
        where: { slug },
        select: { capabilities: true, enabled: true },
      });
      if (!row || !row.enabled) return null;
      return row.capabilities;
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'sales-channel.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.capabilitiesFor(tenantId, slug) : null,
      ) ?? prismaRead()
    );
  }
}
