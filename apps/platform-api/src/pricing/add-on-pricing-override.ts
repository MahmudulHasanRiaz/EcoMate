import { BadRequestException } from '@nestjs/common';
import { parsePricingDocument } from './pricing-document';
import type { UpdateTenantAddOnPricingDto } from './dto/add-on.dto';

/**
 * Per-tenant add-on pricing override (2026-12-19): the single
 * field-by-field resolution shared by the Prisma and SQL
 * (pricing.money / pricing.reads) paths, so both bill and display
 * the same effective price. A null override field = catalog value.
 *
 * Daily/weekly are NOT BillingInterval values: they are stored as
 * CUSTOM + 1/7 days, which PricingEngine.feeForPlanPeriod already
 * converts into the plan period (a ৳10/day add-on on a monthly plan
 * bills 10 x planDays). Adding DAILY/WEEKLY enum values would
 * ripple through billing-dates, FeaturePricePeriod, every DTO and
 * the console for no extra behaviour. The API accepts and returns
 * DAILY/WEEKLY as sugar over CUSTOM 1/7.
 */

export type StoredInterval = 'MONTHLY' | 'YEARLY' | 'CUSTOM' | 'ONE_TIME';
export type DisplayInterval = StoredInterval | 'DAILY' | 'WEEKLY';

export interface AddOnPricingOverride {
  priceOverride: number | null;
  intervalOverride: StoredInterval | null;
  intervalDaysOverride: number | null;
  meteringOverride: unknown;
}

export interface CatalogAddOnPricing {
  price: number;
  interval: StoredInterval;
  intervalDays: number | null;
  metering: unknown;
}

export interface EffectiveAddOnPricing {
  price: number;
  /** Stored form (CUSTOM for daily/weekly). */
  interval: StoredInterval;
  intervalDays: number | null;
  /** API form: CUSTOM+1 -> DAILY, CUSTOM+7 -> WEEKLY. */
  displayInterval: DisplayInterval;
  metering: unknown;
  hasOverride: boolean;
  /** True when price and/or interval is overridden: the engine must
   * not let a package featurePrice / included-in-package zero or
   * replace an explicitly negotiated tenant price. A metering-only
   * override does not set this. */
  priceOverridden: boolean;
  sources: {
    price: 'tenant-override' | 'catalog';
    interval: 'tenant-override' | 'catalog';
    metering: 'tenant-override' | 'catalog';
  };
}

export function displayInterval(
  interval: StoredInterval,
  intervalDays: number | null,
): DisplayInterval {
  if (interval === 'CUSTOM' && intervalDays === 1) return 'DAILY';
  if (interval === 'CUSTOM' && intervalDays === 7) return 'WEEKLY';
  return interval;
}

export function effectiveAddOnPricing(
  catalog: CatalogAddOnPricing,
  override: AddOnPricingOverride,
): EffectiveAddOnPricing {
  const price = override.priceOverride ?? catalog.price;
  const interval = override.intervalOverride ?? catalog.interval;
  const intervalDays =
    override.intervalOverride !== null
      ? override.intervalDaysOverride
      : catalog.intervalDays;
  const metering = override.meteringOverride ?? catalog.metering ?? null;
  return {
    price,
    interval,
    intervalDays: interval === 'CUSTOM' ? intervalDays : null,
    displayInterval: displayInterval(
      interval,
      interval === 'CUSTOM' ? intervalDays : null,
    ),
    metering,
    hasOverride:
      override.priceOverride !== null ||
      override.intervalOverride !== null ||
      override.meteringOverride != null,
    priceOverridden:
      override.priceOverride !== null || override.intervalOverride !== null,
    sources: {
      price: override.priceOverride !== null ? 'tenant-override' : 'catalog',
      interval:
        override.intervalOverride !== null ? 'tenant-override' : 'catalog',
      metering:
        override.meteringOverride != null ? 'tenant-override' : 'catalog',
    },
  };
}

/** Override snapshot as the API returns it (display interval). */
export function overrideView(override: AddOnPricingOverride) {
  return {
    price: override.priceOverride,
    interval:
      override.intervalOverride === null
        ? null
        : displayInterval(
            override.intervalOverride,
            override.intervalDaysOverride,
          ),
    intervalDays:
      override.intervalOverride === 'CUSTOM'
        ? override.intervalDaysOverride
        : null,
    metering: override.meteringOverride ?? null,
  };
}

export function effectiveView(effective: EffectiveAddOnPricing) {
  return {
    price: effective.price,
    interval: effective.displayInterval,
    intervalDays:
      effective.interval === 'CUSTOM' ? effective.intervalDays : null,
    metering: effective.metering,
    hasOverride: effective.hasOverride,
    sources: effective.sources,
  };
}

export type AddOnPricingOverridePatch = Partial<AddOnPricingOverride>;

/**
 * Validate + normalise a PATCH body into stored columns. Only
 * touched fields are present in the result; explicit null clears.
 * Throws BadRequestException on every ambiguous combination —
 * a silent guess here mis-bills a tenant.
 */
export function normalizeAddOnPricingPatch(
  dto: UpdateTenantAddOnPricingDto,
  existing: AddOnPricingOverride,
): AddOnPricingOverridePatch {
  const touched = (['price', 'interval', 'intervalDays', 'metering'] as const)
    .filter((key) => dto[key] !== undefined);
  if (dto.clearAll) {
    if (touched.length > 0) {
      throw new BadRequestException(
        'clearAll cannot be combined with pricing fields',
      );
    }
    return {
      priceOverride: null,
      intervalOverride: null,
      intervalDaysOverride: null,
      meteringOverride: null,
    };
  }
  if (touched.length === 0) {
    throw new BadRequestException('No pricing override fields supplied');
  }
  const patch: AddOnPricingOverridePatch = {};
  if (dto.price !== undefined) {
    patch.priceOverride =
      dto.price === null ? null : Math.round(dto.price * 100) / 100;
  }
  if (dto.metering !== undefined) {
    // Same validation/normalisation as catalog add-on metering.
    // Note: metering:null clears the override (catalog metering
    // returns); to stop metered charges entirely set ratePerUnit 0
    // and minimumMonthly 0 — there is no "override to no metering".
    patch.meteringOverride = dto.metering
      ? (parsePricingDocument({ metering: dto.metering }).metering ?? null)
      : null;
  }
  if (dto.interval !== undefined) {
    switch (dto.interval) {
      case null:
        if (dto.intervalDays !== undefined && dto.intervalDays !== null) {
          throw new BadRequestException(
            'intervalDays cannot be set while clearing interval',
          );
        }
        patch.intervalOverride = null;
        patch.intervalDaysOverride = null;
        break;
      case 'DAILY':
      case 'WEEKLY': {
        const days = dto.interval === 'DAILY' ? 1 : 7;
        if (dto.intervalDays !== undefined && dto.intervalDays !== days) {
          throw new BadRequestException(
            `${dto.interval} is exactly ${days} day(s); use CUSTOM for other lengths`,
          );
        }
        patch.intervalOverride = 'CUSTOM';
        patch.intervalDaysOverride = days;
        break;
      }
      case 'MONTHLY':
      case 'YEARLY':
        if (dto.intervalDays !== undefined && dto.intervalDays !== null) {
          throw new BadRequestException(
            'intervalDays only applies to CUSTOM, DAILY or WEEKLY',
          );
        }
        patch.intervalOverride = dto.interval;
        patch.intervalDaysOverride = null;
        break;
      case 'CUSTOM':
        if (!dto.intervalDays) {
          throw new BadRequestException(
            'interval CUSTOM requires intervalDays (or use DAILY/WEEKLY)',
          );
        }
        patch.intervalOverride = 'CUSTOM';
        patch.intervalDaysOverride = dto.intervalDays;
        break;
      case 'ONE_TIME':
        throw new BadRequestException(
          'ONE_TIME cannot be set as a tenant override: it would ' +
            'silently stop the renewal charge without minting a ' +
            'one-time fee. Detach the add-on, or set price 0.',
        );
    }
  } else if (dto.intervalDays !== undefined) {
    if (dto.intervalDays === null) {
      if (existing.intervalOverride === 'CUSTOM') {
        throw new BadRequestException(
          'Clear interval itself to remove a CUSTOM/DAILY/WEEKLY override',
        );
      }
      patch.intervalDaysOverride = null;
    } else {
      // Bare intervalDays implies CUSTOM.
      patch.intervalOverride = 'CUSTOM';
      patch.intervalDaysOverride = dto.intervalDays;
    }
  }
  return patch;
}
