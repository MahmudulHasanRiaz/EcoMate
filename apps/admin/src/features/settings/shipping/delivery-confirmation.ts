/**
 * Onboarding delivery-charge confirmation (Boss decision
 * 2026-12-30). A new store confirms its inside-Dhaka and
 * outside-Dhaka charges — 60/120 are editable suggestions, never
 * a silent seed. Explicit 0 means free delivery. Until a rate is
 * configured, customer checkout is blocked by the backend, so
 * this step is the merchant's way in.
 */

export interface DeliveryRateState {
  shippingMode?: string;
  /** Raw stored delivery_charge; absent/empty/invalid = unset. */
  deliveryCharge?: string;
  districtCharges?: string;
  activeOptions: number;
  activeCustomZones: number;
}

function validAmount(raw: string | undefined): boolean {
  if (raw == null || raw.trim() === '') return false;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0;
}

/** Mirrors the backend `delivery_configured` rule. */
export function isDeliveryConfigured(state: DeliveryRateState): boolean {
  if (state.shippingMode === 'options') return state.activeOptions > 0;
  if (validAmount(state.deliveryCharge)) return true;
  if (state.activeCustomZones > 0) return true;
  if (state.districtCharges) {
    try {
      const map = JSON.parse(state.districtCharges);
      return (
        !!map &&
        typeof map === 'object' &&
        !Array.isArray(map) &&
        Object.keys(map).length > 0 &&
        Object.values(map).every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)
      );
    } catch {
      return false;
    }
  }
  return false;
}

export interface ConfirmedCharges {
  insideDhaka: number;
  outsideDhaka: number;
}

/** Parse the two confirmation fields; null = show an error. */
export function parseConfirmedCharges(
  inside: string,
  outside: string,
): ConfirmedCharges | null {
  const parse = (raw: string): number | null => {
    if (raw.trim() === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const insideDhaka = parse(inside);
  const outsideDhaka = parse(outside);
  if (insideDhaka == null || outsideDhaka == null) return null;
  return { insideDhaka, outsideDhaka };
}

/** Editable suggestions shown prefilled in the confirmation step. */
export const SUGGESTED_INSIDE_DHAKA = '60';
export const SUGGESTED_OUTSIDE_DHAKA = '120';
