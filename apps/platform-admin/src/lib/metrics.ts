import type { MarginDashboard, MetricsCurrencyRow, MetricsOverview } from '../types';
import {
  asArray,
  asNullableNumber,
  asNumber,
  asRecord,
  asString,
  humanizeKey,
  listFrom,
  pick,
} from './lane-a-guards';

export const WINDOW_PRESETS = [
  { days: 7, label: '7d' },
  { days: 30, label: '30d' },
  { days: 90, label: '90d' },
  { days: 365, label: '1y' },
] as const;

export function rangeLabel(days: number): string {
  return `Last ${days} ${days === 1 ? 'day' : 'days'}`;
}

/**
 * The headline revenue row: the currency with the highest MRR. Currencies are
 * never added together, so the dashboard always names the one it shows.
 */
export function primaryRevenueRow(
  rows: MetricsCurrencyRow[],
): MetricsCurrencyRow | null {
  const safe = asArray(rows).filter(
    (row): row is MetricsCurrencyRow =>
      Boolean(row) && typeof row === 'object',
  );
  if (safe.length === 0) return null;
  return safe.reduce((best, row) =>
    asNumber(row.mrr) > asNumber(best.mrr) ? row : best,
  );
}

/** Churn is shown as a dash when there was no base to measure against. */
export function churnRateLabel(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return '—';
  return `${rate}%`;
}

export function sharePercent(
  part: number,
  total: number,
): number | null {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0) {
    return null;
  }
  return Math.round((part / total) * 100);
}

export function maxOf(values: number[]): number {
  return asArray(values).reduce<number>(
    (max, value) => (asNumber(value) > max ? asNumber(value) : max),
    0,
  );
}

export function seriesBarWidth(value: number, max: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(max) || max <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((value / max) * 100)));
}

/** Short currency label for chart axes, e.g. 12500 -> "12.5k". */
export function compactAmount(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const absolute = Math.abs(value);
  if (absolute >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (absolute >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

/* ------------------------------------------------------------------ */
/* Data-boundary normalisation (Lane A P0, 2026-12-26).                */
/* Metrics + Margin black-screened on unchecked nested dereferences   */
/* (overview.revenue.byCurrency.length, dashboard.alerts.length,      */
/* row.plan.toLowerCase(), value.toFixed on a string/null). Both      */
/* payloads are rebuilt field-by-field here; anything missing         */
/* degrades to 0 / [] / null instead of throwing in render.           */
/* ------------------------------------------------------------------ */

function currencyRows(value: unknown): MetricsCurrencyRow[] {
  return listFrom(value).map((row) => ({
    currency: asString(row.currency, 'BDT') || 'BDT',
    mrr: asNumber(row.mrr),
    arr: asNumber(row.arr),
    subscriptions: asNumber(row.subscriptions),
    atRiskMrr: asNumber(pick(row, ['atRiskMrr', 'atRisk'])),
  }));
}

export function normalizeMetricsOverview(payload: unknown): MetricsOverview {
  const raw = asRecord(asRecord(payload).data ?? payload);
  const revenue = asRecord(raw.revenue);
  const basis = asRecord(revenue.basis);
  const subscriptions = asRecord(raw.subscriptions);
  const counts = asRecord(subscriptions.counts);
  const tenants = asRecord(raw.tenants);
  const trials = asRecord(raw.trials);
  const churn = asRecord(raw.churn);
  const conversion = asRecord(raw.conversion);
  const collections = asRecord(raw.collections);
  const outstanding = asRecord(collections.outstanding);
  const open = asRecord(outstanding.open);
  const overdue = asRecord(outstanding.overdue);
  const series = asRecord(raw.series);
  const count = (key: string) => asNumber(counts[key]);
  return {
    generatedAt: asString(raw.generatedAt, ''),
    windowDays: asNumber(raw.windowDays, 30),
    revenue: {
      byCurrency: currencyRows(revenue.byCurrency),
      paying: asNumber(revenue.paying),
      atRisk: asNumber(revenue.atRisk),
      primaryCurrency: asString(revenue.primaryCurrency, 'BDT') || 'BDT',
      basis: {
        payingFromSubscription: asNumber(basis.payingFromSubscription),
        payingFromTenant: asNumber(basis.payingFromTenant),
        atRiskFromSubscription: asNumber(basis.atRiskFromSubscription),
        atRiskFromTenant: asNumber(basis.atRiskFromTenant),
      },
    },
    subscriptions: {
      total: asNumber(subscriptions.total),
      counts: {
        ACTIVE: count('ACTIVE'),
        TRIAL: count('TRIAL'),
        PAST_DUE: count('PAST_DUE'),
        SUSPENDED: count('SUSPENDED'),
        CANCELLED: count('CANCELLED'),
        EXPIRED: count('EXPIRED'),
      },
    },
    tenants: {
      total: asNumber(tenants.total),
      active: asNumber(tenants.active),
      trial: asNumber(tenants.trial),
      pastDue: asNumber(pick(tenants, ['pastDue', 'past_due'])),
      suspended: asNumber(tenants.suspended),
      pending: asNumber(tenants.pending),
      cancelled: asNumber(tenants.cancelled),
      deleted: asNumber(tenants.deleted),
    },
    trials: {
      active: asNumber(trials.active),
      endingSoon: asNumber(trials.endingSoon),
      expired: asNumber(trials.expired),
    },
    churn: {
      churned: asNumber(churn.churned),
      base: asNumber(churn.base),
      rate: asNullableNumber(churn.rate),
      tenants: listFrom(churn.tenants).map((row) => ({
        tenantId: asString(row.tenantId, ''),
        tenantSlug: asString(row.tenantSlug, ''),
      tenantName: asString(row.tenantName, '').trim() || 'Unnamed tenant',
      tenantStatus: asString(row.tenantStatus, ''),
      planVersionId:
        typeof row.planVersionId === 'string' ? row.planVersionId : null,
        planName:
          typeof row.planName === 'string' && row.planName ? row.planName : null,
        endedAt: asString(row.endedAt, ''),
        cause: row.cause === 'canceled' ? ('canceled' as const) : ('ended' as const),
      })),
    },
    conversion: {
      paying: asNumber(conversion.paying),
      total: asNumber(conversion.total),
      rate: asNullableNumber(conversion.rate),
    },
    collections: {
      windowDays: asNumber(collections.windowDays, asNumber(raw.windowDays, 30)),
      payments: asNumber(collections.payments),
      byCurrency: listFrom(collections.byCurrency).map((row) => ({
        currency: asString(row.currency, 'BDT') || 'BDT',
        amount: asNumber(row.amount),
        payments: asNumber(row.payments),
      })),
      outstanding: {
        open: {
          count: asNumber(open.count),
          amount: asNumber(open.amount),
          currency: asString(open.currency, 'BDT') || 'BDT',
        },
        overdue: {
          count: asNumber(overdue.count),
          amount: asNumber(overdue.amount),
          currency: asString(overdue.currency, 'BDT') || 'BDT',
        },
        byCurrency: listFrom(outstanding.byCurrency).map((row) => ({
          currency: asString(row.currency, 'BDT') || 'BDT',
          openCount: asNumber(row.openCount),
          openAmount: asNumber(row.openAmount),
          overdueCount: asNumber(row.overdueCount),
          overdueAmount: asNumber(row.overdueAmount),
        })),
      },
    },
    series: {
      primaryCurrency: asString(series.primaryCurrency, 'BDT') || 'BDT',
      months: listFrom(series.months).map((row) => ({
        month: asString(row.month, ''),
        collected: asNumber(row.collected),
        newTenants: asNumber(row.newTenants),
        newSubscriptions: asNumber(row.newSubscriptions),
        churned: asNumber(row.churned),
      })),
    },
    topPlans: listFrom(raw.topPlans).map((row) => ({
      plan: asString(pick(row, ['plan', 'planName', 'name']), '').trim() || 'Unnamed plan',
      version: asNumber(row.version),
      currency: asString(row.currency, 'BDT') || 'BDT',
      tenants: asNumber(row.tenants),
      mrr: asNumber(row.mrr),
    })),
  } as MetricsOverview;
}

export function normalizeMarginDashboard(payload: unknown): MarginDashboard {
  const raw = asRecord(asRecord(payload).data ?? payload);
  const summary = asRecord(raw.summary);
  const alerts = (value: unknown) =>
    listFrom(value).map((row) => ({
      severity: asString(row.severity, 'WARNING').toUpperCase(),
      kind: humanizeKey(asString(row.kind, ''), 'Alert'),
      message: asString(row.message, ''),
      tenantId:
        typeof row.tenantId === 'string' ? row.tenantId : null,
    }));
  return {
    generatedAt: asString(raw.generatedAt, ''),
    summary: {
      tenantCount: asNumber(summary.tenantCount),
      tenantsWithData: asNumber(summary.tenantsWithData),
      lossMakingCount: asNumber(summary.lossMakingCount),
      marginBreachCount: asNumber(summary.marginBreachCount),
      totalRevenueBdt: asNumber(summary.totalRevenueBdt),
      totalCostBdt: asNumber(summary.totalCostBdt),
      fleetMarginPct: asNullableNumber(summary.fleetMarginPct),
      minimumMarginPct: asNullableNumber(summary.minimumMarginPct),
      rateCardVersion: asNullableNumber(summary.rateCardVersion),
      commercialConfigVersion: asNullableNumber(summary.commercialConfigVersion),
      windowDays: asNumber(summary.windowDays, 30),
    },
    alerts: alerts(raw.alerts),
    tenants: listFrom(raw.tenants).map((row, index) => ({
      tenantId: asString(row.tenantId, `tenant-${index}`),
      tenantSlug: asString(row.tenantSlug, ''),
      tenantName: asString(row.tenantName, '').trim() || 'Unnamed tenant',
      tenantStatus: asString(row.tenantStatus, ''),
      planVersionId:
        typeof row.planVersionId === 'string' ? row.planVersionId : null,
      planName:
        typeof row.planName === 'string' && row.planName ? row.planName : null,
      revenueBdt: asNullableNumber(row.revenueBdt),
      costBdt: asNullableNumber(row.costBdt),
      marginPct: asNullableNumber(row.marginPct),
      lossMaking: row.lossMaking === true,
      alerts: alerts(row.alerts),
      meters: listFrom(row.meters).map((meter) => ({
        meterKey: asString(meter.meterKey, ''),
        used: asNullableNumber(meter.used),
        unitCostBdt: asNullableNumber(meter.unitCostBdt),
        costBdt: asNullableNumber(meter.costBdt),
        priced: meter.priced === true,
      })),
    })),
    notes: asArray(raw.notes)
      .map((note) => asString(note, ''))
      .filter(Boolean),
  } as MarginDashboard;
}
