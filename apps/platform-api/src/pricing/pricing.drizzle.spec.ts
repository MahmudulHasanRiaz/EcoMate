import type { PlatformTx } from '../database';
import {
  blockingTenant,
  overridesTenant,
  previewPlanVersion,
  subscriptionIdForTenant,
  tenantExists,
  tenantPricingOverrides,
  tenantPurchases,
} from './pricing.drizzle';

/** Fake-tx spec for pricing console reads (pricing.reads). */

interface CapturedCall {
  text: string;
  params: unknown[];
}

function fakeTx(responses: Array<Array<Record<string, unknown>>>) {
  const calls: CapturedCall[] = [];
  const queue = [...responses];
  const tx = {
    query: async (text: string, params: readonly unknown[] = []) => {
      calls.push({ text, params: [...params] });
      return queue.shift() ?? [];
    },
  };
  return { tx: tx as unknown as PlatformTx, calls };
}

describe('pricing drizzle reads', () => {
  it('previewPlanVersion maps version + plan, Decimal price', async () => {
    const { tx } = fakeTx([
      [
        {
          id: 'v1',
          planId: 'p1',
          version: 2,
          price: '999.00',
          currency: 'BDT',
          interval: 'MONTHLY',
          intervalDays: null,
          trialDays: 14,
          features: ['orders'],
          limits: {},
          pricing: { baseFee: { amount: 999 } },
          graceDays: 7,
          effectiveFrom: '2026-12-01 00:00:00.000',
          archivedAt: null,
          isDefault: true,
          createdAt: '2026-12-01 00:00:00.000',
          updatedAt: '2026-12-01 00:00:00.000',
          plan_id: 'p1',
          plan_name: 'Starter',
        },
      ],
      [],
    ]);
    const row = await previewPlanVersion(tx, 'v1');
    expect(row?.plan).toEqual({ id: 'p1', name: 'Starter' });
    expect(row?.price.toString()).toBe('999');
    await expect(previewPlanVersion(tx, 'nope')).resolves.toBeNull();
  });

  it('overridesTenant: subscription null vs present', async () => {
    const { tx } = fakeTx([
      [{ id: 't1', planVersion_id: null, planVersion_pricing: null }],
      [{ id: 't1', planVersion_id: 'v1', planVersion_pricing: { a: 1 } }],
      [],
    ]);
    await expect(overridesTenant(tx, 't1')).resolves.toEqual({
      id: 't1',
      subscription: null,
    });
    await expect(overridesTenant(tx, 't1')).resolves.toEqual({
      id: 't1',
      subscription: { planVersion: { id: 'v1', pricing: { a: 1 } } },
    });
    await expect(overridesTenant(tx, 'nope')).resolves.toBeNull();
  });

  it('tenantPricingOverrides Decimal value + dates', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          id: 'o1',
          tenantId: 't1',
          key: 'per_order_rate',
          value: '2.5000',
          note: null,
          createdBy: 'u1',
          updatedBy: null,
          createdAt: '2026-12-01 00:00:00.000',
          updatedAt: '2026-12-02 00:00:00.000',
        },
      ],
    ]);
    const rows = await tenantPricingOverrides(tx, 't1');
    expect(calls[0].text).toContain('ORDER BY key ASC');
    expect(rows[0].value.toString()).toBe('2.5');
    expect(rows[0].updatedAt.toISOString()).toBe('2026-12-02T00:00:00.000Z');
  });

  it('blockingTenant: override + subscription null shapes', async () => {
    const { tx } = fakeTx([
      [
        {
          id: 't1',
          status: 'ACTIVE',
          graceEndsAt: null,
          blocking_tenantId: null,
          blocking_mode: null,
          blocking_blockedAreas: null,
          blocking_note: null,
          blocking_createdBy: null,
          blocking_updatedBy: null,
          blocking_createdAt: null,
          blocking_updatedAt: null,
          subscription_status: null,
          planVersion_pricing: null,
        },
      ],
    ]);
    const row = await blockingTenant(tx, 't1');
    expect(row?.blockingOverride).toBeNull();
    expect(row?.subscription).toBeNull();
    expect(row?.graceEndsAt).toBeNull();
  });

  it('tenantPurchases: status bind, invoice Decimal, null invoice', async () => {
    const base = {
      id: 'pur1',
      tenantId: 't1',
      subscriptionId: 's1',
      type: 'SETUP_FEE',
      feeKey: 'setup',
      label: 'Setup',
      amount: '5000.00',
      currency: 'BDT',
      effect: {},
      status: 'APPLIED',
      invoiceId: 'inv1',
      createdBy: 'u1',
      appliedAt: '2026-12-02 00:00:00.000',
      createdAt: '2026-12-01 00:00:00.000',
      updatedAt: '2026-12-02 00:00:00.000',
      invoice_id: 'inv1',
      invoice_number: 'INV-1',
      invoice_status: 'PAID',
      invoice_total: '5000.00',
      invoice_currency: 'BDT',
    };
    const { tx, calls } = fakeTx([[base], [{ ...base, invoice_id: null }]]);
    const rows = await tenantPurchases(tx, 't1', 'APPLIED');
    expect(calls[0].params).toEqual(['t1', 'APPLIED']);
    expect(calls[0].text).toContain('::"PurchaseStatus"');
    expect(rows[0].amount.toString()).toBe('5000');
    expect(rows[0].invoice?.total.toString()).toBe('5000');
    const rows2 = await tenantPurchases(tx, 't1');
    expect(calls[1].params).toEqual(['t1']);
    expect(rows2[0].invoice).toBeNull();
  });

  it('existence helpers', async () => {
    const { tx } = fakeTx([[{ id: 't1' }], []]);
    await expect(tenantExists(tx, 't1')).resolves.toEqual({ id: 't1' });
    await expect(subscriptionIdForTenant(tx, 't1')).resolves.toBeNull();
  });
});
