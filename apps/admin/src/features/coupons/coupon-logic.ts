/**
 * Pure coupon form bounds + row-toggle payload (Lane D, cycle-next §3).
 * Bounds mirror the over-credit class: no negative limits, percentage
 * capped at 100, per-customer limit cannot exceed the total limit.
 */
export interface CouponForm {
  code: string;
  type: string;
  value: string;
  minOrderValue: string;
  maxUses: string;
  maxUsesPerCustomer: string;
  percentageCap: string;
  startsAt: string;
  expiresAt: string;
}

/** First validation error, or '' when the form may save. */
export function validateCouponForm(form: CouponForm): string {
  if (!form.code.trim()) return 'Coupon code is required.';
  const value = Number(form.value);
  if (form.value.trim() === '' || !Number.isFinite(value) || value <= 0) {
    return 'Value must be greater than 0.';
  }
  if (form.type === 'percentage' && value > 100) {
    return 'A percentage coupon must be between 0 and 100.';
  }
  const nonNegative: Array<[string, string]> = [
    [form.minOrderValue, 'Min order value'],
    [form.percentageCap, 'Percentage cap'],
  ];
  for (const [raw, label] of nonNegative) {
    if (raw.trim() !== '' && (!Number.isFinite(Number(raw)) || Number(raw) < 0)) {
      return `${label} cannot be negative.`;
    }
  }
  const positiveInt: Array<[string, string]> = [
    [form.maxUses, 'Max uses'],
    [form.maxUsesPerCustomer, 'Per-customer limit'],
  ];
  for (const [raw, label] of positiveInt) {
    if (raw.trim() !== '' && (!Number.isInteger(Number(raw)) || Number(raw) <= 0)) {
      return `${label} must be a whole number greater than 0.`;
    }
  }
  if (
    form.maxUses.trim() !== '' &&
    form.maxUsesPerCustomer.trim() !== '' &&
    Number(form.maxUsesPerCustomer) > Number(form.maxUses)
  ) {
    return 'Per-customer limit cannot exceed max uses.';
  }
  if (form.startsAt && form.expiresAt && form.expiresAt <= form.startsAt) {
    return 'Expiry must be after the start.';
  }
  return '';
}

/**
 * Activate/deactivate in one click from the row/bulk bar. Sends the
 * full known row (not just isActive) so a full-replace update cannot
 * wipe value/limits; null fields are omitted, never sent as null.
 */
export function couponTogglePayload(
  coupon: Record<string, unknown>,
  isActive: boolean,
): Record<string, unknown> {
  const payload: Record<string, unknown> = { isActive };
  for (const key of [
    'code', 'type', 'value', 'minOrderValue', 'maxUses',
    'maxUsesPerCustomer', 'percentageCap', 'startsAt', 'expiresAt',
  ]) {
    const v = coupon[key];
    if (v !== null && v !== undefined && v !== '') payload[key] = v;
  }
  return payload;
}

/** Coupons in `selected` that actually change state for a bulk toggle. */
export function bulkToggleTargets(
  list: Array<Record<string, unknown>>,
  selected: string[],
  isActive: boolean,
): Array<Record<string, unknown>> {
  return list.filter(
    (c) => selected.includes(c['id'] as string) && Boolean(c['isActive']) !== isActive,
  );
}
