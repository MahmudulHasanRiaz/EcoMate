/**
 * Pricing console helpers (2B) — pure functions, unit-tested.
 *
 * Meters: every registered meter is operator-priceable — the operator
 * sets each rate in the console. `isRateSettable` is the guard against
 * unknown meter keys.
 *
 * E2: a rate change needs 30 days' notice and takes effect at a month
 * boundary for NEW purchases/top-ups only; already-paid quota stays
 * at the old rate. `nextMonthBoundary` is the default effective date;
 * `rateChangeNotice` grades any chosen date against the 30-day rule.
 *
 * All figures shown are EXAMPLE/placeholder until the first measured
 * rate card + Boss approval (G5).
 */

export interface MeterDef {
  key: string;
  label: string;
  unit: string;
  /** False = not rate-settable; every registered meter is priced. */
  priced: boolean;
}

export const METER_DEFS: MeterDef[] = [
  { key: 'orders_per_month', label: 'Orders per month', unit: 'order', priced: true },
  { key: 'swu', label: 'EcoMate Website workload units', unit: 'SWU', priced: true },
  { key: 'tracked_events', label: 'Tracked events', unit: 'event', priced: true },
  { key: 'emails_sent', label: 'Emails sent', unit: 'email', priced: true },
  { key: 'storage_gb_months', label: 'Storage', unit: 'GB-month', priced: true },
  { key: 'sync_operations', label: 'Sync operations', unit: 'operation', priced: true },
];

export const METER_LABELS: Record<string, string> = Object.fromEntries(
  METER_DEFS.map((m) => [m.key, m.label]),
);

/** The guard: only a registered, priced meter accepts a rate. */
export function isRateSettable(meterKey: string): boolean {
  return METER_DEFS.find((m) => m.key === meterKey)?.priced === true;
}

/** 1st of the next calendar month, Asia/Dhaka (UTC+6, no DST). */
export function nextMonthBoundary(from: Date = new Date()): Date {
  const dhaka = new Date(from.getTime() + 6 * 60 * 60 * 1000);
  const year = dhaka.getUTCFullYear();
  const month = dhaka.getUTCMonth();
  const next = month === 11 ? { year: year + 1, month: 0 } : { year, month: month + 1 };
  return new Date(Date.UTC(next.year, next.month, 1) - 6 * 60 * 60 * 1000);
}

/** `YYYY-MM-DD` in Asia/Dhaka, for `<input type="date">` defaults. */
export function toDhakaDateInput(date: Date): string {
  const dhaka = new Date(date.getTime() + 6 * 60 * 60 * 1000);
  return dhaka.toISOString().slice(0, 10);
}

export const RATE_CHANGE_NOTICE_DAYS = 30;

/** First month boundary that also gives ≥30 days' notice — the
 *  default effective date, so Draft is not born invalid. */
export function firstValidRateDate(from: Date = new Date()): Date {
  let candidate = nextMonthBoundary(from);
  for (let i = 0; i < 3; i += 1) {
    if (rateChangeNotice(candidate, from).ok) return candidate;
    candidate = nextMonthBoundary(candidate);
  }
  return candidate;
}

export interface RateChangeNotice {
  daysNotice: number;
  /** True when the date is a month boundary with ≥ 30 days' notice. */
  ok: boolean;
  isMonthBoundary: boolean;
  text: string;
}

/** Grade a chosen effective date against the E2 rule. */
export function rateChangeNotice(
  effectiveFrom: Date | string,
  now: Date = new Date(),
): RateChangeNotice {
  const effective = new Date(effectiveFrom);
  const daysNotice = Math.floor((effective.getTime() - now.getTime()) / 86_400_000);
  const dhaka = new Date(effective.getTime() + 6 * 60 * 60 * 1000);
  const isMonthBoundary = dhaka.getUTCDate() === 1;
  const ok = daysNotice >= RATE_CHANGE_NOTICE_DAYS && isMonthBoundary;
  const text = ok
    ? `Takes effect ${toDhakaDateInput(effective)} — ${daysNotice} days' notice, at the month boundary. Applies to new purchases and top-ups only; already-paid quota stays at the old rate.`
    : `Rate changes need ${RATE_CHANGE_NOTICE_DAYS} days' notice and take effect at a month boundary for new purchases and top-ups only — this date gives ${daysNotice} days' notice${isMonthBoundary ? '' : ' and is not a month boundary'}.`;
  return { daysNotice, ok, isMonthBoundary, text };
}

export interface FloorCheck {
  floorBdt: number;
  headroomBdt: number;
  headroomPct: number;
  result: 'PASS' | 'FAIL';
}

/**
 * Client-side floor check (mirrors the 2A floor engine:
 * floor = unitCost ÷ (1 − margin) × (1 + buffer)). The plan builder
 * shows this live; the server re-checks on publish.
 */
export function checkRateAgainstFloor(
  rateBdt: number,
  unitCostBdt: number,
  marginPct: number,
  bufferPct: number,
): FloorCheck {
  const floorBdt = (unitCostBdt / (1 - marginPct / 100)) * (1 + bufferPct / 100);
  const headroomBdt = rateBdt - floorBdt;
  const headroomPct = floorBdt > 0 ? (headroomBdt / floorBdt) * 100 : headroomBdt >= 0 ? 100 : -100;
  return {
    floorBdt,
    headroomBdt,
    headroomPct,
    result: headroomBdt >= 0 ? 'PASS' : 'FAIL',
  };
}

/** Base-fee floor: the fee must cover its included units at floor. */
export function checkBaseFeeAgainstFloor(
  baseFeeBdt: number,
  includedUnits: number,
  unitCostBdt: number,
  marginPct: number,
  bufferPct: number,
): FloorCheck {
  const floorPerUnit = (unitCostBdt / (1 - marginPct / 100)) * (1 + bufferPct / 100);
  const floorBdt = includedUnits * floorPerUnit;
  const headroomBdt = baseFeeBdt - floorBdt;
  const headroomPct = floorBdt > 0 ? (headroomBdt / floorBdt) * 100 : headroomBdt >= 0 ? 100 : -100;
  return {
    floorBdt,
    headroomBdt,
    headroomPct,
    result: headroomBdt >= 0 ? 'PASS' : 'FAIL',
  };
}
