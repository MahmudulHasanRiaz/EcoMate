import { useEffect, useState } from 'react';
import type {
  BlockingArea,
  BlockingMode,
  OneTimeFee,
  PricingDocument,
} from '../types';
import { useAuth } from '../auth';
import { readJson } from '../lib/api';
import {
  BLOCKING_AREA_LABELS,
  formatMoney2dp,
  meteringExampleLine,
  SELECTABLE_BLOCKING_AREAS,
} from '../lib/pricing';
import {
  checkBaseFeeAgainstFloor,
  checkRateAgainstFloor,
  METER_DEFS,
} from '../lib/pricing-console';
import type { CommercialConfigView, RateCard } from '../types';
import { FeaturePicker } from '../components/feature-picker';

// Limit keys + labels live in lib/limits.ts (mirror of
// @ecomate/shared-types/limits) — imported for use here and
// re-exported so the existing imports from './plans-pricing' keep
// working.
import { LIMIT_KEYS, LIMIT_LABELS } from '../lib/limits';
export { LIMIT_KEYS, LIMIT_LABELS };

export type PricingCycle = 'MONTHLY' | 'YEARLY' | 'WEEKLY_7D' | 'CUSTOM';

export interface OneTimeFeeForm {
  key: string;
  label: string;
  amount: string;
  effectType: 'setup' | 'limit_increase' | 'rate_tier' | 'feature_unlock';
  limitKey: string;
  limitDelta: string;
  perOrderRate: string;
  features: string[];
}

export interface FeaturePriceForm {
  featureKey: string;
  amount: string;
  period: 'MONTHLY' | 'YEARLY' | 'ONE_TIME' | 'CUSTOM_DAYS';
  periodDays: string;
  included: boolean;
}

export interface MeterForm {
  metric: string;
  included: string;
  rate: string;
  window: 'BILLING_PERIOD' | 'CALENDAR_MONTH';
}

export interface PricingForm {
  cycle: PricingCycle;
  intervalDays: string;
  meteringEnabled: boolean;
  meteringIncluded: string;
  meteringRate: string;
  meteringMinimum: string;
  meteringWindow: 'BILLING_PERIOD' | 'CALENDAR_MONTH';
  featurePrices: FeaturePriceForm[];
  meters: MeterForm[];
  freeMonths: string;
  oneTimeFees: OneTimeFeeForm[];
  overLimit: Record<string, 'block' | 'charge'>;
  blockingMode: BlockingMode;
  blockedAreas: BlockingArea[];
}

export const EMPTY_ONE_TIME_FEE: OneTimeFeeForm = {
  key: '',
  label: '',
  amount: '',
  effectType: 'setup',
  limitKey: 'products',
  limitDelta: '',
  perOrderRate: '',
  features: [],
};

export const EMPTY_PRICING_FORM: PricingForm = {
  cycle: 'MONTHLY',
  intervalDays: '',
  meteringEnabled: false,
  meteringIncluded: '0',
  meteringRate: '',
  meteringMinimum: '',
  meteringWindow: 'BILLING_PERIOD',
  featurePrices: [],
  meters: [],
  freeMonths: '',
  oneTimeFees: [],
  overLimit: {},
  blockingMode: 'grace_then_block',
  blockedAreas: [],
};

/** Hydrate the pricing form from a stored document (new-version prefill). */
export function pricingFormFrom(
  pricing: PricingDocument | null | undefined,
  interval: string,
  intervalDays?: number | null,
): PricingForm {
  const cycle: PricingCycle =
    pricing?.billingCycle === 'WEEKLY_7D'
      ? 'WEEKLY_7D'
      : pricing?.billingCycle === 'YEARLY'
        ? 'YEARLY'
        : interval === 'CUSTOM' && intervalDays === 7
          ? 'WEEKLY_7D'
          : interval === 'CUSTOM'
            ? 'CUSTOM'
            : interval === 'YEARLY'
              ? 'YEARLY'
              : 'MONTHLY';
  const metering = pricing?.metering;
  return {
    cycle,
    intervalDays:
      cycle === 'CUSTOM' && intervalDays ? String(intervalDays) : '',
    meteringEnabled: !!metering,
    meteringIncluded: String(metering?.included ?? 0),
    meteringRate:
      metering?.ratePerUnit !== undefined ? String(metering.ratePerUnit) : '',
    meteringMinimum:
      metering?.minimumMonthly !== undefined &&
      metering.minimumMonthly !== null
        ? String(metering.minimumMonthly)
        : '',
    meteringWindow: metering?.window ?? 'BILLING_PERIOD',
    featurePrices: (pricing?.featurePrices ?? []).map((entry) => ({
      featureKey: entry.featureKey,
      amount: String(entry.amount),
      period: entry.period,
      periodDays: String(entry.periodDays ?? 30),
      included: !!entry.included,
    })),
    meters: (pricing?.meters ?? []).map((meter) => ({
      metric: meter.metric,
      included: String(meter.included ?? 0),
      rate: String(meter.ratePerUnit),
      window: meter.window ?? 'CALENDAR_MONTH',
    })),
    freeMonths:
      pricing?.freeMonths !== undefined && pricing.freeMonths > 0
        ? String(pricing.freeMonths)
        : '',
    oneTimeFees: (pricing?.oneTimeFees ?? []).map((fee) => {
      const base: OneTimeFeeForm = {
        ...EMPTY_ONE_TIME_FEE,
        key: fee.key,
        label: fee.label,
        amount: String(fee.amount),
        effectType: fee.effect.type,
      };
      if (fee.effect.type === 'limit_increase') {
        const [limitKey, limitDelta] = Object.entries(fee.effect.limits)[0] ?? [
          'products',
          0,
        ];
        base.limitKey = limitKey;
        base.limitDelta = String(limitDelta);
      } else if (fee.effect.type === 'rate_tier') {
        base.perOrderRate = String(fee.effect.perOrderRate);
      } else if (fee.effect.type === 'feature_unlock') {
        base.features = [...fee.effect.features];
      }
      return base;
    }),
    overLimit: { ...(pricing?.overLimit ?? {}) },
    blockingMode: pricing?.blocking?.mode ?? 'grace_then_block',
    blockedAreas: [...(pricing?.blocking?.blockedAreas ?? [])].filter(
      (area) => SELECTABLE_BLOCKING_AREAS.includes(area),
    ),
  };
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Builds the pricing document + interval fields for a version write.
 * The document drives price (baseFee) and interval (billingCycle) on the
 * server; the returned interval fields must agree with the cycle or the
 * server rejects the write (400), so they are derived here, never typed
 * separately.
 */
export function buildPricingBody(
  form: PricingForm,
  price: number,
  currency: string,
): {
  body: Record<string, unknown>;
} | { error: string } {
  const pricing: Record<string, unknown> = {
    pricingVersion: 1,
    baseFee: { amount: price, currency },
  };
  let interval: 'MONTHLY' | 'YEARLY' | 'CUSTOM' = 'MONTHLY';
  let intervalDays: number | undefined;
  if (form.cycle === 'MONTHLY') {
    pricing.billingCycle = 'MONTHLY';
  } else if (form.cycle === 'YEARLY') {
    pricing.billingCycle = 'YEARLY';
    interval = 'YEARLY';
  } else if (form.cycle === 'WEEKLY_7D') {
    pricing.billingCycle = 'WEEKLY_7D';
    interval = 'CUSTOM';
    intervalDays = 7;
  } else {
    const days = Number(form.intervalDays);
    if (!Number.isInteger(days) || days < 1) {
      return { error: 'A custom interval needs an interval length in days (1 or more).' };
    }
    interval = 'CUSTOM';
    intervalDays = days;
  }

  if (form.freeMonths.trim() !== '') {
    const months = Number(form.freeMonths);
    if (!Number.isInteger(months) || months < 0 || months > 120) {
      return { error: 'Free months must be a whole number between 0 and 120.' };
    }
    if (months > 0) pricing.freeMonths = months;
  }

  if (form.meteringEnabled) {
    const included = Number(form.meteringIncluded);
    const rate = Number(form.meteringRate);
    if (!Number.isInteger(included) || included < 0) {
      return { error: 'Included units must be a whole number of 0 or more.' };
    }
    if (!Number.isFinite(rate) || rate < 0) {
      return { error: 'Per-order rate must be a number of 0 or more.' };
    }
    let minimum: number | null = null;
    if (form.meteringMinimum.trim() !== '') {
      minimum = Number(form.meteringMinimum);
      if (!Number.isFinite(minimum) || minimum < 0) {
        return { error: 'Minimum monthly must be a number of 0 or more.' };
      }
    }
    pricing.metering = {
      metric: 'orders_per_month',
      included,
      ratePerUnit: rate,
      minimumMonthly: minimum,
      window: form.meteringWindow,
    };
  }

  if (form.meters.length > 0) {
    const meters = [];
    for (const [index, meter] of form.meters.entries()) {
      const included = Number(meter.included);
      const rate = Number(meter.rate);
      if (!Number.isInteger(included) || included < 0) {
        return { error: `Meter ${index + 1}: included must be a whole number of 0 or more.` };
      }
      if (!Number.isFinite(rate) || rate < 0) {
        return { error: `Meter ${index + 1}: rate must be a number of 0 or more.` };
      }
      meters.push({
        metric: meter.metric,
        included,
        ratePerUnit: rate,
        minimumMonthly: null,
        window: meter.window,
      });
    }
    pricing.meters = meters;
  }

  if (form.featurePrices.length > 0) {
    const featurePrices = [];
    for (const [index, entry] of form.featurePrices.entries()) {
      if (!entry.featureKey) {
        return { error: `Feature price ${index + 1}: pick a feature.` };
      }
      const amount = Number(entry.amount);
      if (!Number.isFinite(amount) || amount < 0) {
        return { error: `Feature price ${index + 1}: amount must be a number of 0 or more.` };
      }
      featurePrices.push({
        featureKey: entry.featureKey,
        amount,
        period: entry.period,
        ...(entry.period === 'CUSTOM_DAYS'
          ? { periodDays: Number(entry.periodDays) || 30 }
          : {}),
        ...(entry.included ? { included: true } : {}),
      });
    }
    pricing.featurePrices = featurePrices;
  }

  if (form.oneTimeFees.length > 0) {
    const fees: OneTimeFee[] = [];
    const seen = new Set<string>();
    for (const [index, fee] of form.oneTimeFees.entries()) {
      const at = `One-time fee ${index + 1}`;
      const key = slugify(fee.key || fee.label);
      if (!key) return { error: `${at}: give it a label (or a key).` };
      if (seen.has(key)) {
        return { error: `${at}: the key "${key}" is used twice.` };
      }
      seen.add(key);
      if (!fee.label.trim()) return { error: `${at}: label is required.` };
      const amount = Number(fee.amount);
      if (!Number.isFinite(amount) || amount < 0) {
        return { error: `${at}: amount must be a number of 0 or more.` };
      }
      let effect: OneTimeFee['effect'];
      if (fee.effectType === 'setup') {
        effect = { type: 'setup' };
      } else if (fee.effectType === 'limit_increase') {
        const delta = Number(fee.limitDelta);
        if (!Number.isInteger(delta) || delta <= 0) {
          return { error: `${at}: limit increase needs a positive whole-number delta.` };
        }
        effect = {
          type: 'limit_increase',
          limits: { [fee.limitKey]: delta },
        };
      } else if (fee.effectType === 'rate_tier') {
        const rate = Number(fee.perOrderRate);
        if (!Number.isFinite(rate) || rate < 0) {
          return { error: `${at}: per-order rate must be a number of 0 or more.` };
        }
        effect = { type: 'rate_tier', perOrderRate: rate };
      } else {
        const features = [...fee.features];
        if (features.length === 0) {
          return { error: `${at}: list at least one feature key to unlock.` };
        }
        effect = { type: 'feature_unlock', features };
      }
      fees.push({ key, label: fee.label.trim(), amount, effect });
    }
    pricing.oneTimeFees = fees;
  }

  const overLimit: Record<string, 'block' | 'charge'> = {};
  for (const [key, behaviour] of Object.entries(form.overLimit)) {
    if (behaviour === 'charge') overLimit[key] = 'charge';
  }
  if (Object.keys(overLimit).length > 0) pricing.overLimit = overLimit;

  if (form.blockedAreas.length > 0) {
    pricing.blocking = {
      mode: form.blockingMode,
      blockedAreas: form.blockedAreas,
    };
  }

  const body: Record<string, unknown> = { pricing, interval };
  if (intervalDays !== undefined) body.intervalDays = intervalDays;
  return { body };
}

/**
 * Live margin preview (B1): the plan's per-order rate and base fee
 * checked against the floor from the effective commercial config +
 * effective rate card. A red warning shows below the floor; the
 * server re-checks on publish. When no config/card exists yet, the
 * preview says so instead of guessing.
 */
export function MarginPreview({
  baseFee,
  rate,
  included,
}: {
  baseFee?: number;
  rate: number | null;
  included: number;
}) {
  const { api } = useAuth();
  const [config, setConfig] = useState<CommercialConfigView | null>(null);
  const [card, setCard] = useState<RateCard | null>(null);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      api('/pricing/commercial-config/effective').then((r) => readJson<CommercialConfigView>(r)),
      api('/pricing/rate-cards/effective').then((r) => readJson<RateCard | null>(r)),
    ])
      .then(([effectiveConfig, effectiveCard]) => {
        if (cancelled) return;
        setConfig(effectiveConfig);
        setCard(effectiveCard);
      })
      .catch(() => {
        if (!cancelled) setUnavailable(true);
      });
    return () => {
      cancelled = true;
    };
  }, [api]);

  if (unavailable || !config || !card) {
    return (
      <p className="muted-note">
        Margin preview unavailable — no effective commercial config or rate card yet.
      </p>
    );
  }
  const entry = card.entries.find((e) => e.meterKey === 'orders_per_month');
  if (!entry) {
    return <p className="muted-note">Margin preview unavailable — the rate card has no orders cost.</p>;
  }
  const lines: { label: string; check: ReturnType<typeof checkRateAgainstFloor> }[] = [];
  if (rate !== null) {
    lines.push({
      label: `Per-order rate ৳${rate}`,
      check: checkRateAgainstFloor(rate, entry.unitCost, config.minimumMarginPct, config.safetyBufferPct),
    });
  }
  if (baseFee !== undefined && included > 0) {
    lines.push({
      label: `Base fee ৳${baseFee} (${included} included)`,
      check: checkBaseFeeAgainstFloor(baseFee, included, entry.unitCost, config.minimumMarginPct, config.safetyBufferPct),
    });
  }
  if (lines.length === 0) return null;
  return (
    <div>
      <h3 className="subhead">Margin preview (live)</h3>
      {lines.map((line) => (
        <p
          key={line.label}
          className={line.check.result === 'FAIL' ? 'notice notice--error' : 'muted-note'}
        >
          {line.label} — floor {formatMoney2dp(line.check.floorBdt, 'BDT')} · headroom {formatMoney2dp(line.check.headroomBdt, 'BDT')} ({line.check.headroomPct.toFixed(1)}%) ·{' '}
          {line.check.result === 'FAIL'
            ? 'BELOW THE FLOOR — this price sells below cost. Raise it before publishing.'
            : 'above the floor.'}
        </p>
      ))}
      <p className="muted-note">
        Config v{config.version} (min margin {config.minimumMarginPct}%, buffer{' '}
        {config.safetyBufferPct}%) · rate card v{card.version} · figures are examples (G5).
      </p>
    </div>
  );
}

export function PricingFields({
  form,
  onChange,
  currency,
  baseFee,
}: {
  form: PricingForm;
  onChange: (next: PricingForm) => void;
  currency: string;
  /** Plan base fee (BDT) — drives the live margin preview. */
  baseFee?: number;
}) {
  const set = (patch: Partial<PricingForm>) => onChange({ ...form, ...patch });
  const setFee = (index: number, patch: Partial<OneTimeFeeForm>) =>
    set({
      oneTimeFees: form.oneTimeFees.map((fee, i) =>
        i === index ? { ...fee, ...patch } : fee,
      ),
    });
  const rate = Number(form.meteringRate);
  const minimum =
    form.meteringMinimum.trim() === '' ? null : Number(form.meteringMinimum);
  const included = Number(form.meteringIncluded);

  return (
    <>
      <h3 className="subhead">Billing cycle</h3>
      <div className="inline-form">
        <label>
          Billing cycle
          <select
            value={form.cycle}
            onChange={(event) =>
              set({ cycle: event.target.value as PricingCycle })
            }
          >
            <option value="MONTHLY">Monthly</option>
            <option value="YEARLY">Yearly</option>
            <option value="WEEKLY_7D">Every 7 days</option>
            <option value="CUSTOM">Custom (days)</option>
          </select>
        </label>
        {form.cycle === 'CUSTOM' ? (
          <label>
            Interval days
            <input
              type="number"
              min={1}
              step={1}
              value={form.intervalDays}
              onChange={(event) => set({ intervalDays: event.target.value })}
              required
            />
          </label>
        ) : null}
        <label>
          Free months (0 = none)
          <input
            type="number"
            min={0}
            max={120}
            step={1}
            value={form.freeMonths}
            onChange={(event) => set({ freeMonths: event.target.value })}
            placeholder="0"
          />
        </label>
      </div>
      <p className="muted-note">
        Free months are billed at ৳0 after the trial — the first
        {form.freeMonths.trim() !== '' && Number(form.freeMonths) > 0
          ? ` ${form.freeMonths}`
          : ''}{' '}
        billing period{Number(form.freeMonths) === 1 ? '' : 's'} generate no
        invoice.
      </p>

      <h3 className="subhead">Metering (per-order billing)</h3>
      <div className="domain-flags">
        <label>
          <input
            type="checkbox"
            checked={form.meteringEnabled}
            onChange={(event) =>
              set({ meteringEnabled: event.target.checked })
            }
          />
          Bill per order on top of the base fee
        </label>
      </div>
      {form.meteringEnabled ? (
        <>
          <div className="inline-form">
            <label>
              Metric
              <select
                value="orders_per_month"
                disabled
                title="Orders is the only priced meter today — other meters are defined, not yet priced."
                aria-label="Metering metric (orders only today)"
              >
                {METER_DEFS.map((meter) => (
                  <option key={meter.key} value={meter.key} disabled={!meter.priced}>
                    {meter.label}
                    {meter.priced ? '' : ' — defined, not yet priced'}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Included orders per period
              <input
                type="number"
                min={0}
                step={1}
                value={form.meteringIncluded}
                onChange={(event) =>
                  set({ meteringIncluded: event.target.value })
                }
              />
            </label>
            <label>
              Rate per order (BDT)
              <input
                type="number"
                min={0}
                step="0.01"
                value={form.meteringRate}
                onChange={(event) => set({ meteringRate: event.target.value })}
                placeholder="10"
                required
              />
            </label>
            <label>
              Usage window
              <select
                value={form.meteringWindow}
                onChange={(event) =>
                  set({
                    meteringWindow: event.target
                      .value as PricingForm['meteringWindow'],
                  })
                }
              >
                <option value="BILLING_PERIOD">Billing period</option>
                <option value="CALENDAR_MONTH">Calendar month (Dhaka)</option>
              </select>
            </label>
            <label>
              Minimum monthly (BDT, empty = none)
              <input
                type="number"
                min={0}
                step="0.01"
                value={form.meteringMinimum}
                onChange={(event) =>
                  set({ meteringMinimum: event.target.value })
                }
                placeholder="500"
              />
            </label>
          </div>
          {Number.isFinite(rate) && rate >= 0 ? (
            <p className="muted-note">
              Example:{' '}
              {meteringExampleLine(
                rate,
                minimum !== null && Number.isFinite(minimum) ? minimum : null,
                Number.isInteger(included) && included >= 0 ? included : 0,
                currency,
              )}
            </p>
          ) : null}
          <p className="muted-note">
            Calendar-month meters reset on the 1st (Asia/Dhaka), whatever
            the subscription anchor day is.
          </p>
          <MarginPreview
            baseFee={baseFee}
            rate={form.meteringEnabled && Number.isFinite(rate) ? rate : null}
            included={form.meteringEnabled && Number.isInteger(included) && included >= 0 ? included : 0}
          />
        </>
      ) : null}

      <h3 className="subhead">Calendar meters</h3>
      {form.meters.map((meter, index) => (
        <div className="inline-form" key={index}>
          <label>
            Meter
            <select
              value={meter.metric}
              onChange={(event) =>
                set({
                  meters: form.meters.map((row, i) =>
                    i === index ? { ...row, metric: event.target.value } : row,
                  ),
                })
              }
            >
              {METER_DEFS.filter((def) => def.key !== 'orders_per_month').map(
                (def) => (
                  <option key={def.key} value={def.key}>
                    {def.label}
                  </option>
                ),
              )}
            </select>
          </label>
          <label>
            Included per month
            <input
              type="number"
              min={0}
              step={1}
              value={meter.included}
              onChange={(event) =>
                set({
                  meters: form.meters.map((row, i) =>
                    i === index ? { ...row, included: event.target.value } : row,
                  ),
                })
              }
            />
          </label>
          <label>
            Rate per unit (BDT)
            <input
              type="number"
              min={0}
              step="0.0001"
              value={meter.rate}
              onChange={(event) =>
                set({
                  meters: form.meters.map((row, i) =>
                    i === index ? { ...row, rate: event.target.value } : row,
                  ),
                })
              }
              required
            />
          </label>
          <label>
            Window
            <select
              value={meter.window}
              onChange={(event) =>
                set({
                  meters: form.meters.map((row, i) =>
                    i === index
                      ? {
                          ...row,
                          window: event.target.value as MeterForm['window'],
                        }
                      : row,
                  ),
                })
              }
            >
              <option value="CALENDAR_MONTH">Calendar month (Dhaka)</option>
              <option value="BILLING_PERIOD">Billing period</option>
            </select>
          </label>
          <div className="button-row">
            <button
              type="button"
              className="button button--ghost button--sm"
              onClick={() =>
                set({ meters: form.meters.filter((_, i) => i !== index) })
              }
            >
              Remove meter
            </button>
          </div>
        </div>
      ))}
      <div className="button-row">
        <button
          type="button"
          className="button"
          onClick={() =>
            set({
              meters: [
                ...form.meters,
                {
                  metric: 'tracked_events',
                  included: '0',
                  rate: '',
                  window: 'CALENDAR_MONTH',
                },
              ],
            })
          }
        >
          Add meter
        </button>
      </div>

      <h3 className="subhead">Feature prices in this package</h3>
      <p className="muted-note">
        Overrides the catalog feature price for this package only.
        Included = bundled at no extra charge.
      </p>
      {form.featurePrices.map((entry, index) => (
        <div className="inline-form" key={index}>
          <div className="feature-picker-field">
            <span className="field-label">Feature</span>
            <FeaturePicker
              value={entry.featureKey ? [entry.featureKey] : []}
              onChange={(features) =>
                set({
                  featurePrices: form.featurePrices.map((row, i) =>
                    i === index
                      ? { ...row, featureKey: features[features.length - 1] ?? '' }
                      : row,
                  ),
                })
              }
            />
          </div>
          <label>
            Amount (BDT)
            <input
              type="number"
              min={0}
              step="0.01"
              value={entry.amount}
              onChange={(event) =>
                set({
                  featurePrices: form.featurePrices.map((row, i) =>
                    i === index ? { ...row, amount: event.target.value } : row,
                  ),
                })
              }
              required
            />
          </label>
          <label>
            Period
            <select
              value={entry.period}
              onChange={(event) =>
                set({
                  featurePrices: form.featurePrices.map((row, i) =>
                    i === index
                      ? {
                          ...row,
                          period: event.target
                            .value as FeaturePriceForm['period'],
                        }
                      : row,
                  ),
                })
              }
            >
              <option value="MONTHLY">Monthly</option>
              <option value="YEARLY">Yearly</option>
              <option value="CUSTOM_DAYS">Custom (days)</option>
              <option value="ONE_TIME">One-time</option>
            </select>
          </label>
          {entry.period === 'CUSTOM_DAYS' ? (
            <label>
              Period days
              <input
                type="number"
                min={1}
                step={1}
                value={entry.periodDays}
                onChange={(event) =>
                  set({
                    featurePrices: form.featurePrices.map((row, i) =>
                      i === index
                        ? { ...row, periodDays: event.target.value }
                        : row,
                    ),
                  })
                }
              />
            </label>
          ) : null}
          <label>
            <input
              type="checkbox"
              checked={entry.included}
              onChange={(event) =>
                set({
                  featurePrices: form.featurePrices.map((row, i) =>
                    i === index ? { ...row, included: event.target.checked } : row,
                  ),
                })
              }
            />{' '}
            Included in package
          </label>
          <div className="button-row">
            <button
              type="button"
              className="button button--ghost button--sm"
              onClick={() =>
                set({
                  featurePrices: form.featurePrices.filter(
                    (_, i) => i !== index,
                  ),
                })
              }
            >
              Remove
            </button>
          </div>
        </div>
      ))}
      <div className="button-row">
        <button
          type="button"
          className="button"
          onClick={() =>
            set({
              featurePrices: [
                ...form.featurePrices,
                {
                  featureKey: '',
                  amount: '',
                  period: 'MONTHLY',
                  periodDays: '30',
                  included: false,
                },
              ],
            })
          }
        >
          Add feature price
        </button>
      </div>

      <h3 className="subhead">One-time fees</h3>
      {form.oneTimeFees.length === 0 ? (
        <p className="muted-note">
          No one-time fees. Add setup fees, limit-increase packs, rate tiers
          or feature unlocks — operators sell them from the tenant page.
        </p>
      ) : null}
      {form.oneTimeFees.map((fee, index) => (
        <div className="inline-form" key={index}>
          <label>
            Label
            <input
              value={fee.label}
              onChange={(event) =>
                setFee(index, { label: event.target.value })
              }
              placeholder="Extra products pack"
              required
            />
          </label>
          <label>
            Key (optional — derived from the label)
            <input
              value={fee.key}
              onChange={(event) => setFee(index, { key: event.target.value })}
              placeholder="extra-products"
            />
          </label>
          <label>
            Amount (BDT)
            <input
              type="number"
              min={0}
              step="0.01"
              value={fee.amount}
              onChange={(event) =>
                setFee(index, { amount: event.target.value })
              }
              required
            />
          </label>
          <label>
            Effect
            <select
              value={fee.effectType}
              onChange={(event) =>
                setFee(index, {
                  effectType: event.target.value as OneTimeFeeForm['effectType'],
                })
              }
            >
              <option value="setup">Setup fee (no effect)</option>
              <option value="limit_increase">Limit increase</option>
              <option value="rate_tier">Per-order rate tier</option>
              <option value="feature_unlock">Feature unlock</option>
            </select>
          </label>
          {fee.effectType === 'limit_increase' ? (
            <>
              <label>
                Limit
                <select
                  value={fee.limitKey}
                  onChange={(event) =>
                    setFee(index, { limitKey: event.target.value })
                  }
                >
                  {LIMIT_KEYS.map((key) => (
                    <option key={key} value={key}>
                      {LIMIT_LABELS[key]}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Increase by
                <input
                  type="number"
                  min={1}
                  step={1}
                  value={fee.limitDelta}
                  onChange={(event) =>
                    setFee(index, { limitDelta: event.target.value })
                  }
                  placeholder="200"
                  required
                />
              </label>
            </>
          ) : null}
          {fee.effectType === 'rate_tier' ? (
            <label>
              New per-order rate (BDT)
              <input
                type="number"
                min={0}
                step="0.01"
                value={fee.perOrderRate}
                onChange={(event) =>
                  setFee(index, { perOrderRate: event.target.value })
                }
                placeholder="1.50"
                required
              />
            </label>
          ) : null}
          {fee.effectType === 'feature_unlock' ? (
            <div className="feature-picker-field">
              <span className="field-label">Features to unlock</span>
              <FeaturePicker
                value={fee.features}
                onChange={(features) => setFee(index, { features })}
              />
            </div>
          ) : null}
          <div className="button-row">
            <button
              type="button"
              className="button button--ghost button--sm"
              onClick={() =>
                set({
                  oneTimeFees: form.oneTimeFees.filter((_, i) => i !== index),
                })
              }
            >
              Remove fee
            </button>
          </div>
        </div>
      ))}
      <div className="button-row">
        <button
          type="button"
          className="button"
          onClick={() =>
            set({
              oneTimeFees: [...form.oneTimeFees, { ...EMPTY_ONE_TIME_FEE }],
            })
          }
        >
          Add one-time fee
        </button>
      </div>

      <h3 className="subhead">Over-limit behaviour</h3>
      <p className="muted-note">
        What happens when a tenant passes a plan limit. Block is the default;
        Charge bills the overage instead (only meaningful for metered
        metrics).
      </p>
      <div className="inline-form">
        {LIMIT_KEYS.map((key) => (
          <label key={key}>
            {LIMIT_LABELS[key]}
            <select
              value={form.overLimit[key] ?? 'block'}
              onChange={(event) =>
                set({
                  overLimit: {
                    ...form.overLimit,
                    [key]: event.target.value as 'block' | 'charge',
                  },
                })
              }
            >
              <option value="block">Block</option>
              <option value="charge">Charge</option>
            </select>
          </label>
        ))}
      </div>

      <h3 className="subhead">Strict blocking</h3>
      <p className="muted-note">
        When a subscription is past due, these areas stop working for the
        tenant until payment lands. Reads are never blocked. Leave all areas
        unchecked for the default (grace, then nothing blocked).
      </p>
      <div className="inline-form">
        <label>
          Blocking mode
          <select
            value={form.blockingMode}
            onChange={(event) =>
              set({ blockingMode: event.target.value as BlockingMode })
            }
          >
            <option value="grace_then_block">
              Block after the grace period
            </option>
            <option value="block_immediately">
              Block immediately when past due
            </option>
          </select>
        </label>
      </div>
      <div className="domain-flags">
        {SELECTABLE_BLOCKING_AREAS.map((area) => (
          <label key={area}>
            <input
              type="checkbox"
              checked={form.blockedAreas.includes(area)}
              onChange={(event) =>
                set({
                  blockedAreas: event.target.checked
                    ? [...form.blockedAreas, area]
                    : form.blockedAreas.filter((a) => a !== area),
                })
              }
            />
            {BLOCKING_AREA_LABELS[area]}
          </label>
        ))}
      </div>
    </>
  );
}
