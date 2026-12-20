import { tenantCompound } from '../tenancy/tenant-context';
/**
 * Order Source Tracking Policy
 *
 * Centralized classification of order sources for tracking eligibility.
 * Determines which orders should have their tracking events sent to
 * advertising platforms (Meta, TikTok, etc.).
 *
 * Categories:
 * - DIRECT_WEBSITE: Website checkout orders (default: ON)
 * - POS: Point-of-sale orders (default: OFF)
 * - INCOMPLETE_CONVERSION: Checkout lead → order conversions (default: OFF)
 * - MANUAL: Admin/operator manually created orders (default: OFF)
 * - EXTERNAL_STORE: External-store ingested orders (default: OFF, BR-24).
 *   Fail-closed: the store's own pixel and EcoMate must never double-count.
 */

import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { newSalesChannelModelEnabled } from '../orders/channels/channel-flags';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  TrackingPinnedDrizzleRepository,
  trackingPinned,
} from './tracking-pinned-drizzle.repository';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { TrackingDrizzleRepository } from './tracking-drizzle.repository';
import { selectTrackingReads } from './tracking-drizzle-selection';

/** Order source tracking categories. */
export type OrderSourceCategory =
  | 'DIRECT_WEBSITE'
  | 'POS'
  | 'INCOMPLETE_CONVERSION'
  | 'MANUAL'
  | 'EXTERNAL_STORE';

/** Configuration keys for source eligibility. */
export const SOURCE_CONFIG_KEYS: Record<OrderSourceCategory, string> = {
  DIRECT_WEBSITE: 'tracking_send_website_orders',
  POS: 'tracking_send_pos_orders',
  INCOMPLETE_CONVERSION: 'tracking_send_incomplete_conversion_orders',
  MANUAL: 'tracking_send_manual_orders',
  // BR-24: external-store tracking dispatch is off by default (fail-closed).
  EXTERNAL_STORE: 'tracking_send_external_store_orders',
};

/** Default eligibility for each source category. */
export const SOURCE_DEFAULTS: Record<OrderSourceCategory, boolean> = {
  DIRECT_WEBSITE: true,
  POS: false,
  INCOMPLETE_CONVERSION: false,
  MANUAL: false,
  // BR-24: fail-closed — default off.
  EXTERNAL_STORE: false,
};

/** Human-readable labels for settings UI. */
export const SOURCE_LABELS: Record<OrderSourceCategory, string> = {
  DIRECT_WEBSITE: 'Direct Website Orders',
  POS: 'POS Orders',
  INCOMPLETE_CONVERSION: 'Incomplete Conversion Orders',
  MANUAL: 'Manual/Admin Orders',
  EXTERNAL_STORE: 'External Store Orders',
};

/** Descriptions for settings UI. */
export const SOURCE_DESCRIPTIONS: Record<OrderSourceCategory, string> = {
  DIRECT_WEBSITE:
    'Orders placed directly through the website checkout. These are standard e-commerce orders.',
  POS:
    'Orders created through the Point-of-Sale system in physical showrooms.',
  INCOMPLETE_CONVERSION:
    'Orders converted from incomplete checkout leads or phone orders.',
  MANUAL:
    'Orders manually created by admin/operators through the admin panel.',
  EXTERNAL_STORE:
    'Orders ingested from connected external stores (WooCommerce / Shopify / bridge). Off by default so the store pixel and EcoMate never double-count (BR-24).',
};

interface OrderSourceInput {
  source?: string | null;
  salesChannel?: string | null;
  sourcePlatform?: string | null;
  sourceType?: string | null;
  posSessionId?: string | null;
  idempotencyKey?: string | null;
  // P8 additive (§9.3 dual-read): canonical dimensions. Read only with the
  // new-channel model flag on.
  salesChannelType?: string | null;
  marketingChannel?: string | null;
  storeId?: string | null;
  showroomId?: string | null;
}

/**
 * Resolves the tracking source category for an order based on its metadata.
 * This is deterministic: the same order metadata always produces the same category.
 *
 * `source` is authoritative where it is explicit (POS / MANUAL are written by the
 * order paths themselves); the remaining categories are inferred from the
 * attribution dimensions, because a converted checkout lead is staff-created yet
 * is genuinely website-origin traffic and must stay INCOMPLETE_CONVERSION rather
 * than being lumped into MANUAL.
 *
 * EXTERNAL_STORE (BR-24) is checked FIRST: any order carrying the external
 * ingest identity (`idempotencyKey = 'store:{storeId}:order:{externalId}'`,
 * written only by the P6 ingest worker) is an external-store order no matter
 * what its legacy channel fields say. Fail-closed downstream (default off).
 */
export function resolveOrderSourceCategory(order: OrderSourceInput): OrderSourceCategory {
  // External-store ingest identity wins over every legacy signal (BR-24).
  if (
    typeof order.idempotencyKey === 'string' &&
    order.idempotencyKey.startsWith('store:')
  ) {
    return 'EXTERNAL_STORE';
  }

  // P8 §9.3 dual-read: with the flag on, the canonical store identity
  // (P6 provenance column, set only by the ingest worker) is an equivalent
  // external-store signal. Flag off ⇒ this branch is dead ⇒ identical.
  if (newSalesChannelModelEnabled() && typeof order.storeId === 'string' && order.storeId) {
    return 'EXTERNAL_STORE';
  }

  // POS orders: created through POS sessions
  if (order.posSessionId || order.source === 'POS') {
    return 'POS';
  }

  // Incomplete conversion: orders from checkout leads / phone orders. Checked
  // BEFORE the MANUAL bucket — a converted lead is placed by staff but its
  // origin is the website, so it keeps its own eligibility switch.
  if (
    order.sourcePlatform === 'PHONE' ||
    order.sourceType === 'CALL' ||
    order.sourcePlatform === 'LEAD'
  ) {
    return 'INCOMPLETE_CONVERSION';
  }

  // Manual orders: explicitly marked by the creating path, or created with a
  // non-website/non-POS channel.
  if (order.source === 'MANUAL') {
    return 'MANUAL';
  }
  if (
    order.salesChannel &&
    order.salesChannel !== 'WEBSITE' &&
    order.salesChannel !== 'POS'
  ) {
    return 'MANUAL';
  }

  // Default: direct website order
  return 'DIRECT_WEBSITE';
}

/**
 * Service for resolving tracking eligibility based on order source and configuration.
 */
@Injectable()
export class OrderSourcePolicyService {
  private readonly pinnedRepo?: TrackingPinnedDrizzleRepository;

  /** Pinned legs on parameterized SQL (wave-3 Prisma removal). */
  private pinnedDb(): any {
    return trackingPinned(this.pinnedRepo);
  }

  private readonly logger = new Logger(OrderSourcePolicyService.name);

  private readonly drizzleReads?: TrackingDrizzleRepository;

  /** Packet11-B: fixed non-secret config reads ride 'tracking.reads'. */
  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
  ) {
    this.pinnedRepo = database
      ? new TrackingPinnedDrizzleRepository(database)
      : undefined;
    this.drizzleReads = database
      ? new TrackingDrizzleRepository(database)
      : undefined;
  }

  private drizzleRead() {
    return selectTrackingReads(this.flags, this.drizzleReads);
  }

  /**
   * Check if an order is eligible for tracking based on its source category
   * and the current configuration.
   *
   * Returns { eligible: true } if tracking should proceed,
   * or { eligible: false, category, reason } if tracking should be skipped.
   */
  async checkEligibility(order: OrderSourceInput): Promise<{
    eligible: boolean;
    category: OrderSourceCategory;
    configKey: string;
    configValue: boolean;
    reason?: string;
  }> {
    const category = resolveOrderSourceCategory(order);
    const configKey = SOURCE_CONFIG_KEYS[category];

    // Read configuration (database-backed with runtime defaults)
    const drizzle = this.drizzleRead();
    const setting = (await drizzle.repository.settingByKey(drizzle.tenantId, configKey));

    const configValue = setting?.value === 'true' || (!setting && SOURCE_DEFAULTS[category]);

    if (configValue) {
      return {
        eligible: true,
        category,
        configKey,
        configValue: true,
      };
    }

    return {
      eligible: false,
      category,
      configKey,
      configValue: false,
      reason: `Order source "${category}" is disabled in tracking configuration (${configKey}=${configValue})`,
    };
  }

  /**
   * Get all source eligibility settings for the settings UI.
   */
  async getAllSettings(): Promise<
    Array<{
      category: OrderSourceCategory;
      key: string;
      label: string;
      description: string;
      enabled: boolean;
      defaultValue: boolean;
    }>
  > {
    const categories: OrderSourceCategory[] = [
      'DIRECT_WEBSITE',
      'POS',
      'INCOMPLETE_CONVERSION',
      'MANUAL',
      'EXTERNAL_STORE',
    ];

    const drizzle = this.drizzleRead();
    const settings = (await drizzle.repository.settingsByKeys(
          drizzle.tenantId,
          categories.map((c) => SOURCE_CONFIG_KEYS[c]),
        ));

    const settingMap = new Map(settings.map((s) => [s.key, s.value]));

    return categories.map((category) => {
      const key = SOURCE_CONFIG_KEYS[category];
      const stored = settingMap.get(key);
      const enabled =
        stored === 'true' ? true : stored === 'false' ? false : SOURCE_DEFAULTS[category];

      return {
        category,
        key,
        label: SOURCE_LABELS[category],
        description: SOURCE_DESCRIPTIONS[category],
        enabled,
        defaultValue: SOURCE_DEFAULTS[category],
      };
    });
  }

  /**
   * Update a source eligibility setting.
   */
  async updateSetting(category: OrderSourceCategory, enabled: boolean): Promise<void> {
    const key = SOURCE_CONFIG_KEYS[category];
    await this.pinnedDb().systemSetting.upsert({
      where: { tenantId_key: tenantCompound({  key  }) },
      create: { key, value: String(enabled) },
      update: { value: String(enabled) },
    });
    this.logger.log(`Updated ${key} to ${enabled}`);
  }
}
