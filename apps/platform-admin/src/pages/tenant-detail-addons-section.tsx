/**
 * TenantDetailAddOnsSection — add-on editor slice for the tenant-detail
 * "Add-ons" tab (design copy, not yet wired into tenant-detail.tsx).
 *
 * Drop-in target: apps/platform-admin/src/pages/ (same relative imports
 * as tenant-detail.tsx / tenant-pricing.tsx). It replaces the flat
 * read-only table in the addons tab; attach stays in TenantPricingCard.
 *
 * Backend contract assumed (confirm before wiring):
 *  - GET  /tenants/:id/add-ons  -> SubscriptionAddOn[] as today, plus
 *    optional per-row override fields read defensively below:
 *    `priceOverride`, `intervalOverride`, `intervalDays`,
 *    `meteringOverride` (or a nested `pricing` object with the same
 *    keys). Absent override = catalogue/plan default applies.
 *  - PATCH /tenants/:id/add-ons/:addOnId/pricing
 *      { price, interval, intervalDays,
 *        metering: { metric, ratePerUnit, included } | null }
 *    Clearing an override sends price/interval/intervalDays = null and
 *    metering = null (server falls back to the default). If the API
 *    prefers DELETE for clearing, only `savePricing` changes.
 *  - POST   /tenants/:id/add-ons/:addOnId/confirm   (existing)
 *  - DELETE /tenants/:id/add-ons/:addOnId  { effectiveAt: 'immediate' }
 *    (existing, mirrors tenant-pricing.tsx detach)
 *
 * Money truth: subtotals use the EFFECTIVE price (override ?? default)
 * normalised to a monthly equivalent. One-time fees and metered rates
 * are never folded into the recurring subtotal — they are shown apart,
 * because folding them in would invent a monthly number.
 */
import { useMemo, useRef, useState } from 'react';
import {
  CheckCheck,
  ChevronDown,
  Layers,
  RotateCcw,
  Search,
  Unlink,
} from 'lucide-react';
import { plainActionError, readJson } from '../lib/api';
import { formatDate, formatMoney } from '../lib/format';
import type { SubscriptionAddOn } from '../types';
import { ConfirmDialog, ErrorNote, InfoTip, Skeleton } from '../components/ui';
import { addOnCounts, addOnCountsLabel } from '../lib/add-on-counts';
import { isPlaceholderPricedAddOn } from '../lib/add-on-placeholder';

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

export type AddOnBillingInterval =
  | 'DAILY'
  | 'WEEKLY'
  | 'MONTHLY'
  | 'YEARLY'
  | 'ONE_TIME'
  | 'CUSTOM';

export type AddOnMeterMetric =
  | 'orders_per_month'
  | 'emails_sent'
  | 'sync_operations'
  | 'tracked_events'
  | 'storage_gb_months'
  | 'swu';

export interface AddOnMetering {
  metric: AddOnMeterMetric;
  ratePerUnit: number;
  /** Units included in the fixed price before the rate applies. */
  included: number;
}

export interface AddOnPricing {
  price: number;
  interval: AddOnBillingInterval;
  /** Only for interval === 'CUSTOM'. */
  intervalDays: number | null;
  metering: AddOnMetering | null;
}

/** Catalogue/plan default for one add-on, keyed by addOnId. */
export type AddOnPricingDefaults = Record<string, Partial<AddOnPricing>>;

type ApiFn = (path: string, init?: RequestInit) => Promise<Response>;

export interface TenantDetailAddOnsSectionProps {
  tenantId: string;
  /** Rows from GET /tenants/:id/add-ons (parent owns fetching). */
  rows: SubscriptionAddOn[];
  loading?: boolean;
  /** SUPERADMIN/BILLING, mirrors tenant-pricing.tsx. Default false. */
  canWrite?: boolean;
  /** useAuth().api from the parent page. */
  api: ApiFn;
  /**
   * Plan-level defaults per addOnId. Wins over the catalogue
   * row.addOn price/interval when the plan bundles a different rate.
   */
  defaults?: AddOnPricingDefaults;
  /** Fallback currency when a row has none. Default 'BDT'. */
  currency?: string;
  /** Called after any successful write so the parent can reload. */
  onChanged?: () => void;
  /** Optional notice sink; falls back to an internal notice line. */
  onNotice?: (message: string) => void;
}

type RowStatus =
  | 'billed'
  | 'trial-unconfirmed'
  | 'trial-confirmed'
  | 'scheduled'
  | 'ended';

const INTERVALS: { value: AddOnBillingInterval; label: string; per: string }[] = [
  { value: 'DAILY', label: 'Daily', per: 'day' },
  { value: 'WEEKLY', label: 'Weekly', per: 'week' },
  { value: 'MONTHLY', label: 'Monthly', per: 'month' },
  { value: 'YEARLY', label: 'Yearly', per: 'year' },
  { value: 'CUSTOM', label: 'Custom', per: 'period' },
];

const METRICS: { value: AddOnMeterMetric; label: string; unit: string }[] = [
  { value: 'orders_per_month', label: 'Per order', unit: 'order' },
  { value: 'emails_sent', label: 'Per email', unit: 'email' },
  { value: 'sync_operations', label: 'Per sync operation', unit: 'sync' },
  { value: 'tracked_events', label: 'Per tracked event', unit: 'event' },
  { value: 'storage_gb_months', label: 'Per GB-month storage', unit: 'GB-month' },
  { value: 'swu', label: 'Per SWU', unit: 'SWU' },
];

const STATUS_META: Record<
  RowStatus,
  { label: string; tone: string; group: string }
> = {
  billed: { label: 'Billed', tone: 'success', group: 'Billed' },
  'trial-confirmed': {
    label: 'Trial — confirmed',
    tone: 'accent',
    group: 'Trial — confirmed',
  },
  'trial-unconfirmed': {
    label: 'Trial — not billed',
    tone: 'warning',
    group: 'Trial — awaiting confirmation',
  },
  scheduled: { label: 'Scheduled', tone: 'info', group: 'Scheduled' },
  ended: { label: 'Ended', tone: 'neutral', group: 'Ended (history)' },
};

const GROUP_ORDER: RowStatus[] = [
  'trial-unconfirmed',
  'billed',
  'trial-confirmed',
  'scheduled',
  'ended',
];

/* ------------------------------------------------------------------ */
/* Pricing maths                                                       */
/* ------------------------------------------------------------------ */

function normaliseInterval(raw: string | null | undefined): AddOnBillingInterval {
  switch ((raw ?? '').toUpperCase()) {
    case 'DAILY':
    case 'DAY':
      return 'DAILY';
    case 'WEEKLY':
    case 'WEEK':
      return 'WEEKLY';
    case 'YEARLY':
    case 'YEAR':
    case 'ANNUAL':
      return 'YEARLY';
    case 'ONE_TIME':
    case 'ONETIME':
    case 'ONE-TIME':
      return 'ONE_TIME';
    case 'CUSTOM':
      return 'CUSTOM';
    default:
      return 'MONTHLY';
  }
}

/** Monthly equivalent of a recurring price; null for one-time. */
export function monthlyEquivalent(pricing: AddOnPricing): number | null {
  const { price, interval, intervalDays } = pricing;
  switch (interval) {
    case 'DAILY':
      return (price * 365) / 12;
    case 'WEEKLY':
      return (price * 52) / 12;
    case 'MONTHLY':
      return price;
    case 'YEARLY':
      return price / 12;
    case 'CUSTOM':
      return intervalDays && intervalDays > 0
        ? (price * 365) / 12 / intervalDays
        : null;
    case 'ONE_TIME':
      return null;
  }
}

function perLabel(pricing: AddOnPricing): string {
  if (pricing.interval === 'CUSTOM') {
    return pricing.intervalDays
      ? `every ${pricing.intervalDays} day${pricing.intervalDays === 1 ? '' : 's'}`
      : 'custom period';
  }
  return INTERVALS.find((i) => i.value === pricing.interval)?.per ?? 'month';
}

function rowStatus(row: SubscriptionAddOn): RowStatus {
  if (row.endedAt && new Date(row.endedAt).getTime() <= Date.now()) {
    return 'ended';
  }
  const scheduled =
    row.state === 'SCHEDULED' ||
    (!row.state && new Date(row.startedAt).getTime() > Date.now());
  if (scheduled) return 'scheduled';
  if (row.trialGranted && !row.confirmedAt) return 'trial-unconfirmed';
  if (row.trialGranted) return 'trial-confirmed';
  return 'billed';
}

/** Default (plan ?? catalogue) and effective (override ?? default). */
function resolvePricing(
  row: SubscriptionAddOn,
  defaults?: AddOnPricingDefaults,
): { fallback: AddOnPricing; effective: AddOnPricing; overridden: boolean } {
  const plan = defaults?.[row.addOnId];
  const fallback: AddOnPricing = {
    price: Number(plan?.price ?? row.addOn?.price ?? 0),
    interval: plan?.interval ?? normaliseInterval(row.addOn?.interval),
    intervalDays: plan?.intervalDays ?? null,
    metering: plan?.metering ?? null,
  };
  // Override fields are not in ../types yet; read them defensively so
  // this section works before/after the type lands.
  const raw = row as SubscriptionAddOn & {
    priceOverride?: number | string | null;
    intervalOverride?: string | null;
    intervalDays?: number | null;
    meteringOverride?: AddOnMetering | null;
    pricing?: {
      price?: number | string | null;
      interval?: string | null;
      intervalDays?: number | null;
      metering?: AddOnMetering | null;
    } | null;
  };
  const price = raw.pricing?.price ?? raw.priceOverride;
  const interval = raw.pricing?.interval ?? raw.intervalOverride;
  const metering = raw.pricing?.metering ?? raw.meteringOverride;
  const overridden =
    price != null || interval != null || metering != null;
  const effective: AddOnPricing = overridden
    ? {
        price: price != null ? Number(price) : fallback.price,
        interval: interval ? normaliseInterval(interval) : fallback.interval,
        intervalDays:
          raw.pricing?.intervalDays ?? raw.intervalDays ?? fallback.intervalDays,
        metering: metering ?? fallback.metering,
      }
    : fallback;
  return { fallback, effective, overridden };
}

function pricingSummary(
  pricing: AddOnPricing,
  currency: string,
): string {
  const base =
    pricing.interval === 'ONE_TIME'
      ? `${formatMoney(pricing.price, currency)} one-time`
      : `${formatMoney(pricing.price, currency)} / ${perLabel(pricing)}`;
  if (!pricing.metering) return base;
  const unit =
    METRICS.find((m) => m.value === pricing.metering?.metric)?.unit ??
    pricing.metering.metric;
  const included =
    pricing.metering.included > 0
      ? ` after ${pricing.metering.included} included`
      : '';
  return `${base} + ${formatMoney(pricing.metering.ratePerUnit, currency)}/${unit}${included}`;
}

/* ------------------------------------------------------------------ */
/* Editor draft                                                        */
/* ------------------------------------------------------------------ */

interface Draft {
  override: boolean;
  price: string;
  interval: AddOnBillingInterval;
  intervalDays: string;
  metered: boolean;
  metric: AddOnMeterMetric;
  ratePerUnit: string;
  included: string;
}

function draftFrom(effective: AddOnPricing, overridden: boolean): Draft {
  return {
    override: overridden,
    price: String(effective.price),
    interval: effective.interval,
    intervalDays: effective.intervalDays ? String(effective.intervalDays) : '30',
    metered: !!effective.metering,
    metric: effective.metering?.metric ?? 'orders_per_month',
    ratePerUnit: effective.metering ? String(effective.metering.ratePerUnit) : '',
    included: effective.metering ? String(effective.metering.included) : '0',
  };
}

function draftPricing(draft: Draft): AddOnPricing {
  return {
    price: Number(draft.price) || 0,
    interval: draft.interval,
    intervalDays:
      draft.interval === 'CUSTOM' ? Number(draft.intervalDays) || null : null,
    metering: draft.metered
      ? {
          metric: draft.metric,
          ratePerUnit: Number(draft.ratePerUnit) || 0,
          included: Number(draft.included) || 0,
        }
      : null,
  };
}

function validateDraft(draft: Draft): string | null {
  if (!draft.override) return null;
  const price = Number(draft.price);
  if (draft.price.trim() === '' || !Number.isFinite(price) || price < 0) {
    return 'Price must be 0 or more.';
  }
  if (draft.interval === 'CUSTOM') {
    const days = Number(draft.intervalDays);
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      return 'Custom period must be a whole number of days, 1–365.';
    }
  }
  if (draft.metered) {
    const rate = Number(draft.ratePerUnit);
    if (draft.ratePerUnit.trim() === '' || !Number.isFinite(rate) || rate < 0) {
      return 'Rate per unit must be 0 or more.';
    }
    const included = Number(draft.included);
    if (!Number.isInteger(included) || included < 0) {
      return 'Included units must be a whole number, 0 or more.';
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Section                                                             */
/* ------------------------------------------------------------------ */

export function TenantDetailAddOnsSection({
  tenantId,
  rows,
  loading = false,
  canWrite = false,
  api,
  defaults,
  currency = 'BDT',
  onChanged,
  onNotice,
}: TenantDetailAddOnsSectionProps) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<RowStatus | 'all'>('all');
  const [grouped, setGrouped] = useState(true);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [detaching, setDetaching] = useState<SubscriptionAddOn | null>(null);
  const [bulkConfirmOpen, setBulkConfirmOpen] = useState(false);
  // P0 (2026-12-27): single Confirm used to bill one-click (Canary
  // incident). Every money/destructive row action now opens a
  // confirm modal naming the price/date consequence first.
  const [confirming, setConfirming] = useState<SubscriptionAddOn | null>(null);
  const [pricingConfirm, setPricingConfirm] =
    useState<SubscriptionAddOn | null>(null);
  const [undo, setUndo] = useState<{ label: string; run: () => Promise<void> } | null>(null);
  const undoRef = useRef(false);

  const enriched = useMemo(
    () =>
      rows.map((row) => ({
        row,
        status: rowStatus(row),
        ...resolvePricing(row, defaults),
        rowCurrency: row.addOn?.currency ?? currency,
      })),
    [rows, defaults, currency],
  );

  const totals = useMemo(() => {
    let billed = 0;
    let trial = 0;
    let oneTime = 0;
    let metered = 0;
    for (const item of enriched) {
      if (item.status === 'ended' || item.status === 'scheduled') continue;
      const monthly = monthlyEquivalent(item.effective);
      if (item.effective.interval === 'ONE_TIME') oneTime += item.effective.price;
      if (item.effective.metering) metered += 1;
      if (monthly == null) continue;
      if (item.status === 'trial-unconfirmed') trial += monthly;
      else billed += monthly;
    }
    return { billed, trial, oneTime, metered };
  }, [enriched]);

  const counts = useMemo(() => {
    const map = new Map<RowStatus, number>();
    for (const item of enriched) map.set(item.status, (map.get(item.status) ?? 0) + 1);
    return map;
  }, [enriched]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return enriched.filter((item) => {
      if (filter !== 'all' && item.status !== filter) return false;
      if (!q) return true;
      const name = (item.row.addOn?.name ?? item.row.addOnId).toLowerCase();
      return name.includes(q) || item.row.addOnId.toLowerCase().includes(q);
    });
  }, [enriched, filter, query]);

  const maxMonthly = Math.max(
    1,
    ...enriched.map((i) => monthlyEquivalent(i.effective) ?? 0),
  );
  const recurringTotal = totals.billed + totals.trial;
  const billedShare =
    recurringTotal > 0 ? (totals.billed / recurringTotal) * 100 : 100;

  const confirmable = visible.filter((i) => i.status === 'trial-unconfirmed');
  const selectedItems = enriched.filter(
    (i) => i.status === 'trial-unconfirmed' && selected.has(i.row.id),
  );
  const selectedMonthly = selectedItems.reduce(
    (sum, i) => sum + (monthlyEquivalent(i.effective) ?? 0),
    0,
  );

  function announce(message: string) {
    // With an Undo pending the notice must render here (the parent
    // notice is text-only); otherwise the parent banner owns it.
    if (undoRef.current) setNotice(message);
    else if (onNotice) onNotice(message);
    else setNotice(message);
  }

  async function run(
    key: string,
    action: () => Promise<void>,
    success: string | (() => string),
  ) {
    if (busy) return;
    setBusy(key);
    setError(null);
    setNotice(null);
    setUndo(null);
    undoRef.current = false;
    try {
      await action();
      announce(typeof success === 'function' ? success() : success);
      onChanged?.();
    } catch (err) {
      setError(plainActionError(err));
    } finally {
      setBusy(null);
    }
  }

  function toggleExpand(item: (typeof enriched)[number]) {
    if (expandedId === item.row.id) {
      setExpandedId(null);
      return;
    }
    setExpandedId(item.row.id);
    setDrafts((prev) =>
      prev[item.row.id]
        ? prev
        : { ...prev, [item.row.id]: draftFrom(item.effective, item.overridden) },
    );
  }

  function patchDraft(rowId: string, patch: Partial<Draft>) {
    setDrafts((prev) => ({ ...prev, [rowId]: { ...prev[rowId], ...patch } }));
  }

  async function savePricing(item: (typeof enriched)[number]) {
    const draft = drafts[item.row.id];
    if (!draft) return;
    const problem = validateDraft(draft);
    if (problem) {
      setError(problem);
      return;
    }
    const pricing = draftPricing(draft);
    const body = draft.override
      ? {
          price: pricing.price,
          interval: pricing.interval,
          intervalDays: pricing.intervalDays,
          metering: pricing.metering,
        }
      : { price: null, interval: null, intervalDays: null, metering: null };
    const previous = item.overridden
      ? {
          price: item.effective.price,
          interval: item.effective.interval,
          intervalDays: item.effective.intervalDays,
          metering: item.effective.metering,
        }
      : { price: null, interval: null, intervalDays: null, metering: null };
    await run(
      `pricing:${item.row.addOnId}`,
      async () => {
        await api(`/tenants/${tenantId}/add-ons/${item.row.addOnId}/pricing`, {
          method: 'PATCH',
          body: JSON.stringify(body),
        }).then((r) => readJson(r));
        // Undo restores the exact previous override (or clears to
        // default) through the same PATCH — the API allows it.
        undoRef.current = true;
        setUndo({
          label: 'Undo pricing change',
          run: async () => {
            await api(`/tenants/${tenantId}/add-ons/${item.row.addOnId}/pricing`, {
              method: 'PATCH',
              body: JSON.stringify(previous),
            }).then((r) => readJson(r));
            setNotice(`${item.row.addOn?.name ?? 'Add-on'} pricing restored.`);
            onChanged?.();
          },
        });
        setDrafts((prev) => {
          const next = { ...prev };
          delete next[item.row.id];
          return next;
        });
      },
      draft.override
        ? `${item.row.addOn?.name ?? 'Add-on'} pricing saved for this tenant — ${pricingSummary(pricing, item.rowCurrency)}.`
        : `${item.row.addOn?.name ?? 'Add-on'} reset to the default price.`,
    );
  }

  async function confirmOne(item: (typeof enriched)[number]) {
    setConfirming(null);
    await run(
      `confirm:${item.row.addOnId}`,
      async () => {
        await api(`/tenants/${tenantId}/add-ons/${item.row.addOnId}/confirm`, {
          method: 'POST',
        }).then((r) => readJson(r));
        setSelected((prev) => {
          const next = new Set(prev);
          next.delete(item.row.id);
          return next;
        });
      },
      `${item.row.addOn?.name ?? 'Add-on'} confirmed — it bills from the next renewal.`,
    );
  }

  async function confirmBulk() {
    if (busy || selectedItems.length === 0) return;
    setBusy('confirm:bulk');
    setError(null);
    setNotice(null);
    let done = 0;
    const failed: string[] = [];
    // Sequential on purpose: each confirm can create billing state,
    // and a partial failure must name exactly which rows failed.
    for (const item of selectedItems) {
      try {
        await api(`/tenants/${tenantId}/add-ons/${item.row.addOnId}/confirm`, {
          method: 'POST',
        }).then((r) => readJson(r));
        done += 1;
      } catch {
        failed.push(item.row.addOn?.name ?? item.row.addOnId);
      }
    }
    setBusy(null);
    setBulkConfirmOpen(false);
    setSelected(new Set());
    if (failed.length > 0) {
      setError(
        `${done} confirmed. Failed: ${failed.join(', ')} — they stay unconfirmed, retry them individually.`,
      );
    } else {
      announce(
        `${done} add-on${done === 1 ? '' : 's'} confirmed — ${formatMoney(selectedMonthly, currency)}/month joins the billed subtotal from the next renewal.`,
      );
    }
    if (done > 0) onChanged?.();
  }

  async function detach() {
    if (!detaching) return;
    const target = detaching;
    let success = `Add-on "${target.addOn?.name ?? ''}" detached.`;
    await run(
      `detach:${target.addOnId}`,
      async () => {
        const result = await api(
          `/tenants/${tenantId}/add-ons/${target.addOnId}`,
          {
            method: 'DELETE',
            body: JSON.stringify({ effectiveAt: 'immediate' }),
          },
        ).then((r) => readJson<SubscriptionAddOn>(r));
        setDetaching(null);
        if (result.cancelledScheduled) {
          success = `Scheduled add-on "${target.addOn?.name ?? ''}" cancelled — it never took effect.`;
        }
      },
      () => success,
    );
  }

  function toggleSelected(rowId: string, checked: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(rowId);
      else next.delete(rowId);
      return next;
    });
  }

  /* ------------------------------ row ------------------------------ */

  function renderRow(item: (typeof enriched)[number]) {
    const { row, status, effective, fallback, overridden, rowCurrency } = item;
    const name = row.addOn?.name ?? row.addOnId;
    const monthly = monthlyEquivalent(effective);
    const expanded = expandedId === row.id;
    const draft = drafts[row.id];
    const readOnly = !canWrite || status === 'ended';
    const draftProblem = draft ? validateDraft(draft) : null;
    const draftDirty =
      !!draft &&
      JSON.stringify(draft) !==
        JSON.stringify(draftFrom(effective, overridden));

    return (
      <li key={row.id} className={`tdao-row${expanded ? ' is-open' : ''}`}>
        <div className="tdao-row-main">
          {canWrite && status === 'trial-unconfirmed' ? (
            <input
              type="checkbox"
              className="tdao-check"
              aria-label={`Select ${name} for bulk confirm`}
              checked={selected.has(row.id)}
              onChange={(e) => toggleSelected(row.id, e.target.checked)}
            />
          ) : (
            <span className="tdao-check-spacer" aria-hidden="true" />
          )}

          <button
            type="button"
            className="tdao-expand"
            aria-expanded={expanded}
            aria-label={`${expanded ? 'Collapse' : 'Edit pricing for'} ${name}`}
            onClick={() => toggleExpand(item)}
          >
            <ChevronDown size={16} aria-hidden="true" />
          </button>

          <div className="tdao-name">
            <strong>{name}</strong>
            <span className="tdao-since">
              {status === 'scheduled'
                ? `Starts ${formatDate(row.startedAt)}`
                : status === 'ended'
                  ? `Ended ${formatDate(row.endedAt)}`
                  : `Since ${formatDate(row.startedAt)}`}
              {overridden ? <em className="tdao-override-tag">override</em> : null}
            </span>
          </div>

          <div className="tdao-price">
            <strong>{pricingSummary(effective, rowCurrency)}</strong>
            {monthly != null && effective.interval !== 'MONTHLY' ? (
              <span>≈ {formatMoney(monthly, rowCurrency)}/month</span>
            ) : effective.metering ? (
              <span>metered</span>
            ) : null}
            <span className="tdao-bar" aria-hidden="true">
              <i
                style={{
                  width: `${Math.min(100, ((monthly ?? 0) / maxMonthly) * 100)}%`,
                }}
              />
            </span>
          </div>

          <span className={`tdao-pill tdao-pill--${STATUS_META[status].tone}`}>
            <i aria-hidden="true" />
            {STATUS_META[status].label}
          </span>
          {!overridden && row.addOn && isPlaceholderPricedAddOn(row.addOn) ? (
            <span
              className="badge badge--warning"
              title="Flat ৳149 seed price with template description — price not yet approved"
            >
              Placeholder price
            </span>
          ) : null}

          <div className="tdao-actions">
            {canWrite && status === 'trial-unconfirmed' ? (
              <button
                type="button"
                className="button button--accent button--sm"
                disabled={!!busy}
                onClick={() => setConfirming(row)}
              >
                {busy === `confirm:${row.addOnId}` ? 'Confirming…' : 'Confirm'}
              </button>
            ) : null}
            {canWrite && status !== 'ended' ? (
              <button
                type="button"
                className="button button--ghost button--sm tdao-detach"
                disabled={!!busy}
                onClick={() => setDetaching(row)}
              >
                <Unlink size={14} aria-hidden="true" />
                {status === 'scheduled' ? 'Cancel' : 'Detach'}
              </button>
            ) : null}
          </div>
        </div>

        {expanded && draft ? (
          <div className="tdao-editor">
            <div className="tdao-editor-head">
              <div>
                <strong>Pricing for this tenant</strong>
                <span>
                  {`Default ${pricingSummary(fallback, rowCurrency)}${defaults?.[row.addOnId] ? ' (from plan)' : ' (from add-on)'}`}
                </span>
              </div>
              <label className="tdao-switch">
                <span>Override</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={draft.override}
                  aria-label={`Override price for ${name}`}
                  disabled={readOnly}
                  className={draft.override ? 'is-on' : ''}
                  onClick={() =>
                    patchDraft(row.id, {
                      override: !draft.override,
                      // Turning override on starts from the default so
                      // the admin edits a real number, never a blank.
                      ...(draft.override
                        ? {}
                        : draftFrom(fallback, true)),
                    })
                  }
                >
                  <i aria-hidden="true" />
                </button>
              </label>
            </div>

            {!draft.override && !readOnly ? (
              <p className="tdao-hint" role="note">
                {'Price fields are disabled because this tenant uses the default price. Turn on Override above to set a tenant-specific price.'}
              </p>
            ) : null}
            <fieldset disabled={readOnly || !draft.override} className="tdao-fields">
              <div className="tdao-field tdao-field--period">
                <span className="tdao-label">Billing period</span>
                <div className="tdao-segmented" role="radiogroup" aria-label="Billing period">
                  {INTERVALS.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={draft.interval === option.value}
                      className={draft.interval === option.value ? 'is-active' : ''}
                      onClick={() => patchDraft(row.id, { interval: option.value })}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
                {draft.interval === 'CUSTOM' ? (
                  <label className="tdao-inline-input">
                    Every
                    <input
                      type="number"
                      min={1}
                      max={365}
                      step={1}
                      value={draft.intervalDays}
                      onChange={(e) =>
                        patchDraft(row.id, { intervalDays: e.target.value })
                      }
                    />
                    days
                  </label>
                ) : null}
              </div>

              <label className="tdao-field">
                <span className="tdao-label">
                  {`Price (${rowCurrency})${draft.interval !== 'ONE_TIME' ? ` / ${perLabel(draftPricing(draft))}` : ''}`}
                </span>
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  inputMode="decimal"
                  value={draft.price}
                  onChange={(e) => patchDraft(row.id, { price: e.target.value })}
                />
              </label>

              <div className="tdao-field tdao-field--metering">
                <label className="tdao-switch tdao-switch--small">
                  <span>Metered pricing</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={draft.metered}
                    aria-label={`Metered pricing for ${name}`}
                    className={draft.metered ? 'is-on' : ''}
                    onClick={() => patchDraft(row.id, { metered: !draft.metered })}
                  >
                    <i aria-hidden="true" />
                  </button>
                </label>
                {draft.metered ? (
                  <div className="tdao-meter-grid">
                    <label>
                      <span className="tdao-label">Metric</span>
                      <select
                        value={draft.metric}
                        onChange={(e) =>
                          patchDraft(row.id, {
                            metric: e.target.value as AddOnMeterMetric,
                          })
                        }
                      >
                        {METRICS.map((m) => (
                          <option key={m.value} value={m.value}>
                            {m.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      <span className="tdao-label">{`Rate / unit (${rowCurrency})`}</span>
                      <input
                        type="number"
                        min={0}
                        step="0.0001"
                        inputMode="decimal"
                        value={draft.ratePerUnit}
                        onChange={(e) =>
                          patchDraft(row.id, { ratePerUnit: e.target.value })
                        }
                      />
                    </label>
                    <label>
                      <span className="tdao-label">Included units</span>
                      <input
                        type="number"
                        min={0}
                        step={1}
                        value={draft.included}
                        onChange={(e) =>
                          patchDraft(row.id, { included: e.target.value })
                        }
                      />
                    </label>
                  </div>
                ) : (
                  <p className="tdao-hint">
                    {'Flat price only. Turn on to charge per order, contact, message, conversation, SMS or email on top.'}
                  </p>
                )}
              </div>
            </fieldset>

            <div className="tdao-editor-foot">
              <p className="tdao-preview" aria-live="polite">
                {draft.override ? (
                  <>
                    This tenant pays{' '}
                    <strong>{pricingSummary(draftPricing(draft), rowCurrency)}</strong>
                    {monthlyEquivalent(draftPricing(draft)) != null &&
                    draft.interval !== 'MONTHLY'
                      ? ` (≈ ${formatMoney(monthlyEquivalent(draftPricing(draft)) ?? 0, rowCurrency)}/month)`
                      : ''}
                    {draft.metered
                      ? ' — metered charges are on top of the fixed price.'
                      : '.'}
                  </>
                ) : (
                  <>
                    Using the default{' '}
                    <strong>{pricingSummary(fallback, rowCurrency)}</strong>.
                    {overridden ? ' Saving removes the current override.' : ''}
                  </>
                )}
              </p>
              {draftProblem ? <p className="tdao-problem">{draftProblem}</p> : null}
              {!readOnly ? (
                <div className="tdao-editor-actions">
                  {draftDirty ? (
                    <button
                      type="button"
                      className="button button--ghost button--sm"
                      disabled={!!busy}
                      onClick={() =>
                        setDrafts((prev) => ({
                          ...prev,
                          [row.id]: draftFrom(effective, overridden),
                        }))
                      }
                    >
                      <RotateCcw size={14} aria-hidden="true" /> Discard
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="button button--accent button--sm"
                    disabled={!!busy || !draftDirty || !!draftProblem}
                    title={
                      draftProblem ??
                      (!draftDirty ? 'No changes to save yet' : undefined)
                    }
                    onClick={() => {
                      const problem = validateDraft(draft);
                      if (problem) {
                        setError(problem);
                        return;
                      }
                      setPricingConfirm(row);
                    }}
                  >
                    {busy === `pricing:${row.addOnId}`
                      ? 'Saving…'
                      : draft.override
                        ? 'Save pricing'
                        : 'Save — use default'}
                  </button>
                </div>
              ) : (
                <p className="tdao-hint">
                  {status === 'ended'
                    ? 'Ended add-ons are history only.'
                    : 'Read-only for your role.'}
                </p>
              )}
            </div>
          </div>
        ) : null}
      </li>
    );
  }

  /* ----------------------------- render ----------------------------- */

  return (
    <section className="card tdao">
      <style>{TDAO_CSS}</style>
      <div className="card-head">
        <div>
          <h2>
            Add-ons
            <InfoTip text="Trial add-ons are free until confirmed — they are never billed before that. Expand a row to set this tenant's own price, billing period or metered rate." />
          </h2>
          {!loading && rows.length > 0 ? (
            <p className="muted-note">
              {`${addOnCounts(rows).live} live · ${addOnCountsLabel(addOnCounts(rows))}`}
            </p>
          ) : null}
        </div>
      </div>

      {error ? <ErrorNote message={error} /> : null}
      {notice ? (
        <div className="notice notice--success" role="status">
          {notice}{' '}
          {undo ? (
            <button
              type="button"
              className="button button--ghost button--sm"
              disabled={!!busy}
              onClick={() => {
                const action = undo;
                setUndo(null);
                void action.run().catch((err) => setError(plainActionError(err)));
              }}
            >
              {undo.label}
            </button>
          ) : null}
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => {
              setNotice(null);
              setUndo(null);
            }}
          >
            ×
          </button>
        </div>
      ) : null}

      {/* Glanceable money strip: billed vs trial pipeline at a look. */}
      <div className="tdao-kpis" aria-label="Add-on totals">
        <div className="tdao-kpi tdao-kpi--billed">
          <span>Billed add-ons</span>
          <strong>{loading ? '…' : `${formatMoney(totals.billed, currency)}/mo`}</strong>
          <small>
            {`${(counts.get('billed') ?? 0) + (counts.get('trial-confirmed') ?? 0)} billing from next renewal`}
          </small>
        </div>
        <div className="tdao-kpi tdao-kpi--trial">
          <span>Trial pipeline</span>
          <strong>{loading ? '…' : `${formatMoney(totals.trial, currency)}/mo`}</strong>
          <small>
            {`${counts.get('trial-unconfirmed') ?? 0} unconfirmed — at risk`}
          </small>
        </div>
        <div className="tdao-kpi tdao-kpi--extra">
          <span>One-time + metered</span>
          <strong>{loading ? '…' : formatMoney(totals.oneTime, currency)}</strong>
          <small>
            {`one-time total · ${totals.metered} metered rate${totals.metered === 1 ? '' : 's'} on top`}
          </small>
        </div>
      </div>
      {recurringTotal > 0 ? (
        <div
          className="tdao-share"
          role="img"
          aria-label={`${Math.round(billedShare)}% of recurring add-on value is billed, ${100 - Math.round(billedShare)}% is unconfirmed trial pipeline`}
        >
          <i className="is-billed" style={{ width: `${billedShare}%` }} />
          <i className="is-trial" style={{ width: `${100 - billedShare}%` }} />
        </div>
      ) : null}

      {/* Search / filter / grouping */}
      <div className="tdao-toolbar">
        <label className="tdao-search">
          <Search size={15} aria-hidden="true" />
          <input
            type="search"
            value={query}
            placeholder="Search add-ons…"
            aria-label="Search add-ons"
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <div className="tdao-chips" role="group" aria-label="Filter by status">
          <button
            type="button"
            className={filter === 'all' ? 'is-active' : ''}
            onClick={() => setFilter('all')}
          >
            All {enriched.length}
          </button>
          {GROUP_ORDER.filter((s) => (counts.get(s) ?? 0) > 0).map((status) => (
            <button
              key={status}
              type="button"
              className={filter === status ? 'is-active' : ''}
              onClick={() => setFilter(filter === status ? 'all' : status)}
            >
              {STATUS_META[status].label} {counts.get(status)}
            </button>
          ))}
        </div>
        <button
          type="button"
          className={`tdao-group-toggle${grouped ? ' is-active' : ''}`}
          aria-pressed={grouped}
          onClick={() => setGrouped((g) => !g)}
        >
          <Layers size={14} aria-hidden="true" /> Group by status
        </button>
      </div>

      {/* Bulk confirm bar */}
      {canWrite && confirmable.length > 0 ? (
        <div className="tdao-bulk">
          <label>
            <input
              type="checkbox"
              checked={
                confirmable.length > 0 &&
                confirmable.every((i) => selected.has(i.row.id))
              }
              onChange={(e) =>
                setSelected((prev) => {
                  const next = new Set(prev);
                  for (const item of confirmable) {
                    if (e.target.checked) next.add(item.row.id);
                    else next.delete(item.row.id);
                  }
                  return next;
                })
              }
            />
            {`Select all unconfirmed (${confirmable.length})`}
          </label>
          {selectedItems.length > 0 ? (
            <>
              <span>
                {`${selectedItems.length} selected ·`}{' '}
                <strong>{formatMoney(selectedMonthly, currency)}/month</strong>
              </span>
              <button
                type="button"
                className="button button--accent button--sm"
                disabled={!!busy}
                onClick={() => setBulkConfirmOpen(true)}
              >
                <CheckCheck size={14} aria-hidden="true" />
                {`Confirm ${selectedItems.length} add-on${selectedItems.length === 1 ? '' : 's'}`}
              </button>
            </>
          ) : null}
        </div>
      ) : null}

      {loading ? (
        <Skeleton />
      ) : enriched.length === 0 ? (
        <p className="muted-note">
          No add-ons attached. Attach one from the Pricing card.
        </p>
      ) : visible.length === 0 ? (
        <p className="muted-note">No add-ons match this search/filter.</p>
      ) : grouped ? (
        GROUP_ORDER.map((status) => {
          const group = visible.filter((i) => i.status === status);
          if (group.length === 0) return null;
          const groupMonthly = group.reduce(
            (sum, i) => sum + (monthlyEquivalent(i.effective) ?? 0),
            0,
          );
          return (
            <div key={status} className="tdao-group">
              <h3 className="tdao-group-head">
                <span className={`tdao-pill tdao-pill--${STATUS_META[status].tone}`}>
                  <i aria-hidden="true" />
                  {STATUS_META[status].group}
                </span>
                <span>
                  {`${group.length} · ${formatMoney(groupMonthly, currency)}/month`}
                </span>
              </h3>
              <ul className="tdao-list">{group.map(renderRow)}</ul>
            </div>
          );
        })
      ) : (
        <ul className="tdao-list">{visible.map(renderRow)}</ul>
      )}

      {confirming ? (
        (() => {
          const item = enriched.find((i) => i.row.id === confirming.id);
          if (!item) return null;
          const monthly = monthlyEquivalent(item.effective);
          const placeholder =
            !item.overridden &&
            item.row.addOn &&
            isPlaceholderPricedAddOn(item.row.addOn);
          return (
            <ConfirmDialog
              open
              title={`Confirm "${item.row.addOn?.name ?? 'add-on'}"?`}
              body={`${pricingSummary(item.effective, item.rowCurrency)}${monthly != null && item.effective.interval !== 'MONTHLY' ? ` (≈ ${formatMoney(monthly, item.rowCurrency)}/month)` : ''} joins the billed subtotal from the next renewal — not retroactively. Until then it stays free.`}
              dangerNote={
                placeholder
                  ? 'Placeholder price: this is the flat seed price, not yet approved. Confirming bills it as-is.'
                  : undefined
              }
              confirmLabel="Confirm add-on"
              busy={busy === `confirm:${item.row.addOnId}`}
              onConfirm={() => void confirmOne(item)}
              onClose={() => setConfirming(null)}
            />
          );
        })()
      ) : null}

      {pricingConfirm ? (
        (() => {
          const item = enriched.find((i) => i.row.id === pricingConfirm.id);
          const draft = item ? drafts[item.row.id] : undefined;
          if (!item || !draft) return null;
          const next = draft.override
            ? pricingSummary(draftPricing(draft), item.rowCurrency)
            : `${pricingSummary(item.fallback, item.rowCurrency)} (default)`;
          return (
            <ConfirmDialog
              open
              title={`Save pricing for "${item.row.addOn?.name ?? 'add-on'}"?`}
              body={`This tenant pays ${pricingSummary(item.effective, item.rowCurrency)} now. After saving: ${next}. The new price applies from the next invoice.`}
              confirmLabel="Save pricing"
              busy={busy === `pricing:${item.row.addOnId}`}
              onConfirm={() => {
                setPricingConfirm(null);
                void savePricing(item);
              }}
              onClose={() => setPricingConfirm(null)}
            />
          );
        })()
      ) : null}

      {bulkConfirmOpen ? (
        <ConfirmDialog
          open
          title={`Confirm ${selectedItems.length} trial add-on${selectedItems.length === 1 ? '' : 's'}?`}
          body={
            <>
              <span style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
                {selectedItems.map((i) => (
                  <span key={i.row.id} className="badge badge--neutral">
                    {i.row.addOn?.name ?? i.row.addOnId}
                  </span>
                ))}
              </span>
              {`Together ${formatMoney(selectedMonthly, currency)}/month. They bill from the next renewal, not retroactively.`}
            </>
          }
          confirmLabel={`Confirm ${selectedItems.length}`}
          busy={busy === 'confirm:bulk'}
          onConfirm={() => void confirmBulk()}
          onClose={() => setBulkConfirmOpen(false)}
        />
      ) : null}

      {detaching ? (
        <ConfirmDialog
          open
          title={
            rowStatus(detaching) === 'scheduled'
              ? `Cancel scheduled "${detaching.addOn?.name ?? 'add-on'}"?`
              : `Detach "${detaching.addOn?.name ?? 'add-on'}"?`
          }
                    body={(() => {
            const item = enriched.find((i) => i.row.id === detaching.id);
            const price = item
              ? ` (${pricingSummary(item.effective, item.rowCurrency)})`
              : '';
            return rowStatus(detaching) === 'scheduled'
              ? `It never takes effect and is never billed${price}.`
              : `The add-on${price} stops billing immediately and its features and limits leave the tenant at once.`;
          })()}
          confirmLabel={
            rowStatus(detaching) === 'scheduled' ? 'Cancel scheduled' : 'Detach add-on'
          }
          danger
          busy={busy === `detach:${detaching.addOnId}`}
          onConfirm={() => void detach()}
          onClose={() => setDetaching(null)}
        />
      ) : null}
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* Scoped styles — brand gradient tokens, 4px radius, compact density  */
/* ------------------------------------------------------------------ */

const TDAO_CSS = `
.tdao { --tdao-r: 4px; }
.tdao-kpis { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin: 12px 0 8px; }
.tdao-kpi { border-radius: var(--tdao-r); padding: 12px 14px; display: grid; gap: 2px;
  background: var(--em-stat-1-wash, linear-gradient(135deg, #e3ecff, #eef4ff)); }
.tdao-kpi--trial { background: var(--em-stat-2-wash, linear-gradient(135deg, #fff1d6, #fff8ea)); }
.tdao-kpi--extra { background: var(--em-stat-3-wash, linear-gradient(135deg, #e2f7ee, #f0fbf5)); }
.tdao-kpi span { font-size: 12px; font-weight: 600; letter-spacing: .02em; opacity: .75; }
.tdao-kpi strong { font-size: 20px; line-height: 1.15; }
.tdao-kpi small { font-size: 12px; opacity: .75; }
.tdao-share { display: flex; height: 8px; border-radius: 999px; overflow: hidden; margin: 4px 0 12px;
  background: var(--em-stat-2-wash, #ffe9bd); }
.tdao-share i { display: block; height: 100%; transition: width .3s ease; }
.tdao-share .is-billed { background: var(--em-accent, #2563eb); }
.tdao-share .is-trial { background: var(--em-warning, #f59e0b); }
.tdao-toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 10px; }
.tdao-search { display: flex; align-items: center; gap: 6px; flex: 1 1 180px; max-width: 280px;
  border: 1px solid var(--em-border, #d7dde8); border-radius: var(--tdao-r); padding: 0 8px; }
.tdao-search input { border: 0; outline: 0; background: transparent; padding: 7px 0; width: 100%; font: inherit; }
.tdao-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.tdao-chips button, .tdao-group-toggle { border: 1px solid var(--em-border, #d7dde8); background: transparent;
  border-radius: 999px; padding: 5px 10px; font: inherit; font-size: 12.5px; cursor: pointer;
  display: inline-flex; align-items: center; gap: 5px; }
.tdao-chips button.is-active, .tdao-group-toggle.is-active {
  background: var(--em-accent, #2563eb); border-color: var(--em-accent, #2563eb); color: #fff; }
.tdao-bulk { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; padding: 8px 10px;
  border: 1px dashed var(--em-warning, #f59e0b); border-radius: var(--tdao-r); margin-bottom: 10px; font-size: 13px; }
.tdao-bulk label { display: inline-flex; gap: 6px; align-items: center; cursor: pointer; }
.tdao-group { margin-bottom: 14px; }
.tdao-group-head { display: flex; justify-content: space-between; align-items: center;
  font-size: 13px; margin: 10px 0 6px; font-weight: 600; }
.tdao-group-head > span:last-child { opacity: .7; font-weight: 500; }
.tdao-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
.tdao-row { border: 1px solid var(--em-border, #d7dde8); border-radius: var(--tdao-r); }
.tdao-row.is-open { border-color: var(--em-accent, #2563eb);
  box-shadow: 0 0 0 1px var(--em-accent, #2563eb) inset; }
.tdao-row-main { display: grid; align-items: center; gap: 10px; padding: 9px 10px;
  grid-template-columns: 18px 26px minmax(140px, 1.4fr) minmax(150px, 1fr) auto auto; }
.tdao-check { width: 16px; height: 16px; accent-color: var(--em-accent, #2563eb); }
.tdao-expand { border: 0; background: transparent; cursor: pointer; padding: 4px;
  border-radius: var(--tdao-r); display: grid; place-items: center; }
.tdao-expand svg { transition: transform .2s ease; }
.tdao-row.is-open .tdao-expand svg { transform: rotate(180deg); }
.tdao-name { display: grid; gap: 1px; min-width: 0; }
.tdao-name strong { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tdao-since { font-size: 12px; opacity: .7; display: inline-flex; gap: 6px; align-items: center; }
.tdao-override-tag { font-style: normal; font-size: 11px; font-weight: 700; padding: 1px 6px;
  border-radius: 999px; background: var(--em-stat-1-wash, #e3ecff); color: var(--em-accent, #2563eb); }
.tdao-price { display: grid; gap: 1px; font-size: 13px; }
.tdao-price span { font-size: 12px; opacity: .7; }
.tdao-bar { height: 4px; border-radius: 999px; background: var(--em-border, #e5eaf2);
  overflow: hidden; margin-top: 3px; max-width: 160px; }
.tdao-bar i { display: block; height: 100%; border-radius: 999px;
  background: linear-gradient(90deg, var(--em-accent, #2563eb), #5b8cff); }
.tdao-pill { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 600;
  padding: 3px 9px; border-radius: 999px; white-space: nowrap; }
.tdao-pill i { width: 7px; height: 7px; border-radius: 999px; background: currentColor; }
.tdao-pill--success { background: #e2f7ee; color: #067647; }
.tdao-pill--warning { background: #fff1d6; color: #b54708; }
.tdao-pill--accent { background: var(--em-stat-1-wash, #e3ecff); color: var(--em-accent, #2563eb); }
.tdao-pill--info { background: #e0f2fe; color: #0369a1; }
.tdao-pill--neutral { background: #eef1f6; color: #5b6472; }
.tdao-actions { display: flex; gap: 6px; }
.tdao-detach { display: inline-flex; align-items: center; gap: 4px; }
.tdao-editor { border-top: 1px solid var(--em-border, #d7dde8); padding: 12px;
  background: var(--em-stat-1-wash, linear-gradient(180deg, #f4f8ff, transparent)); }
.tdao-editor-head { display: flex; justify-content: space-between; gap: 12px; align-items: center; }
.tdao-editor-head div { display: grid; gap: 1px; }
.tdao-editor-head span { font-size: 12.5px; opacity: .75; }
.tdao-switch { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 600; }
.tdao-switch button { width: 38px; height: 22px; border-radius: 999px; border: 0; cursor: pointer;
  background: #cbd5e1; padding: 3px; display: flex; justify-content: flex-start; transition: background .2s; }
.tdao-switch button i { width: 16px; height: 16px; border-radius: 999px; background: #fff; }
.tdao-switch button.is-on { background: var(--em-accent, #2563eb); justify-content: flex-end; }
.tdao-switch button:disabled { opacity: .45; cursor: not-allowed; }
.tdao-fields { border: 0; margin: 12px 0 0; padding: 0; display: grid; gap: 12px;
  grid-template-columns: 1.5fr 1fr; }
.tdao-fields:disabled { opacity: .55; }
.tdao-field { display: grid; gap: 6px; align-content: start; }
.tdao-field--metering { grid-column: 1 / -1; }
.tdao-label { font-size: 12px; font-weight: 600; opacity: .8; }
.tdao-segmented { display: flex; flex-wrap: wrap; border: 1px solid var(--em-border, #d7dde8);
  border-radius: var(--tdao-r); overflow: hidden; width: fit-content; }
.tdao-segmented button { border: 0; background: transparent; padding: 7px 11px; font: inherit;
  font-size: 13px; cursor: pointer; }
.tdao-segmented button + button { border-left: 1px solid var(--em-border, #d7dde8); }
.tdao-segmented button.is-active { background: var(--em-accent, #2563eb); color: #fff; font-weight: 600; }
.tdao-field input, .tdao-field select, .tdao-inline-input input {
  border: 1px solid var(--em-border, #d7dde8); border-radius: var(--tdao-r);
  padding: 7px 9px; font: inherit; background: var(--em-surface, #fff); max-width: 220px; }
.tdao-inline-input { display: inline-flex; gap: 6px; align-items: center; font-size: 13px; }
.tdao-inline-input input { width: 76px; }
.tdao-meter-grid { display: grid; grid-template-columns: repeat(3, minmax(140px, 220px)); gap: 10px; }
.tdao-meter-grid label { display: grid; gap: 6px; }
.tdao-hint { font-size: 12.5px; opacity: .7; margin: 0; }
.tdao-editor-foot { display: flex; flex-wrap: wrap; gap: 10px; align-items: center;
  justify-content: space-between; margin-top: 12px; }
.tdao-preview { margin: 0; font-size: 13px; }
.tdao-problem { margin: 0; font-size: 13px; color: #b42318; font-weight: 600; }
.tdao-editor-actions { display: flex; gap: 6px; }
.tdao-editor-actions .button { display: inline-flex; align-items: center; gap: 4px; }
@media (max-width: 760px) {
  .tdao-kpis { grid-template-columns: 1fr; }
  .tdao-row-main { grid-template-columns: 18px 26px 1fr auto; }
  .tdao-price { grid-column: 3; }
  .tdao-actions { grid-column: 3 / -1; }
  .tdao-fields, .tdao-meter-grid { grid-template-columns: 1fr; }
}
`;
