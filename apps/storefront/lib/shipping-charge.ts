/**
 * Checkout delivery-charge resolution (single source of truth).
 *
 * Mirrors the backend derive step (orders.service.ts `create`) so the bill the
 * customer sees is the bill that gets persisted:
 * - `options` mode: selected option, else auto-fallback to the highest amount.
 * - `auto_district` mode: district with a zone/map rule → that rule's charge;
 *   no district, or a district with no rule → the MAXIMUM configured charge
 *   (default, zone custom_amounts, district_charges values).
 * - Free-delivery threshold applies ONLY when configured (> 0). An unset (0)
 *   minimum must never zero the charge — `subtotal >= 0` is always true.
 * - Explicit free delivery (charge 0) is a CONFIGURED rate; an absent
 *   charge (`defaultCharge: null`) is not. `configured` carries that
 *   distinction so no surface renders "Free" for a store that never
 *   set a rate (Boss decision 2026-12-30). Mirrors the backend
 *   `delivery_configured` rule (ecomate-domain settings::delivery).
 */
export interface ShippingOptionLike {
  id: string;
  amount: number | string;
}

export interface ShippingZoneLike {
  districts: string[];
  type: string;
  amount?: number | string | null;
}

export interface DeliveryChargeInput {
  shippingMode: string;
  shippingOptions?: ShippingOptionLike[];
  selectedShippingOptionId?: string | null;
  district?: string;
  shippingZones?: ShippingZoneLike[];
  districtCharges?: Record<string, number> | null;
  /** Explicit 0 = free delivery (configured). null = never set. */
  defaultCharge: number | null;
  freeDeliveryMin?: number | null;
  subtotal: number;
}

export interface DeliveryChargeResult {
  charge: number;
  /** False when no delivery rate is set at all — charge is meaningless
   *  and checkout must block instead of showing Free. */
  configured: boolean;
  /** Set when the district cannot be delivered to — checkout must block. */
  noDeliveryError: string;
}

export interface DeliveryConfiguredInput {
  shippingMode: string;
  shippingOptions?: ShippingOptionLike[];
  shippingZones?: ShippingZoneLike[];
  districtCharges?: Record<string, number> | null;
  defaultCharge: number | null;
}

/**
 * Whether a delivery rate is set for the mode in effect. Presence of a
 * value decides, never its size: an explicit 0 (free) counts.
 * - options: at least one (active) option, amount 0 included.
 * - auto_district: a set default charge (0 included), an active
 *   custom_amount zone (0 included), or a non-empty district map.
 */
export function isDeliveryConfigured(input: DeliveryConfiguredInput): boolean {
  if (input.shippingMode === 'options') {
    return (input.shippingOptions?.length ?? 0) > 0;
  }
  if (input.defaultCharge != null && Number.isFinite(Number(input.defaultCharge))) return true;
  if ((input.shippingZones ?? []).some(
    (z) => z.type === 'custom_amount' && z.amount != null && Number.isFinite(Number(z.amount)),
  )) return true;
  return Object.keys(input.districtCharges || {}).length > 0;
}

export function resolveDeliveryCharge(input: DeliveryChargeInput): DeliveryChargeResult {
  const {
    shippingMode,
    shippingOptions = [],
    selectedShippingOptionId,
    district,
    shippingZones = [],
    districtCharges = null,
    defaultCharge,
    freeDeliveryMin = 0,
    subtotal,
  } = input;

  const configured = isDeliveryConfigured({
    shippingMode, shippingOptions, shippingZones, districtCharges, defaultCharge,
  });

  if (shippingMode === 'options') {
    if (selectedShippingOptionId) {
      const opt = shippingOptions.find((o) => o.id === selectedShippingOptionId);
      return { charge: Number(opt?.amount ?? 0), configured, noDeliveryError: '' };
    }
    if (shippingOptions.length > 0) {
      const highest = [...shippingOptions].sort((a, b) => Number(b.amount) - Number(a.amount))[0];
      return { charge: Number(highest.amount), configured, noDeliveryError: '' };
    }
    return { charge: 0, configured, noDeliveryError: '' };
  }

  const maxCharge = maxConfiguredCharge(defaultCharge, shippingZones, districtCharges);
  const baseCharge = Number(defaultCharge) || 0;

  let charge: number;
  if (!district) {
    charge = maxCharge;
  } else {
    // A matched zone decides alone (map is consulted only with no zone match).
    const zoneGroup = shippingZones.find((z) => z.districts.includes(district));
    if (zoneGroup?.type === 'no_delivery') {
      return { charge: 0, configured, noDeliveryError: 'এই এলাকায় ডেলিভারি সম্ভব না' };
    }
    if (zoneGroup) {
      charge =
        zoneGroup.type === 'custom_amount' && zoneGroup.amount != null
          ? Number(zoneGroup.amount) || 0
          : baseCharge;
    } else if (districtCharges && districtCharges[district] !== undefined) {
      charge = Number(districtCharges[district]) || 0;
    } else {
      charge = maxCharge;
    }
  }
  if (Number(freeDeliveryMin) > 0 && subtotal >= Number(freeDeliveryMin)) {
    charge = 0;
  }
  return { charge, configured, noDeliveryError: '' };
}

/** Maximum across every configured charge: default, zone custom_amounts, map. */
export function maxConfiguredCharge(
  defaultCharge: number | null,
  shippingZones: ShippingZoneLike[] = [],
  districtCharges: Record<string, number> | null = null,
): number {
  let max = Number(defaultCharge) || 0;
  for (const z of shippingZones) {
    if (z.type === 'custom_amount' && z.amount != null) {
      max = Math.max(max, Number(z.amount) || 0);
    }
  }
  for (const v of Object.values(districtCharges || {})) {
    max = Math.max(max, Number(v) || 0);
  }
  return max;
}
