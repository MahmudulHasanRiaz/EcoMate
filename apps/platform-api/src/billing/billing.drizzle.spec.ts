import type { PlatformTx } from '../database';
import { Prisma } from '../generated/prisma/client';
import {
  billingReadsEnabled,
  billingSummary,
  couponValidationRows,
  getQuote,
  hasActivePostpaidGrant,
  invoiceBalanceRows,
  invoiceDetail,
  listCoupons,
  listCreditNotes,
  listDepositsForConsole,
  listDepositsForTenant,
  listInvoices,
  listOffers,
  listPaymentMethods,
  listPayments,
  listPostpaidGrants,
  listProofQueue,
  listQuotesForConsole,
  listQuotesForTenant,
  listRefundsForConsole,
  listRefundsForTenant,
  listSubscriptions,
  proofDetail,
  trustedStatusRows,
} from './billing.drizzle';

/**
 * Fake-tx spec for the billing.reads closure: captures SQL + params
 * and pins exact Prisma shape (scalar key order, relations last),
 * Decimal exact-string handling (::text -> Prisma.Decimal, JSON
 * identical to Prisma), enum casts, ILIKE escaping, pagination,
 * _count subqueries and the no-secret-columns guarantee. Real-DB
 * shape proof is the golden harness's job, not this.
 */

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

const NOW = '2026-12-17 10:30:00.000'; // naive UTC text

const RAW_PROOF: Record<string, unknown> = {
  id: 'proof-1', invoiceId: 'inv-1', tenantId: 'tenant-1',
  methodId: 'method-1', amount: '123.40', transactionId: 'TXN1',
  senderNumber: '01', screenshotUrl: null, note: null, status: 'PENDING',
  reviewedBy: null, reviewedAt: null, rejectionReason: null,
  createdAt: NOW, updatedAt: NOW,
  tenant_id: 'tenant-1', tenant_name: 'ZAMMAM', tenant_slug: 'zammam',
  invoice_id: 'inv-1', invoice_number: 'INV-2612-0001',
  invoice_status: 'OPEN', invoice_kind: 'MANUAL', invoice_total: '999.90',
  invoice_currency: 'BDT',
  method_id: 'method-1', method_type: 'BKASH', method_name: 'bKash',
};

const RAW_INVOICE: Record<string, unknown> = {
  id: 'inv-1', tenantId: 'tenant-1', subscriptionId: null,
  number: 'INV-2612-0001', status: 'OPEN', subtotal: '1000.00',
  discount: '0.10', tax: '0.00', total: '999.90', currency: 'BDT',
  dueAt: NOW, paidAt: null, periodStart: null, periodEnd: null,
  notes: null, kind: 'MANUAL', metadata: { trace: true },
  createdAt: NOW, updatedAt: NOW,
  tenant_id: 'tenant-1', tenant_name: 'ZAMMAM', tenant_slug: 'zammam',
  tenant_ownerEmail: 'owner@example.com',
  _count_lines: '2', _count_proofs: '1',
};

const RAW_METHOD: Record<string, unknown> = {
  id: 'method-1', type: 'BKASH', name: 'bKash', accountName: null,
  accountNumber: '01', instructions: null, qrMediaUrl: null,
  isActive: true, visibility: 'PUBLIC', sortOrder: 0,
  createdAt: NOW, updatedAt: NOW,
};

const RAW_PAYMENT: Record<string, unknown> = {
  id: 'pay-1', invoiceId: 'inv-1', tenantId: 'tenant-1',
  methodId: 'method-1', proofId: 'proof-1', amount: '123.40',
  currency: 'BDT', reference: 'TXN1', receivedAt: NOW,
  recordedBy: null, createdAt: NOW,
  tenant_id: 'tenant-1', tenant_name: 'ZAMMAM', tenant_slug: 'zammam',
  invoice_id: 'inv-1', invoice_number: 'INV-2612-0001',
  method_id: 'method-1', method_type: 'BKASH', method_name: 'bKash',
  proof_id: 'proof-1', proof_transactionId: 'TXN1',
};

function expectNoSecrets(calls: CapturedCall[]) {
  for (const call of calls) {
    expect(call.text).not.toContain('passwordHash');
    expect(call.text).not.toContain('mfaSecret');
    expect(call.text).not.toMatch(/SELECT \*/);
    // Money is never selected bare (float) — always ::text.
    expect(call.text.replace(/AS "[^"]+",/g, '')).not.toMatch(
      /"(amount|total|subtotal|value|price)",/,
    );
  }
}

describe('billingReadsEnabled (coordinator registry guard)', () => {
  it('is false without deps (direct-construction specs stay Prisma)', () => {
    expect(billingReadsEnabled({})).toBe(false);
  });

  it('is false and never calls isEnabled before billing.reads is registered', () => {
    const closureFlags = {
      snapshot: () => [{ key: 'leads.reads' }],
      isEnabled: () => {
        throw new Error('UnknownClosureError');
      },
    };
    expect(
      billingReadsEnabled({
        platformDb: {} as never,
        closureFlags: closureFlags as never,
      }),
    ).toBe(false);
  });

  it('delegates to isEnabled once registered, requires platformDb', () => {
    const closureFlags = {
      snapshot: () => [{ key: 'billing.reads' }],
      isEnabled: (key: string) => key === 'billing.reads',
    };
    expect(
      billingReadsEnabled({
        platformDb: {} as never,
        closureFlags: closureFlags as never,
      }),
    ).toBe(true);
    expect(
      billingReadsEnabled({ closureFlags: closureFlags as never }),
    ).toBe(false);
  });
});

describe('listProofQueue', () => {
  it('binds status enum + tenant, paginates, counts on same tx', async () => {
    const { tx, calls } = fakeTx([[RAW_PROOF], [{ total: '41' }]]);
    const { data, total } = await listProofQueue(tx, {
      status: 'PENDING',
      tenantId: 'tenant-1',
      skip: 20,
      take: 20,
    });
    expect(calls[0].text).toContain(
      'WHERE p.status = $1::"PaymentProofStatus" AND p."tenantId" = $2',
    );
    expect(calls[0].text).toContain(
      'ORDER BY p."createdAt" ASC, p.id ASC LIMIT $3 OFFSET $4',
    );
    expect(calls[0].params).toEqual(['PENDING', 'tenant-1', 20, 20]);
    expect(calls[1].params).toEqual(['PENDING', 'tenant-1']);
    expect(total).toBe(41);
    expect(data[0].tenant).toEqual({
      id: 'tenant-1', name: 'ZAMMAM', slug: 'zammam',
    });
    expect(data[0].method).toEqual({
      id: 'method-1', type: 'BKASH', name: 'bKash',
    });
    expect(Object.keys(data[0]).slice(-3)).toEqual([
      'tenant', 'invoice', 'method',
    ]);
    expectNoSecrets(calls);
  });

  it('Decimal exact: ::text in SQL, Prisma.Decimal out, Prisma JSON', async () => {
    const { tx, calls } = fakeTx([[RAW_PROOF], [{ total: '1' }]]);
    const { data } = await listProofQueue(tx, {
      status: 'PENDING', skip: 0, take: 20,
    });
    expect(calls[0].text).toContain('p."amount"::text AS "amount"');
    expect(calls[0].text).toContain('i."total"::text AS "invoice_total"');
    expect(data[0].amount).toBeInstanceOf(Prisma.Decimal);
    expect(data[0].amount.toString()).toBe('123.4');
    expect(JSON.stringify({ amount: data[0].amount })).toBe(
      '{"amount":"123.4"}',
    );
    expect(data[0].invoice.total.toString()).toBe('999.9');
    expect(data[0].createdAt).toBeInstanceOf(Date);
    expect(data[0].createdAt.toISOString()).toBe('2026-12-17T10:30:00.000Z');
    expect(data[0].reviewedAt).toBeNull();
  });
});

describe('proofDetail', () => {
  it('nests invoice payments/proofs with full method, proof payments', async () => {
    const rawMethodJoined = {
      ...RAW_PAYMENT,
      ...Object.fromEntries(
        Object.entries(RAW_METHOD).map(([k, val]) => [`method_${k}`, val]),
      ),
    };
    const rawProofJoined = {
      ...RAW_PROOF,
      ...Object.fromEntries(
        Object.entries(RAW_METHOD).map(([k, val]) => [`method_${k}`, val]),
      ),
    };
    const { tx, calls } = fakeTx([
      [rawProofJoined],
      [RAW_INVOICE],
      [rawMethodJoined],
      [rawProofJoined],
      [RAW_PAYMENT],
    ]);
    const proof = await proofDetail(tx, 'proof-1');
    expect(calls).toHaveLength(5);
    expect(calls[0].params).toEqual(['proof-1']);
    expect(proof?.invoice.number).toBe('INV-2612-0001');
    expect(proof?.invoice.payments[0].method.name).toBe('bKash');
    expect(proof?.invoice.proofs[0].method.id).toBe('method-1');
    expect(proof?.method.accountNumber).toBe('01');
    expect(proof?.payments[0].amount).toBeInstanceOf(Prisma.Decimal);
    expect(Object.keys(proof!).slice(-4)).toEqual([
      'tenant', 'invoice', 'method', 'payments',
    ]);
    expectNoSecrets(calls);
  });

  it('returns null when missing, one query only', async () => {
    const { tx, calls } = fakeTx([[]]);
    await expect(proofDetail(tx, 'missing')).resolves.toBeNull();
    expect(calls).toHaveLength(1);
  });
});

describe('listInvoices', () => {
  it('escapes search, casts enums, groups payment amounts, _count', async () => {
    const { tx, calls } = fakeTx([
      [RAW_INVOICE],
      [{ total: '1' }],
      [
        { invoiceId: 'inv-1', amount: '100.00' },
        { invoiceId: 'inv-1', amount: '23.40' },
      ],
    ]);
    const { data, total } = await listInvoices(tx, {
      status: 'OPEN', kind: 'MANUAL', tenantId: 'tenant-1',
      search: ' INV%_1 ', skip: 0, take: 20,
    });
    expect(calls[0].text).toContain('i.status = $1::"InvoiceStatus"');
    expect(calls[0].text).toContain('i.kind = $2::"InvoiceKind"');
    expect(calls[0].text).toContain("i.number ILIKE $4 ESCAPE '\\'");
    expect(calls[0].params).toEqual([
      'OPEN', 'MANUAL', 'tenant-1', '%INV\\%\\_1%', 20, 0,
    ]);
    expect(calls[2].text).toContain('amount::text AS amount');
    expect(calls[2].params).toEqual(['inv-1']);
    expect(total).toBe(1);
    expect(data[0]._count).toEqual({ lines: 2, proofs: 1 });
    expect(data[0].payments).toHaveLength(2);
    expect(data[0].payments[0].amount).toBeInstanceOf(Prisma.Decimal);
    expect(data[0].discount.toString()).toBe('0.1');
    expect(data[0].metadata).toEqual({ trace: true });
    expectNoSecrets(calls);
  });

  it('skips the payments query on an empty page', async () => {
    const { tx, calls } = fakeTx([[], [{ total: '0' }]]);
    const { data } = await listInvoices(tx, { skip: 0, take: 20 });
    expect(data).toEqual([]);
    expect(calls).toHaveLength(2);
    expect(calls[0].text).not.toContain('WHERE i.');
  });
});

describe('invoiceDetail', () => {
  it('nests tenant/lines/payments/proofs/creditNotes/purchase', async () => {
    const joined = (base: Record<string, unknown>) => ({
      ...base,
      ...Object.fromEntries(
        Object.entries(RAW_METHOD).map(([k, val]) => [`method_${k}`, val]),
      ),
    });
    const { tx, calls } = fakeTx([
      [RAW_INVOICE],
      [{
        id: 'line-1', invoiceId: 'inv-1', description: 'Plan',
        quantity: 1, unitPrice: '1000.00', amount: '1000.00',
      }],
      [joined(RAW_PAYMENT)],
      [joined(RAW_PROOF)],
      [{
        id: 'cn-1', tenantId: 'tenant-1', amount: '10.00',
        currency: 'BDT', reason: 'x', appliedInvoiceId: 'inv-1',
        createdAt: NOW,
      }],
      [],
    ]);
    const invoice = await invoiceDetail(tx, 'inv-1');
    expect(calls).toHaveLength(6);
    expect(invoice?.tenant.ownerEmail).toBe('owner@example.com');
    expect(invoice?.lines[0].unitPrice).toBeInstanceOf(Prisma.Decimal);
    expect(invoice?.payments[0].method.name).toBe('bKash');
    expect(invoice?.proofs[0].id).toBe('proof-1');
    expect(invoice?.creditNotes[0].amount.toString()).toBe('10');
    expect(invoice?.purchase).toBeNull();
    expect(Object.keys(invoice!).slice(-6)).toEqual([
      'tenant', 'lines', 'payments', 'proofs', 'creditNotes', 'purchase',
    ]);
    expectNoSecrets(calls);
  });
});

describe('listPayments / listPaymentMethods', () => {
  it('payments: selects, order, count', async () => {
    const { tx, calls } = fakeTx([[RAW_PAYMENT], [{ total: '7' }]]);
    const { data, total } = await listPayments(tx, {
      tenantId: 'tenant-1', skip: 0, take: 20,
    });
    expect(calls[0].text).toContain(
      'ORDER BY pay."receivedAt" DESC, pay.id DESC',
    );
    expect(data[0].proof).toEqual({ id: 'proof-1', transactionId: 'TXN1' });
    expect(data[0].invoice).toEqual({ id: 'inv-1', number: 'INV-2612-0001' });
    expect(total).toBe(7);
    expectNoSecrets(calls);
  });

  it('methods: sortOrder/name/id order, full shape', async () => {
    const { tx, calls } = fakeTx([[RAW_METHOD]]);
    const rows = await listPaymentMethods(tx);
    expect(calls[0].text).toContain(
      'ORDER BY "sortOrder" ASC, name ASC, id ASC',
    );
    expect(rows[0].visibility).toBe('PUBLIC');
    expect(rows[0].createdAt).toBeInstanceOf(Date);
  });
});

describe('listSubscriptions', () => {
  it('nests planVersion+plan and addOns+addOn, Decimal price', async () => {
    const rawSub: Record<string, unknown> = {
      id: 'sub-1', tenantId: 'tenant-1', planVersionId: 'pv-1',
      status: 'ACTIVE', startedAt: NOW, currentPeriodStart: NOW,
      currentPeriodEnd: NOW, trialEndsAt: null, cancelAtPeriodEnd: false,
      canceledAt: null, endedAt: null, pendingPlanVersionId: null,
      pendingPlanEffectiveAt: null, entitlementsSnapshot: { features: [] },
      freePeriodsRemaining: 0, createdAt: NOW, updatedAt: NOW,
      tenant_id: 'tenant-1', tenant_name: 'ZAMMAM', tenant_slug: 'zammam',
      planVersion_id: 'pv-1', planVersion_planId: 'plan-1',
      planVersion_version: 3, planVersion_price: '2499.00',
      planVersion_currency: 'BDT', planVersion_interval: 'MONTHLY',
      planVersion_intervalDays: null, planVersion_trialDays: 14,
      planVersion_features: ['orders'], planVersion_limits: {},
      planVersion_pricing: {}, planVersion_graceDays: 7,
      planVersion_effectiveFrom: NOW, planVersion_archivedAt: null,
      planVersion_isDefault: true, planVersion_createdAt: NOW,
      planVersion_updatedAt: NOW,
      plan_id: 'plan-1', plan_name: 'Growth', plan_slug: 'growth',
    };
    const rawAddOn: Record<string, unknown> = {
      id: 'sa-1', subscriptionId: 'sub-1', addOnId: 'ao-1',
      startedAt: NOW, endedAt: null, trialGranted: false, quantity: 2,
      confirmedAt: NOW,
      addOn_id: 'ao-1', addOn_slug: 'inbox', addOn_name: 'Inbox',
      addOn_description: null, addOn_price: '499.50',
      addOn_currency: 'BDT', addOn_interval: 'MONTHLY',
      addOn_intervalDays: null, addOn_features: [], addOn_limits: {},
      addOn_isActive: true, addOn_isPublic: true, addOn_sortOrder: 0,
      addOn_metering: null, addOn_createdAt: NOW, addOn_updatedAt: NOW,
    };
    const { tx, calls } = fakeTx([[rawSub], [{ total: '1' }], [rawAddOn]]);
    const { data } = await listSubscriptions(tx, {
      status: 'ACTIVE', skip: 0, take: 20,
    });
    expect(calls[0].text).toContain('s.status = $1::"SubscriptionStatus"');
    expect(calls[0].text).toContain('ORDER BY s."currentPeriodEnd" ASC, s.id ASC');
    expect(data[0].planVersion.price).toBeInstanceOf(Prisma.Decimal);
    expect(data[0].planVersion.plan).toEqual({
      id: 'plan-1', name: 'Growth', slug: 'growth',
    });
    expect(data[0].addOns[0].quantity).toBe(2);
    expect(data[0].addOns[0].addOn.price.toString()).toBe('499.5');
    expectNoSecrets(calls);
  });
});

describe('listCreditNotes / listCoupons', () => {
  it('credit notes: tenant/appliedInvoice selects, null applied', async () => {
    const raw = {
      id: 'cn-1', tenantId: 'tenant-1', amount: '9999999999.99',
      currency: 'BDT', reason: 'x', appliedInvoiceId: null, createdAt: NOW,
      tenant_id: 'tenant-1', tenant_name: 'ZAMMAM', tenant_slug: 'zammam',
      appliedInvoice_id: null, appliedInvoice_number: null,
    };
    const { tx } = fakeTx([[raw], [{ total: '1' }]]);
    const { data } = await listCreditNotes(tx, { skip: 0, take: 20 });
    expect(data[0].appliedInvoice).toBeNull();
    // Exact beyond float53 integer precision at 2dp.
    expect(data[0].amount.toString()).toBe('9999999999.99');
  });

  it('coupons: active filter, _count.redemptions, planIds passthrough', async () => {
    const raw = {
      id: 'coupon-1', code: 'OWN100', type: 'PERCENT', value: '100.00',
      duration: 'ONCE', durationMonths: null, planIds: ['plan-1'],
      maxRedemptions: null, redeemedCount: 3, expiresAt: null,
      isActive: true, createdAt: NOW, updatedAt: NOW,
      _count_redemptions: '3',
    };
    const { tx, calls } = fakeTx([[raw], [{ total: '1' }]]);
    const { data } = await listCoupons(tx, { active: true, skip: 0, take: 20 });
    expect(calls[0].text).toContain('WHERE c."isActive" = $1');
    expect(calls[0].params).toEqual([true, 20, 0]);
    expect(data[0]._count).toEqual({ redemptions: 3 });
    expect(data[0].planIds).toEqual(['plan-1']);
    expect(data[0].value).toBeInstanceOf(Prisma.Decimal);
  });
});

describe('billingSummary', () => {
  it('one statement, wall-text cutoff, exact collected text', async () => {
    const { tx, calls } = fakeTx([[
      {
        pendingProofs: '2', openInvoices: '5', overdueInvoices: '1',
        collectedAmount: '123456.70', collectedCurrency: 'BDT',
      },
    ]]);
    const summary = await billingSummary(
      tx,
      new Date('2026-12-17T12:00:00.000Z'),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].text).toContain('sum(amount)');
    expect(calls[0].text).toContain('::text AS "collectedAmount"');
    expect(calls[0].params).toEqual(['2026-12-17T12:00:00.000']);
    expect(summary).toEqual({
      pendingProofs: 2, openInvoices: 5, overdueInvoices: 1,
      collectedAmountText: '123456.70', collectedCurrency: 'BDT',
    });
  });
});

describe('billing-mode reads', () => {
  it('isPostpaid binds tenant/metric/* and probes existence', async () => {
    const { tx, calls } = fakeTx([[{ id: 'grant-1' }]]);
    await expect(hasActivePostpaidGrant(tx, 'tenant-1', 'orders')).resolves
      .toBe(true);
    expect(calls[0].text).toContain('"revokedAt" IS NULL');
    expect(calls[0].params).toEqual(['tenant-1', 'orders', '*']);
  });

  it('listGrants filters by tenant, Decimal deposit fields', async () => {
    const raw = {
      id: 'grant-1', tenantId: 'tenant-1', metric: '*',
      grantedById: null, reason: null, revokedAt: null, revokedById: null,
      depositHeldAmount: '5000.00', peakMonthlyAmount: '5000.00',
      createdAt: NOW, updatedAt: NOW,
    };
    const { tx, calls } = fakeTx([[raw]]);
    const rows = await listPostpaidGrants(tx, 'tenant-1');
    expect(calls[0].params).toEqual(['tenant-1']);
    expect(rows[0].depositHeldAmount).toBeInstanceOf(Prisma.Decimal);
  });

  it('trustedStatusRows: no grant -> no metadata query', async () => {
    const { tx, calls } = fakeTx([[]]);
    const rows = await trustedStatusRows(tx, 'tenant-1');
    expect(rows).toEqual({ grant: null, openMetadata: [] });
    expect(calls).toHaveLength(1);
    expect(calls[0].params).toEqual(['tenant-1', '*']);
  });

  it('trustedStatusRows: grant -> OPEN deposit metadata by JSON path', async () => {
    const grant = {
      id: 'grant-1', tenantId: 'tenant-1', metric: '*',
      grantedById: null, reason: 'trusted', revokedAt: null,
      revokedById: null, depositHeldAmount: '100.00',
      peakMonthlyAmount: '200.00', createdAt: NOW, updatedAt: NOW,
    };
    const { tx, calls } = fakeTx([
      [grant],
      [{ metadata: { trustedDepositKind: 'topup', trustedDepositAmount: 50 } }],
    ]);
    const rows = await trustedStatusRows(tx, 'tenant-1');
    expect(calls[1].text).toContain("metadata->>'trustedDepositKind' = $2");
    expect(calls[1].params).toEqual(['tenant-1', 'initial', 'topup']);
    expect(rows.openMetadata).toHaveLength(1);
    expect(rows.grant?.peakMonthlyAmount).toBeInstanceOf(Prisma.Decimal);
  });
});

describe('offers reads', () => {
  const RAW_COUPON = {
    id: 'coupon-1', code: 'OWN100', type: 'PERCENT', value: '100.00',
    duration: 'ONCE', durationMonths: null, planIds: [],
    maxRedemptions: null, redeemedCount: 0, expiresAt: null,
    isActive: true, createdAt: NOW, updatedAt: NOW,
  };

  it('listOffers activeOnly binds true', async () => {
    const { tx, calls } = fakeTx([[RAW_COUPON]]);
    const rows = await listOffers(tx, true);
    expect(calls[0].params).toEqual([true]);
    expect(rows[0].code).toBe('OWN100');
  });

  it('validate rows: missing coupon skips redemption query', async () => {
    const { tx, calls } = fakeTx([[]]);
    const rows = await couponValidationRows(tx, 'NOPE', 'tenant-1');
    expect(rows).toEqual({ coupon: null, alreadyRedeemed: false });
    expect(calls).toHaveLength(1);
  });

  it('validate rows: already redeemed probe by coupon+tenant', async () => {
    const { tx, calls } = fakeTx([[RAW_COUPON], [{ id: 'red-1' }]]);
    const rows = await couponValidationRows(tx, 'OWN100', 'tenant-1');
    expect(rows.alreadyRedeemed).toBe(true);
    expect(calls[1].params).toEqual(['coupon-1', 'tenant-1']);
    expect(rows.coupon?.value).toBeInstanceOf(Prisma.Decimal);
  });
});

describe('invoiceBalanceRows', () => {
  it('null invoice -> null, one query', async () => {
    const { tx, calls } = fakeTx([[]]);
    await expect(invoiceBalanceRows(tx, 'missing')).resolves.toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('total + amounts as Decimal', async () => {
    const { tx, calls } = fakeTx([
      [{ total: '999.90' }],
      [{ amount: '100.00' }],
      [{ amount: '10.00' }],
    ]);
    const rows = await invoiceBalanceRows(tx, 'inv-1');
    expect(rows?.total.toString()).toBe('999.9');
    expect(rows?.payments[0].amount).toBeInstanceOf(Prisma.Decimal);
    expect(rows?.creditNotes[0].amount.toString()).toBe('10');
    expectNoSecrets(calls);
  });
});

describe('quotes / deposits / refunds reads', () => {
  const RAW_QUOTE = {
    id: 'quote-1', tenantId: 'tenant-1', planId: 'plan-1',
    planVersionId: 'pv-1', pricing: {}, status: 'SENT',
    validUntil: NOW, note: null, createdById: null, sentAt: NOW,
    decidedAt: null, declineReason: null, createdAt: NOW, updatedAt: NOW,
  };
  const RAW_DEPOSIT = {
    id: 'dep-1', tenantId: 'tenant-1', amount: '2000.00',
    currency: 'BDT', methodId: null, transactionId: null,
    status: 'PENDING', reviewedById: null, rejectionReason: null,
    decidedAt: null, creditNoteId: null, createdAt: NOW, updatedAt: NOW,
  };
  const RAW_REFUND = {
    id: 'ref-1', tenantId: 'tenant-1', subscriptionId: null,
    invoiceId: null, amount: '500.00', currency: 'BDT', reason: 'x',
    status: 'PENDING', reviewedById: null, rejectionReason: null,
    decidedAt: null, createdAt: NOW, updatedAt: NOW,
  };

  it('quote get/list shapes, plain-string status bind (no enum cast)', async () => {
    const a = fakeTx([[RAW_QUOTE]]);
    const quote = await getQuote(a.tx, 'quote-1');
    expect(quote?.validUntil).toBeInstanceOf(Date);
    const b = fakeTx([[RAW_QUOTE]]);
    await listQuotesForTenant(b.tx, 'tenant-1');
    expect(b.calls[0].params).toEqual(['tenant-1']);
    const c = fakeTx([[RAW_QUOTE]]);
    await listQuotesForConsole(c.tx, 'SENT');
    expect(c.calls[0].text).toContain('WHERE status = $1');
    expect(c.calls[0].text).not.toContain('::"');
    expect(c.calls[0].params).toEqual(['SENT']);
  });

  it('deposit/refund console+tenant lists, Decimal amount', async () => {
    const a = fakeTx([[RAW_DEPOSIT]]);
    const deposits = await listDepositsForConsole(a.tx, 'PENDING');
    expect(deposits[0].amount).toBeInstanceOf(Prisma.Decimal);
    const b = fakeTx([[RAW_DEPOSIT]]);
    await listDepositsForTenant(b.tx, 'tenant-1');
    expect(b.calls[0].text).toContain('FROM "PrepaidDeposit"');
    const c = fakeTx([[RAW_REFUND]]);
    const refunds = await listRefundsForConsole(c.tx);
    expect(c.calls[0].text).not.toContain('WHERE');
    expect(refunds[0].amount.toString()).toBe('500');
    const d = fakeTx([[RAW_REFUND]]);
    await listRefundsForTenant(d.tx, 'tenant-1');
    expect(d.calls[0].params).toEqual(['tenant-1']);
    expectNoSecrets([...a.calls, ...b.calls, ...c.calls, ...d.calls]);
  });
});
