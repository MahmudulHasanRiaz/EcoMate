import type { UsageMetricRow, UsageOverview, UsageOverviewTenant } from '../types';
import {
  asBoolean,
  asNullableNumber,
  asNullableString,
  asNumber,
  asRecord,
  asString,
  humanizeKey,
  listFrom,
} from './lane-a-guards';

export function formatLimit(value?: number | null): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return 'Unlimited';
  }
  return value.toLocaleString('en-BD');
}

export function formatUsagePercent(value?: number | null): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return '—';
  }
  return `${Math.round(value)}%`;
}

export function barWidth(percent?: number | null): number {
  if (percent === null || percent === undefined || !Number.isFinite(percent)) {
    return 0;
  }
  return Math.min(100, Math.max(0, percent));
}

export function usageTone(metric: {
  used: number | null;
  limit: number | null;
  warning: boolean;
  over: boolean;
}): 'muted' | 'success' | 'warning' | 'danger' {
  if (metric.over) return 'danger';
  if (metric.used === null) return 'muted';
  if (metric.warning) return 'warning';
  return 'success';
}

/* ------------------------------------------------------------------ */
/* Column model + normalisation (Lane A item 4, 2026-12-26).          */
/* The table hardcoded 4 metric headers (Products/Staff/Orders/       */
/* Storage) but rendered every metric the API returned (8) as cells,  */
/* so values sat under the wrong headers. Columns are now derived     */
/* from the metric config itself: the union of metric keys across     */
/* tenants, first-seen order, labelled from the metric's own label.   */
/* ------------------------------------------------------------------ */

export interface UsageMetricColumn {
  key: string;
  label: string;
}

export function usageMetricColumns(
  tenants: Array<{ metrics?: UsageMetricRow[] | null }> | null | undefined,
): UsageMetricColumn[] {
  const seen = new Map<string, string>();
  for (const tenant of tenants ?? []) {
    for (const metric of tenant?.metrics ?? []) {
      if (!metric || typeof metric.key !== 'string' || !metric.key) continue;
      if (!seen.has(metric.key)) {
        seen.set(
          metric.key,
          typeof metric.label === 'string' && metric.label.trim()
            ? metric.label.trim()
            : humanizeKey(metric.key, metric.key),
        );
      }
    }
  }
  return [...seen.entries()].map(([key, label]) => ({ key, label }));
}

/** The metric for a column key, or null when this tenant lacks it. */
export function usageMetricForColumn(
  tenant: { metrics?: UsageMetricRow[] | null },
  key: string,
): UsageMetricRow | null {
  return (tenant?.metrics ?? []).find((metric) => metric?.key === key) ?? null;
}

function normalizeUsageMetric(rowInput: unknown): UsageMetricRow {
  const row = asRecord(rowInput);
  const key = asString(row.key, '');
  return {
    key,
    label: asString(row.label, '').trim() || humanizeKey(key, key),
    planLimit: asNullableNumber(row.planLimit),
    override: asNullableNumber(row.override),
    limit: asNullableNumber(row.limit),
    used: asNullableNumber(row.used),
    percent: asNullableNumber(row.percent),
    warning: asBoolean(row.warning),
    over: asBoolean(row.over),
    capturedAt: asNullableString(row.capturedAt),
  };
}

export function normalizeUsageOverview(payload: unknown): UsageOverview {
  const raw = asRecord(asRecord(payload).data ?? payload);
  const totals = asRecord(raw.totals);
  const tenants: UsageOverviewTenant[] = listFrom(raw.tenants).map((row) => ({
    id: asString(row.id, ''),
    slug: asString(row.slug, ''),
    name: asString(row.name, '').trim() || 'Unnamed tenant',
    status: (asString(row.status, 'ACTIVE') || 'ACTIVE') as UsageOverviewTenant['status'],
    planName:
      typeof row.planName === 'string' && row.planName ? row.planName : null,
    metrics: listFrom(row.metrics)
      .map(normalizeUsageMetric)
      .filter((metric) => metric.key.length > 0),
    overrides: listFrom(row.overrides).map((override) => ({
      key: asString(override.key, ''),
      value: asNumber(override.value),
      note: asNullableString(override.note),
      updatedAt: asString(override.updatedAt, ''),
    })),
    over: asBoolean(row.over),
    warning: asBoolean(row.warning),
    maxPercent: asNumber(row.maxPercent),
    lastCollectedAt: asNullableString(row.lastCollectedAt),
  }));
  return {
    generatedAt: asString(raw.generatedAt, ''),
    windowDays: asNumber(raw.windowDays, 30),
    totals: {
      tenants: asNumber(totals.tenants, tenants.length),
      tracked: asNumber(totals.tracked),
      missing: asNumber(totals.missing),
      overLimitMetrics: asNumber(totals.overLimitMetrics),
      warningMetrics: asNumber(totals.warningMetrics),
    },
    tenants,
  };
}
