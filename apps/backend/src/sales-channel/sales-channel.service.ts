/**
 * Runtime sales-channel derivation and entity auto-resolution.
 *
 * Ownership (who is allowed to decide each field):
 *   Channel          — order-creation / integration context
 *   ChannelEntity    — integration / session / staff / store context
 *   Source           — attribution resolver, or explicit manual input
 *   AcquisitionType  — attribution resolver
 *
 * The rule this service enforces: the user is never asked for something the
 * system already knows. POS showroom, the connected website and the staff's
 * office are all resolved from context; a manual order simply leaves the
 * entity NULL when there is no context, and is NEVER blocked for it.
 */
import { Inject, Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
} from '../database/flags';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { SourcePlatformsService } from './source-platforms.service';
import { SalesChannelDrizzleRepository } from './sales-channel-drizzle.repository';
import {
  validateSourceForChannel,
  type SourceCheckResult,
} from './validate-source-for-channel';
import type { AcquisitionType, SalesChannelV2 } from './sales-channel.constants';

export interface CanonicalInput {
  channel?: SalesChannelV2 | null;
  channelEntity?: string | null;
  sourceSlug?: string | null;
  acquisitionType?: AcquisitionType | null;
}

export interface CanonicalWrite extends CanonicalInput {
  channel: SalesChannelV2 | null;
  channelEntity: string | null;
  sourceSlug: string | null;
  acquisitionType: AcquisitionType | null;
  warnings: string[];
}

@Injectable()
export class SalesChannelService {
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
    private readonly sourcePlatforms: SourcePlatformsService,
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
   * gated by the DRIZZLE_DATABASE_ENABLED master switch — the same
   * closure SourcePlatformsService reads under, so the registry
   * reads and this SystemSetting read flip together. Anything else
   * — flags unwired, default off, master off, cohort mismatch — is
   * the Prisma path. Rollback is flipping the closure flag off.
   *
   * The cohort check uses the tenant from request context when one
   * is present (cohort configured + no tenant = off, per closure-flag
   * semantics); requireTenantId() runs only once Drizzle is selected,
   * for the query itself, so the Prisma path never gains a tenant-
   * context requirement it did not have. Enabled but no
   * DatabaseService wired is a misconfiguration and throws — silently
   * serving Prisma would mask it, and a Drizzle error likewise
   * surfaces instead of falling back (the env fallback below is for
   * a missing setting row, never for a failed read).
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
   * Website identity from the connected store config. Falls back to the
   * configured APP_URL host so a deployment always has a real value.
   * Only the SystemSetting lookup is dual-path; the env fallback and
   * URL parsing below are shared by both paths verbatim.
   */
  async resolveWebsiteEntity(): Promise<string | null> {
    const drizzle = this.drizzleRead();
    // Packet45-G shadow dual-read (sales-channel.reads), OFF
    // default; normalised null so missing-row shapes compare equal.
    const prismaRead = async (): Promise<string | null> =>
      (
        await this.prisma.systemSetting.findFirst({
          where: { key: 'storefront_url' },
        })
      )?.value ?? null;
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const settingValue = drizzle
      ? await drizzle.repository.findStorefrontUrl(drizzle.tenantId)
      : await (shadowReadOrNull(
          this.shadow,
          'sales-channel.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findStorefrontUrl(tenantId) : null,
        ) ?? prismaRead());
    const candidate =
      settingValue ||
      process.env.APP_URL ||
      process.env.STOREFRONT_URL ||
      '';
    const raw = candidate.trim();
    if (!raw) return null;
    try {
      const url = new URL(raw.includes('://') ? raw : `https://${raw}`);
      return url.hostname || null;
    } catch {
      return null;
    }
  }

  /** POS showroom name — resolved from session context, never asked of the user. */
  resolvePosEntity(showroomName?: string | null): string | null {
    const v = (showroomName ?? '').trim();
    return v ? v : null;
  }

  /**
   * Office for a phone-call order.
   *
   * There is currently no staff↔office association in the schema: UserProfile
   * has no office field, and `Address` is a customer shipping-address book,
   * not a workplace. Inventing one would fabricate a fact, so this returns
   * NULL and the entity stays unset until an office model exists. A manual
   * phone order remains fully valid without it.
   */
  async resolveOfficeEntity(_userId?: string | null): Promise<string | null> {
    return null;
  }

  /**
   * Finalise a canonical write: auto-fill the entity where context provides
   * one, and clear any source that is invalid or incompatible with the chosen
   * channel — reporting rather than rejecting.
   */
  async resolve(input: CanonicalInput, ctx: {
    showroomName?: string | null;
    staffUserId?: string | null;
  } = {}): Promise<CanonicalWrite> {
    const warnings: string[] = [];
    const channel: SalesChannelV2 | null = input.channel ?? null;

    // Entity: prefer explicit input, else auto-resolve from context.
    let channelEntity = (input.channelEntity ?? '').trim() || null;
    if (!channelEntity) {
      if (channel === 'POS') {
        channelEntity = this.resolvePosEntity(ctx.showroomName);
      } else if (channel === 'WEBSITE') {
        channelEntity = await this.resolveWebsiteEntity();
      } else if (channel === 'PHONE_CALL') {
        channelEntity = await this.resolveOfficeEntity(ctx.staffUserId);
      }
      // MESSAGING resolves from a connected page/account once an Inbox
      // integration exists; until then it stays NULL and never blocks.
    }

    const knownSlugs = await this.sourcePlatforms.slugSet();
    const capabilitiesBySlug = new Map<string, string[]>();
    for (const row of await this.sourcePlatforms.listAll()) {
      capabilitiesBySlug.set(row.slug, row.capabilities);
    }

    const checked: SourceCheckResult = validateSourceForChannel({
      channel,
      sourceSlug: input.sourceSlug,
      knownSlugs,
      capabilitiesBySlug,
    });
    if (!checked.ok) warnings.push(checked.warning);

    // Acquisition is taken as given (resolver/operator supplied). It is NEVER
    // derived from the channel here: POS and PHONE_CALL stay NULL unless real
    // attribution evidence exists.
    const acquisitionType: AcquisitionType | null = input.acquisitionType ?? null;

    return {
      channel,
      channelEntity,
      sourceSlug: checked.sourceSlug,
      acquisitionType,
      warnings,
    };
  }
}
