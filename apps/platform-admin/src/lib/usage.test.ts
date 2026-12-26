import { describe, expect, it } from 'vitest';
import {
  barWidth,
  formatLimit,
  formatUsagePercent,
  usageTone,
} from './usage';

describe('usage ui helpers', () => {
  it('formats limits and unlimited plans', () => {
    expect(formatLimit(250)).toBe('250');
    expect(formatLimit(0)).toBe('0');
    expect(formatLimit(null)).toBe('Unlimited');
  });

  it('formats a percent and clamps the bar width', () => {
    expect(formatUsagePercent(null)).toBe('—');
    expect(formatUsagePercent(42.6)).toBe('43%');
    expect(barWidth(null)).toBe(0);
    expect(barWidth(40)).toBe(40);
    expect(barWidth(133)).toBe(100);
  });

  it('maps metric state to a semantic tone', () => {
    expect(usageTone({ used: null, limit: 10, warning: false, over: false })).toBe(
      'muted',
    );
    expect(usageTone({ used: 2, limit: 10, warning: false, over: false })).toBe(
      'success',
    );
    expect(usageTone({ used: 8, limit: 10, warning: true, over: false })).toBe(
      'warning',
    );
    expect(usageTone({ used: 11, limit: 10, warning: true, over: true })).toBe(
      'danger',
    );
    expect(usageTone({ used: 2, limit: null, warning: false, over: false })).toBe(
      'success',
    );
  });
});

import {
  normalizeUsageOverview,
  usageMetricColumns,
  usageMetricForColumn,
} from './usage';

describe('usage column model (8 metrics under 4 headers)', () => {
  const metric = (key: string, label?: string) => ({
    key,
    label: label ?? '',
    planLimit: null,
    override: null,
    limit: 10,
    used: 1,
    percent: 10,
    warning: false,
    over: false,
    capturedAt: null,
  });

  it('derives one column per metric key, first-seen order, labelled', () => {
    const columns = usageMetricColumns([
      { metrics: [metric('products', 'Products'), metric('sms_credits')] },
      { metrics: [metric('products'), metric('storage_mb', 'Storage MB')] },
      { metrics: null },
      {},
    ]);
    expect(columns).toEqual([
      { key: 'products', label: 'Products' },
      { key: 'sms_credits', label: 'SMS Credits' },
      { key: 'storage_mb', label: 'Storage MB' },
    ]);
    expect(usageMetricForColumn({ metrics: [metric('products')] }, 'sms_credits')).toBeNull();
    expect(usageMetricColumns(null)).toEqual([]);
  });

  it('normalises a garbled overview', () => {
    const overview = normalizeUsageOverview({
      tenants: [{ id: 't1', metrics: [{ key: 'orders', used: '3' }, null, {}] }],
    });
    expect(overview.tenants[0].metrics).toHaveLength(1);
    expect(overview.tenants[0].metrics[0].used).toBe(3);
    expect(overview.totals.tenants).toBe(1);
    expect(normalizeUsageOverview(null).tenants).toEqual([]);
    expect(formatLimit(Number.NaN)).toBe('Unlimited');
  });
});
