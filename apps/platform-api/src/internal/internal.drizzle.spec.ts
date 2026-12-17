import type { PlatformTx } from '../database';
import {
  domainByHostForResolve,
  inboxBindingForResolve,
  invoiceOwner,
  listPublicPaymentMethods,
  listRegistryTenants,
  listTenantInvoices,
  platformSettingValue,
  tenantBySlugForResolve,
  tenantEntitlements,
} from './internal.drizzle';

/** Fake-tx spec for internal.reads (P3-D). Real-DB proof: golden. */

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

const NOW = new Date('2026-12-17T12:00:00.000Z');

describe('internal.drizzle registry', () => {
  it('maps nested shapes, Decimal price, active-addon cutoff wall-time', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          id: 't1',
          slug: 'acme',
          isSystem: false,
          name: 'Acme',
          status: 'ACTIVE',
          trialEndsAt: '2026-12-01 00:00:00.000',
          graceEndsAt: null,
          sub_id: 's1',
          sub_status: 'ACTIVE',
          sub_trialEndsAt: null,
          sub_currentPeriodStart: '2026-12-01 00:00:00.000',
          sub_currentPeriodEnd: '2027-01-01 00:00:00.000',
          pv_id: 'pv1',
          pv_price: '2499.00',
          pv_currency: 'BDT',
          pv_features: ['storefront'],
          pv_limits: { orders: 1000 },
          pv_pricing: '{"baseFee":{"amount":2499}}',
          pv_planName: 'Growth',
          bo_mode: 'STRICT',
          bo_blockedAreas: ['checkout'],
        },
        {
          id: 't2',
          slug: 'ecomate-support',
          isSystem: true,
          name: 'EcoMate Support',
          status: 'ACTIVE',
          trialEndsAt: null,
          graceEndsAt: null,
          sub_id: null,
          pv_id: null,
          bo_mode: null,
        },
      ],
      [
        {
          tenantId: 't1',
          host: 'acme.example.com',
          type: 'SUBDOMAIN',
          status: 'ACTIVE',
          isPrimary: true,
          role: 'STANDARD',
        },
      ],
      [
        {
          tenantId: 't1',
          quantity: 2,
          addOnSlug: 'inbox',
          addOnFeatures: ['admin_unified_inbox'],
          addOnLimits: {},
        },
      ],
      [{ tenantId: 't1', key: 'orders_per_month', value: 5000 }],
      [{ tenantId: 't1', key: 'per_order_rate', value: '2.5000' }],
      [
        {
          tenantId: 't1',
          type: 'FEATURE_UNLOCK',
          feeKey: 'pos',
          effect: { features: ['pos'] },
        },
      ],
    ]);
    const tenants = await listRegistryTenants(tx, NOW);
    expect(tenants).toHaveLength(2);
    expect(tenants[0].planVersion?.price.toString()).toBe('2499');
    expect(JSON.stringify(tenants[0].planVersion?.price)).toBe('"2499"');
    expect(tenants[0].pricingOverrides[0].value.toString()).toBe('2.5');
    expect(tenants[0].trialEndsAt?.toISOString()).toBe(
      '2026-12-01T00:00:00.000Z',
    );
    expect(tenants[0].subscription?.addOns[0].quantity).toBe(2);
    expect(tenants[0].blockingOverride?.blockedAreas).toEqual(['checkout']);
    expect(tenants[1].subscription).toBeNull();
    expect(tenants[1].planVersion).toBeNull();
    expect(tenants[1].domains).toEqual([]);
    // verificationToken never selected anywhere in the closure.
    for (const call of calls) {
      expect(call.text).not.toContain('verificationToken');
    }
    // Active-addon cutoff binds wall-time text, no Z.
    expect(calls[2].params).toContain('2026-12-17T12:00:00.000');
    expect(calls[0].text).toContain("t.status <> 'DELETED'");
  });

  it('empty registry runs no nested queries', async () => {
    const { tx, calls } = fakeTx([[]]);
    await expect(listRegistryTenants(tx, NOW)).resolves.toEqual([]);
    expect(calls).toHaveLength(1);
  });
});

describe('internal.drizzle resolve/setting/binding/payment-methods', () => {
  it('resolve-host shapes and nulls', async () => {
    const a = fakeTx([[{ id: 't1', slug: 'acme', status: 'SUSPENDED' }]]);
    await expect(tenantBySlugForResolve(a.tx, 'acme')).resolves.toEqual({
      id: 't1',
      slug: 'acme',
      status: 'SUSPENDED',
    });
    const b = fakeTx([[]]);
    await expect(domainByHostForResolve(b.tx, 'x.com')).resolves.toBeNull();
    expect(b.calls[0].text).not.toContain('verificationToken');
    const c = fakeTx([
      [
        {
          type: 'CUSTOM',
          status: 'VERIFIED',
          tenantId: 't1',
          tenantSlug: 'acme',
          tenantStatus: 'ACTIVE',
        },
      ],
    ]);
    await expect(domainByHostForResolve(c.tx, 'shop.com')).resolves.toEqual({
      type: 'CUSTOM',
      status: 'VERIFIED',
      tenant: { id: 't1', slug: 'acme', status: 'ACTIVE' },
    });
  });

  it('setting value, binding, payment methods exact select', async () => {
    const a = fakeTx([[{ value: { limit: 9 } }]]);
    await expect(platformSettingValue(a.tx, 'organization_limit')).resolves.toEqual(
      { limit: 9 },
    );
    const b = fakeTx([[]]);
    await expect(platformSettingValue(b.tx, 'organization_limit')).resolves.toBeNull();

    const c = fakeTx([
      [{ tenantId: 't1', connectionId: 'c1', status: 'ACTIVE' }],
    ]);
    await expect(
      inboxBindingForResolve(c.tx, 'facebook', 'page-1'),
    ).resolves.toEqual({ tenantId: 't1', connectionId: 'c1', status: 'ACTIVE' });
    expect(c.calls[0].params).toEqual(['facebook', 'page-1']);

    const d = fakeTx([
      [
        {
          id: 'pm1',
          type: 'BKASH',
          name: 'bKash',
          accountNumber: '01xxx',
          accountName: 'Acme',
          instructions: null,
          qrMediaUrl: null,
          sortOrder: 1,
        },
      ],
    ]);
    const methods = await listPublicPaymentMethods(d.tx);
    expect(methods[0].accountNumber).toBe('01xxx');
    expect(d.calls[0].text).toContain('"isActive" = true');
    expect(d.calls[0].text).toContain("visibility = 'PUBLIC'");
  });
});

describe('internal.drizzle invoices/entitlements', () => {
  it('missing tenant -> null, no invoice query', async () => {
    const { tx, calls } = fakeTx([[]]);
    await expect(listTenantInvoices(tx, 't-missing')).resolves.toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('invoice Decimals exact, nested amounts, proof order pinned', async () => {
    const { tx, calls } = fakeTx([
      [{ id: 't1' }],
      [
        {
          id: 'inv1',
          tenantId: 't1',
          subscriptionId: null,
          number: 'INV-1',
          status: 'OPEN',
          subtotal: '1000.10',
          discount: '0.00',
          tax: '0.00',
          total: '1000.10',
          currency: 'BDT',
          dueAt: '2026-12-20 00:00:00.000',
          paidAt: null,
          periodStart: null,
          periodEnd: null,
          notes: null,
          kind: 'MANUAL',
          metadata: {},
          createdAt: '2026-12-17 10:00:00.000',
          updatedAt: '2026-12-17 10:00:00.000',
        },
      ],
      [
        {
          id: 'line1',
          invoiceId: 'inv1',
          description: 'Plan',
          quantity: 1,
          unitPrice: '1000.10',
          amount: '1000.10',
        },
      ],
      [{ invoiceId: 'inv1', amount: '400.05' }],
      [{ invoiceId: 'inv1', amount: '100.00' }],
      [
        {
          id: 'proof1',
          invoiceId: 'inv1',
          status: 'PENDING',
          amount: '400.05',
          transactionId: 'TXN1',
          createdAt: '2026-12-17 11:00:00.000',
          rejectionReason: null,
        },
      ],
    ]);
    const invoices = await listTenantInvoices(tx, 't1');
    expect(invoices?.[0].total.toString()).toBe('1000.1');
    expect(invoices?.[0].lines[0].unitPrice.toString()).toBe('1000.1');
    expect(invoices?.[0].payments[0].amount.toString()).toBe('400.05');
    expect(invoices?.[0].creditNotes[0].amount.toString()).toBe('100');
    expect(invoices?.[0].proofs[0].transactionId).toBe('TXN1');
    expect(calls[5].text).toContain('ORDER BY "createdAt" DESC, id DESC');
    // Credit notes join on appliedInvoiceId, not a phantom invoiceId.
    expect(calls[4].text).toContain('"appliedInvoiceId"');
  });

  it('invoice owner + entitlements consumed-fields only', async () => {
    const a = fakeTx([[{ id: 'inv1', tenantId: 't1' }]]);
    await expect(invoiceOwner(a.tx, 'inv1')).resolves.toEqual({
      id: 'inv1',
      tenantId: 't1',
    });
    const b = fakeTx([
      [
        {
          id: 't1',
          slug: 'acme',
          status: 'ACTIVE',
          trialEndsAt: null,
          graceEndsAt: null,
          sub_id: 's1',
          sub_status: 'TRIAL',
          sub_trialEndsAt: '2026-12-31 00:00:00.000',
          sub_currentPeriodStart: '2026-12-01 00:00:00.000',
          sub_currentPeriodEnd: '2027-01-01 00:00:00.000',
          spv_id: 'pv1',
          spv_version: 3,
          spv_features: ['storefront'],
          spv_limits: { orders: 10 },
          spv_trialDays: 14,
          spv_graceDays: 7,
          spv_planName: 'Growth',
          pv_id: null,
        },
      ],
      [{ key: 'orders', value: 99, note: null }],
    ]);
    const ent = await tenantEntitlements(b.tx, 't1');
    expect(ent?.subscription?.planVersion.plan.name).toBe('Growth');
    expect(ent?.planVersion).toBeNull();
    expect(ent?.limitOverrides).toEqual([
      { key: 'orders', value: 99, note: null },
    ]);
    // No unused sensitive columns on the SQL path.
    expect(b.calls[0].text).not.toContain('ownerEmail');
    expect(b.calls[0].text).not.toContain('entitlementsSnapshot');
    const c = fakeTx([[]]);
    await expect(tenantEntitlements(c.tx, 'nope')).resolves.toBeNull();
  });
});
