import type { PlatformTx } from '../database';
import {
  NoPaidInvoiceEffectsError,
  TrustedNotEnabledError,
  applyPaidInvoiceEffectsWholeOpRow,
  approveDepositRow,
  approveDepositWholeOpRow,
  approveRefundRow,
  approveRefundWholeOpRow,
  billingMoneyEnabled,
  createOpenCreditNoteRow,
  createAppliedCreditNoteWholeOpRow,
  createOpenCreditNoteWholeOpRow,
  enableTrustedRow,
  enableTrustedWholeOpRow,
  monthEndTopUpRow,
  monthEndTopUpWholeOpRow,
  nextInvoiceNumberRow,
  runBillingMoney,
} from './billing.money.drizzle';

/**
 * Fake-tx spec for the billing.money closure (P6-A): pins exact
 * money binds, conditional claims, validation order/messages and
 * fail-closed identity. Real-DB shape + audit rollback proof is
 * the golden harness's job (billing.money.golden.ts, coordinator
 * moves to test/golden).
 */

interface CapturedCall {
  text: string;
  params: unknown[];
}
type Response =
  | Array<Record<string, unknown>>
  | ((call: CapturedCall) => Array<Record<string, unknown>>);

function fakeTx(responses: Response[]) {
  const calls: CapturedCall[] = [];
  const queue = [...responses];
  const tx = {
    query: async (text: string, params: readonly unknown[] = []) => {
      const call = { text, params: [...params] };
      calls.push(call);
      const next = queue.shift() ?? [];
      return typeof next === 'function' ? next(call) : next;
    },
  };
  return { tx: tx as unknown as PlatformTx, calls };
}

const NOW = '2026-12-01 00:00:00.000';
const GRANT = {
  id: 'grant-1',
  tenantId: 't1',
  metric: '*',
  grantedById: 'op-1',
  reason: 'trusted',
  revokedAt: null,
  revokedById: null,
  depositHeldAmount: '900.00',
  peakMonthlyAmount: '900.00',
  createdAt: NOW,
  updatedAt: NOW,
};
const NOTE = {
  id: 'cn-1',
  tenantId: 't1',
  amount: '500.00',
  currency: 'BDT',
  reason: 'x',
  appliedInvoiceId: null,
  createdAt: NOW,
};

describe('billingMoneyEnabled / identity', () => {
  it('fail-to-Prisma when deps absent or closure unregistered', () => {
    expect(billingMoneyEnabled({})).toBe(false);
    expect(
      billingMoneyEnabled({
        platformDb: {} as never,
        closureFlags: {
          snapshot: () => [{ key: 'billing.writes' }],
          isEnabled: () => true,
        } as never,
      }),
    ).toBe(false);
  });
  it('operator money write without role fails closed before checkout', () => {
    const deps = {
      platformDb: { withPlatform: jest.fn() } as never,
      closureFlags: {} as never,
    };
    expect(() =>
      runBillingMoney(
        deps,
        { actor: { id: 'x' } as never },
        { action: 'a', entity: 'E', entityId: null },
        async () => 1,
      ),
    ).toThrow('Operator identity with role is required');
    expect(
      (deps.platformDb as { withPlatform: jest.Mock }).withPlatform,
    ).not.toHaveBeenCalled();
  });
});

describe('approveDepositRow', () => {
  it('amount copied as DB text, claim conditional on PENDING', async () => {
    const decided = {
      id: 'dep-1',
      tenantId: 't1',
      amount: '500.00',
      currency: 'BDT',
      methodId: null,
      transactionId: null,
      status: 'APPROVED',
      reviewedById: 'op-1',
      rejectionReason: null,
      decidedAt: NOW,
      creditNoteId: null,
      createdAt: NOW,
      updatedAt: NOW,
    };
    const { tx, calls } = fakeTx([
      [{ tenantId: 't1', amount: '500.00', currency: 'BDT', status: 'PENDING' }],
      [decided],
      [NOTE],
      [{ ...decided, creditNoteId: 'cn-1' }],
    ]);
    const { deposit, creditNote } = await approveDepositRow(tx, 'dep-1', 'op-1');
    // Packet61-E: locked narrowed pre-read, never transactionId.
    expect(calls[0].text).toContain('FOR UPDATE');
    expect(calls[0].text).not.toContain('transactionId');
    expect(calls[0].text).not.toContain('methodId');
    expect(calls[1].text).toContain('status = $6');
    expect(calls[1].params).toContain('PENDING');
    // Credit-note amount bind is exact text, never a JS number.
    expect(calls[2].params[2]).toBe('500.00');
    expect(calls[2].params[4]).toBe('Flexible deposit approved (dep-1)');
    expect(deposit.creditNoteId).toBe('cn-1');
    expect(String(creditNote.amount)).toBe('500');
  });
  it('lost claim is the already-decided 409, no credit mint', async () => {
    const { tx, calls } = fakeTx([
      [{ tenantId: 't1', amount: '500.00', currency: 'BDT', status: 'PENDING' }],
      [],
    ]);
    await expect(approveDepositRow(tx, 'dep-1', 'op-1')).rejects.toThrow(
      'This deposit has already been decided',
    );
    expect(calls).toHaveLength(2);
  });
  it('missing deposit 404s', async () => {
    const { tx } = fakeTx([[]]);
    await expect(approveDepositRow(tx, 'dep-x', 'op-1')).rejects.toThrow(
      'Deposit not found',
    );
  });
  it('whole-op: exact amountText rounded once HALF_UP, shared credit bind', async () => {
    const decided = {
      id: 'dep-2', tenantId: 't1', amount: '2500.01', currency: 'BDT',
      methodId: null, transactionId: null, status: 'APPROVED',
      reviewedById: 'op-1', rejectionReason: null, decidedAt: NOW,
      creditNoteId: null, createdAt: NOW, updatedAt: NOW,
    };
    const { tx, calls } = fakeTx([
      [{ tenantId: 't1', amount: '2500.005', currency: 'BDT', status: 'PENDING' }],
      [decided],
      [{ ...NOTE, amount: '2500.01' }],
      [{ ...decided, creditNoteId: 'cn-1' }],
    ]);
    const result = await approveDepositWholeOpRow(tx, 'dep-2', 'op-1');
    // 2500.005 exact HALF_UP once -> 2500.01 (float would give 2500.00/1).
    expect(result.amountText).toBe('2500.01');
    expect(result.currency).toBe('BDT');
    expect(calls[2].params[2]).toBe('2500.01');
    expect(result.deposit.creditNoteId).toBe('cn-1');
  });
  it('whole-op: already decided 409s on locked read, no claim/mint', async () => {
    const { tx, calls } = fakeTx([
      [{ tenantId: 't1', amount: '500.00', currency: 'BDT', status: 'REJECTED' }],
    ]);
    await expect(
      approveDepositWholeOpRow(tx, 'dep-1', 'op-1'),
    ).rejects.toThrow('This deposit has already been decided');
    expect(calls).toHaveLength(1);
    expect(calls[0].text).toContain('FOR UPDATE');
  });
});

describe('approveRefundRow', () => {
  it('decided request 409s before any claim', async () => {
    const { tx, calls } = fakeTx([
      [{ tenantId: 't1', amount: '500.00', currency: 'BDT', status: 'APPROVED' }],
    ]);
    await expect(approveRefundRow(tx, 'ref-1', 'op-1')).rejects.toThrow(
      'This refund request has already been decided',
    );
    expect(calls).toHaveLength(1);
    // Packet62-E: locked narrowed pre-read.
    expect(calls[0].text).toContain('FOR UPDATE');
  });
  it('whole-op: exact amountText rounded once HALF_UP, shared credit bind, narrowed lock', async () => {
    const decided = {
      id: 'ref-2', tenantId: 't1', subscriptionId: null, invoiceId: null,
      amount: '2500.01', currency: 'BDT', reason: 'x', status: 'APPROVED',
      reviewedById: 'op-1', rejectionReason: null, decidedAt: NOW,
      createdAt: NOW, updatedAt: NOW,
    };
    const { tx, calls } = fakeTx([
      [{ tenantId: 't1', amount: '2500.005', currency: 'BDT', status: 'PENDING' }],
      [decided],
      [{ ...NOTE, amount: '2500.01' }],
    ]);
    const result = await approveRefundWholeOpRow(tx, 'ref-2', 'op-1');
    expect(calls[0].text).toContain('FOR UPDATE');
    expect(calls[0].text).not.toContain('reason');
    expect(calls[0].text).not.toContain('subscriptionId');
    expect(calls[0].text).not.toContain('invoiceId');
    expect(calls[1].text).toContain('status = $6');
    expect(calls[1].params).toContain('PENDING');
    // 2500.005 exact HALF_UP once -> 2500.01, bound as text.
    expect(result.amountText).toBe('2500.01');
    expect(result.currency).toBe('BDT');
    expect(calls[2].params[2]).toBe('2500.01');
    expect(calls[2].params[4]).toBe('Refund approved (request ref-2)');
    expect(result.request.status).toBe('APPROVED');
  });
  it('whole-op: missing 404s; lost claim 409s, no credit mint', async () => {
    const missing = fakeTx([[]]);
    await expect(
      approveRefundWholeOpRow(missing.tx, 'ref-x', 'op-1'),
    ).rejects.toThrow('Refund request not found');
    const { tx, calls } = fakeTx([
      [{ tenantId: 't1', amount: '500.00', currency: 'BDT', status: 'PENDING' }],
      [],
    ]);
    await expect(approveRefundWholeOpRow(tx, 'ref-1', 'op-1')).rejects.toThrow(
      'This refund request has already been decided',
    );
    expect(calls).toHaveLength(2);
  });
});

describe('createOpenCreditNoteRow', () => {
  it('tenant 404 before insert; amount rounded once HALF_UP', async () => {
    const missing = fakeTx([[]]);
    await expect(
      createOpenCreditNoteRow(missing.tx, {
        tenantId: 't-x',
        amount: 10,
        reason: 'goodwill',
      }),
    ).rejects.toThrow('Tenant not found');
    const { tx, calls } = fakeTx([
      [{ id: 't1', name: 'T', slug: 't' }],
      [{ ...NOTE, amount: '10.01' }],
    ]);
    const note = await createOpenCreditNoteRow(tx, {
      tenantId: 't1',
      amount: 10.005,
      currency: 'bdt',
      reason: '  goodwill  ',
    });
    expect(calls[1].params[2]).toBe('10.01');
    expect(calls[1].params[3]).toBe('BDT');
    expect(calls[1].params[4]).toBe('goodwill');
    expect(note.tenant).toEqual({ id: 't1', name: 'T', slug: 't' });
    expect(note.appliedInvoice).toBeNull();
  });
  it('whole-op: tenant FOR UPDATE narrowed, exact amountText shared note bind', async () => {
    const { tx, calls } = fakeTx([
      [{ id: 't1', name: 'T', slug: 't' }],
      [{ ...NOTE, amount: '10.50' }],
    ]);
    const result = await createOpenCreditNoteWholeOpRow(tx, {
      tenantId: 't1',
      amount: 10.5,
      currency: 'bdt',
      reason: '  goodwill  ',
    });
    // Packet63-E: locked narrowed tenant read, never status.
    expect(calls[0].text).toContain('FOR UPDATE');
    expect(calls[0].text).toContain('id, name, slug');
    expect(calls[0].text).not.toContain('status');
    // '10.50' exact text (audit reuses it), not String(10.5)='10.5'.
    expect(result.amountText).toBe('10.50');
    expect(result.currency).toBe('BDT');
    expect(calls[1].params[2]).toBe('10.50');
    expect(calls[1].params[3]).toBe('BDT');
    expect(calls[1].params[4]).toBe('goodwill');
    expect(result.note.tenant).toEqual({ id: 't1', name: 'T', slug: 't' });
    expect(result.note.appliedInvoice).toBeNull();
  });
  it('whole-op: missing tenant 404s on locked read, no mint', async () => {
    const { tx, calls } = fakeTx([[]]);
    await expect(
      createOpenCreditNoteWholeOpRow(tx, {
        tenantId: 't-x',
        amount: 10,
        reason: 'goodwill',
      }),
    ).rejects.toThrow('Tenant not found');
    expect(calls).toHaveLength(1);
    expect(calls[0].text).toContain('FOR UPDATE');
  });
});

describe('createAppliedCreditNoteWholeOpRow (Packet64-E)', () => {
  const INVOICE = {
    id: 'inv-1', tenantId: 't1', number: 'INV-1', status: 'OPEN',
    kind: 'MANUAL', subscriptionId: null, periodStart: null, periodEnd: null,
  };
  const BALANCE = {
    total: '100.00', status: 'OPEN', number: 'INV-1', tenantId: 't1',
    paid: '0.00', credit: '10.50',
  };
  it('invoice FOR UPDATE narrowed, exact amountText shared note bind, partial stays OPEN', async () => {
    const { tx, calls } = fakeTx([
      [{ id: 't1', name: 'T', slug: 't', status: 'ACTIVE' }],
      [INVOICE],
      [{ ...NOTE, amount: '10.50', appliedInvoiceId: 'inv-1' }],
      [BALANCE],
    ]);
    const result = await createAppliedCreditNoteWholeOpRow(
      tx,
      { tenantId: 't1', amount: 10.5, currency: 'bdt', reason: '  applied  ', appliedInvoiceId: 'inv-1' },
      {} as never,
    );
    // Tenant read unlocked (lock-order vs approveProof), invoice locked.
    expect(calls[0].text).not.toContain('FOR UPDATE');
    expect(calls[1].text).toContain('FOR UPDATE');
    expect(calls[1].text).not.toContain('total');
    expect(calls[1].text).not.toContain('metadata');
    // '10.50' exact text (audit reuses it), not String(10.5)='10.5'.
    expect(result.amountText).toBe('10.50');
    expect(result.currency).toBe('BDT');
    expect(result.invoiceStatusBefore).toBe('OPEN');
    expect(calls[2].params[2]).toBe('10.50');
    expect(calls[2].params[3]).toBe('BDT');
    expect(calls[2].params[4]).toBe('applied');
    expect(calls[2].params[5]).toBe('inv-1');
    expect(result.note.tenant).toEqual({ id: 't1', name: 'T', slug: 't' });
    expect(result.note.appliedInvoice).toEqual({ id: 'inv-1', number: 'INV-1' });
    expect(result.purchaseApplied).toBeNull();
    expect(result.extended).toBe(false);
  });
  it('validation order: tenant 404, invoice 404, mismatch 400 — no mint', async () => {
    const noTenant = fakeTx([[]]);
    await expect(
      createAppliedCreditNoteWholeOpRow(noTenant.tx,
        { tenantId: 't-x', amount: 5, reason: 'x', appliedInvoiceId: 'inv-1' }, {} as never),
    ).rejects.toThrow('Tenant not found');
    expect(noTenant.calls).toHaveLength(1);
    const noInvoice = fakeTx([
      [{ id: 't1', name: 'T', slug: 't', status: 'ACTIVE' }], [],
    ]);
    await expect(
      createAppliedCreditNoteWholeOpRow(noInvoice.tx,
        { tenantId: 't1', amount: 5, reason: 'x', appliedInvoiceId: 'inv-x' }, {} as never),
    ).rejects.toThrow('Invoice not found');
    expect(noInvoice.calls).toHaveLength(2);
    expect(noInvoice.calls[1].text).toContain('FOR UPDATE');
    const mismatch = fakeTx([
      [{ id: 't1', name: 'T', slug: 't', status: 'ACTIVE' }],
      [{ ...INVOICE, tenantId: 't-other' }],
    ]);
    await expect(
      createAppliedCreditNoteWholeOpRow(mismatch.tx,
        { tenantId: 't1', amount: 5, reason: 'x', appliedInvoiceId: 'inv-1' }, {} as never),
    ).rejects.toThrow('The invoice does not belong to this tenant');
    expect(mismatch.calls).toHaveLength(2);
  });
});

describe('monthEndTopUpRow', () => {
  const PROBE = [{ id: 'grant-1', revokedAt: null }];
  const LOCKED = [{
    id: 'grant-1', revokedAt: null,
    depositHeldAmount: '900.00', peakMonthlyAmount: '900.00',
  }];
  it('no active grant throws sentinel before sweep (rollback, null, no audit)', async () => {
    const revoked = fakeTx([[], [{ id: 'grant-1', revokedAt: NOW }]]);
    await expect(monthEndTopUpRow(revoked.tx, 't1', 1200)).rejects.toBeInstanceOf(
      TrustedNotEnabledError,
    );
    expect(revoked.calls).toHaveLength(2);
    const missing = fakeTx([[], []]);
    await expect(monthEndTopUpRow(missing.tx, 't1', 1200)).rejects.toBeInstanceOf(
      TrustedNotEnabledError,
    );
    expect(missing.calls).toHaveLength(2);
  });
  it('exact calc: bill 1200, held/peak 900 -> top-up 300, peak persists conditionally', async () => {
    const { tx, calls } = fakeTx([
      [], // advisory lock
      PROBE,
      [], // sweep: no paid-unapplied
      LOCKED,
      [], // unpaid due
      [{ id: 'grant-1' }], // peak update
    ]);
    const result = await monthEndTopUpRow(tx, 't1', 1200);
    expect(result).toMatchObject({
      requiredDeposit: 1200,
      depositTopUpDue: 300,
      totalDue: 1500,
      newPeak: 1200,
      depositHeld: 900,
      unpaidDepositDue: 0,
    });
    expect(calls[5].text).toContain('"peakMonthlyAmount" < $1::numeric');
    expect(calls[5].params[0]).toBe('1200.00');
  });
  it('bill below peak: no top-up, no peak write', async () => {
    const { tx, calls } = fakeTx([[], PROBE, [], LOCKED, []]);
    const result = await monthEndTopUpRow(tx, 't1', 800);
    expect(result.depositTopUpDue).toBe(0);
    expect(result.totalDue).toBe(800);
    expect(calls).toHaveLength(5);
  });
  it('whole-op: grant FOR UPDATE narrowed, exact texts HALF_UP once (Packet66-E)', async () => {
    const { tx, calls } = fakeTx([
      [], PROBE, [], LOCKED, [], [{ id: 'grant-1' }],
    ]);
    const result = await monthEndTopUpWholeOpRow(tx, 't1', 1200.005);
    // 1200.005 exact HALF_UP -> '1200.01' (float round2 gave 1200.00).
    expect(result).toMatchObject({
      monthBillText: '1200.01',
      requiredDepositText: '1200.01',
      depositTopUpDueText: '300.01',
      totalDueText: '1500.02',
      depositHeldText: '900.00',
      unpaidDepositDueText: '0.00',
      depositTopUpDue: 300.01,
      newPeak: 1200.01,
    });
    const probe = calls[1];
    expect(probe.text).not.toContain('FOR UPDATE');
    expect(probe.text).not.toContain('grantedById');
    const lock = calls[3];
    expect(lock.text).toContain('FOR UPDATE');
    expect(lock.text).toContain('"depositHeldAmount"::text');
    expect(lock.text).toContain('"peakMonthlyAmount"::text');
    expect(lock.text).not.toContain('grantedById');
    expect(lock.text).not.toContain('reason');
    expect(lock.text).not.toContain('revokedById');
    expect(calls[5].params[0]).toBe('1200.01');
  });
  it('whole-op: revoked during sweep re-checked under lock, sentinel', async () => {
    const { tx, calls } = fakeTx([
      [], PROBE, [],
      [{ id: 'grant-1', revokedAt: NOW, depositHeldAmount: '900.00', peakMonthlyAmount: '900.00' }],
    ]);
    await expect(
      monthEndTopUpWholeOpRow(tx, 't1', 1200),
    ).rejects.toBeInstanceOf(TrustedNotEnabledError);
    expect(calls).toHaveLength(4);
  });
  it('whole-op: peak claim 0 rows under lock fails closed; non-finite pre-query', async () => {
    const { tx } = fakeTx([[], PROBE, [], LOCKED, [], []]);
    await expect(monthEndTopUpWholeOpRow(tx, 't1', 1200)).rejects.toThrow(
      'peak changed during month-end',
    );
    const bad = fakeTx([]);
    await expect(monthEndTopUpWholeOpRow(bad.tx, 't1', NaN)).rejects.toThrow(
      'Amount must be a finite number',
    );
    expect(bad.calls).toHaveLength(0);
  });
});

describe('enableTrustedRow', () => {
  it('already-held estimate invoices nothing (idempotent re-enable)', async () => {
    const { tx, calls } = fakeTx([
      [{ id: 't1' }], // tenant
      [], // lock
      [], // sweep
      [GRANT], // existing
      [GRANT], // grant update
      [], // unpaid
      [GRANT], // status grant
      [], // status unpaid
    ]);
    const result = await enableTrustedRow(tx, {
      tenantId: 't1',
      initialDeposit: 900,
      actorId: 'op-1',
    });
    expect(result.depositDue).toBe(0);
    expect(result.invoice).toBeNull();
    expect(result.status).toMatchObject({
      enabled: true,
      depositHeld: 900,
      peakMonthly: 900,
      requiredDeposit: 900,
      unpaidDepositDue: 0,
    });
    expect(calls.some((c) => c.text.includes('INSERT INTO "Invoice"'))).toBe(
      false,
    );
  });
  it('missing tenant 404s before lock/sweep', async () => {
    const { tx, calls } = fakeTx([[]]);
    await expect(
      enableTrustedRow(tx, { tenantId: 't-x', initialDeposit: 900 }),
    ).rejects.toThrow('Tenant not found');
    expect(calls).toHaveLength(1);
  });
  it('whole-op: grant FOR UPDATE narrowed, exact texts HALF_UP once (Packet65-E)', async () => {
    const held = { ...GRANT, depositHeldAmount: '1000.00' };
    const { tx, calls } = fakeTx([
      [{ id: 't1' }], // tenant (unlocked, id only)
      [], // advisory lock
      [], // sweep
      [{ id: 'grant-1', depositHeldAmount: '1000.00', peakMonthlyAmount: '900.00' }],
      [{ id: 'grant-1', depositHeldAmount: '1000.00' }], // grant update
      [], // unpaid
      [held], // status grant
      [], // status unpaid
    ]);
    const result = await enableTrustedWholeOpRow(tx, {
      tenantId: 't1',
      initialDeposit: 900.005,
      actorId: 'op-1',
    });
    // 900.005 exact HALF_UP -> '900.01' (float round2 gave 900.00);
    // held 1000 covers it, so due '0.00' and no invoice leg.
    expect(result.initialDepositText).toBe('900.01');
    expect(result.depositDueText).toBe('0.00');
    expect(result.peakMonthlyText).toBe('900.01');
    expect(result.depositDue).toBe(0);
    expect(result.invoice).toBeNull();
    const lock = calls[3];
    expect(lock.text).toContain('FOR UPDATE');
    expect(lock.text).toContain('"depositHeldAmount"::text');
    expect(lock.text).not.toContain('grantedById');
    expect(lock.text).not.toContain('reason');
    expect(lock.text).not.toContain('revokedById');
    const update = calls[4];
    expect(update.text).toContain('COALESCE($1, "grantedById")');
    expect(update.text).toContain('COALESCE($2, reason)');
    expect(update.params[2]).toBe('900.01');
    expect(calls.some((c) => c.text.includes('INSERT INTO "Invoice"'))).toBe(false);
  });
  it('whole-op: first enable inserts grant, zero estimate invoices nothing', async () => {
    const fresh = {
      ...GRANT, depositHeldAmount: '0.00', peakMonthlyAmount: '0.00',
    };
    const { tx, calls } = fakeTx([
      [{ id: 't1' }], [], [], [],
      [{ id: 'grant-1', depositHeldAmount: '0.00' }],
      [], [fresh], [],
    ]);
    const result = await enableTrustedWholeOpRow(tx, {
      tenantId: 't1', initialDeposit: 0, actorId: 'op-1', reason: 'seed',
    });
    expect(result).toMatchObject({
      initialDepositText: '0.00', depositDueText: '0.00',
      peakMonthlyText: '0.00', depositDue: 0, invoice: null,
    });
    expect(calls[4].text).toContain('INSERT INTO "PostpaidGrant"');
    expect(calls[4].params[5]).toBe('0.00');
  });
  it('whole-op: negative estimate refused before any query', async () => {
    const { tx, calls } = fakeTx([]);
    await expect(
      enableTrustedWholeOpRow(tx, { tenantId: 't1', initialDeposit: -1 }),
    ).rejects.toThrow('Initial deposit must be a number of 0 or more');
    expect(calls).toHaveLength(0);
  });
});

describe('applyPaidInvoiceEffectsWholeOpRow (Packet47-E)', () => {
  const SETTINGS = {
    email: {
      unit: 'PER_EMAIL',
      pricePerUnit: 0.5,
      freeAllowance: 10,
      lowBalanceThreshold: 3,
      expiry: { mode: 'NONE', days: 90, warnDays: 7 },
    },
    sms: {
      unit: 'PER_SMS',
      pricePerUnit: 0.5,
      freeAllowance: 10,
      lowBalanceThreshold: 3,
      expiry: { mode: 'NONE', days: 90, warnDays: 7 },
    },
  } as never;
  const invoiceRow = (status: string, kind = 'ONE_TIME') => [
    {
      id: 'inv-1',
      tenantId: 't1',
      number: 'INV-1',
      status,
      kind,
      subscriptionId: null,
      periodStart: null,
      periodEnd: null,
    },
  ];
  const NOW_DATE = new Date('2026-12-18T00:00:00.000Z');

  it('missing / not-PAID invoice: sentinel, no leg queries', async () => {
    const missing = fakeTx([[]]);
    await expect(
      applyPaidInvoiceEffectsWholeOpRow(
        missing.tx, 'inv-x', NOW_DATE, true, SETTINGS,
      ),
    ).rejects.toBeInstanceOf(NoPaidInvoiceEffectsError);
    expect(missing.calls).toHaveLength(1);
    expect(missing.calls[0].text).toContain('FOR UPDATE');
    const open = fakeTx([invoiceRow('OPEN')]);
    await expect(
      applyPaidInvoiceEffectsWholeOpRow(
        open.tx, 'inv-1', NOW_DATE, true, SETTINGS,
      ),
    ).rejects.toBeInstanceOf(NoPaidInvoiceEffectsError);
    expect(open.calls).toHaveLength(1);
  });

  it('PAID but every claim already won (transitioned=false): sentinel', async () => {
    // invoice, purchase probe, email top-up probe, sms top-up probe.
    const { tx, calls } = fakeTx([invoiceRow('PAID'), [], [], []]);
    await expect(
      applyPaidInvoiceEffectsWholeOpRow(tx, 'inv-1', NOW_DATE, false, SETTINGS),
    ).rejects.toBeInstanceOf(NoPaidInvoiceEffectsError);
    expect(calls).toHaveLength(4);
  });

  it('deposit-only mutation: exact bignumber HALF_UP 2dp once', async () => {
    const { tx, calls } = fakeTx([
      invoiceRow('PAID'),
      [], // purchase probe
      [], // email top-up probe
      [], // sms top-up probe
      [
        {
          tenantId: 't1',
          status: 'PAID',
          metadata: { trustedDepositAmount: 100.005 },
        },
      ],
      [{ id: 'inv-1' }], // metadata applied-flag update
      [{ id: 'grant-1' }], // held increment
    ]);
    const result = await applyPaidInvoiceEffectsWholeOpRow(
      tx, 'inv-1', NOW_DATE, true, SETTINGS,
    );
    expect(result).toMatchObject({
      purchaseApplied: null,
      extended: null,
      reactivated: false,
      emailTopUp: null,
      smsTopUp: null,
      depositApplied: 100.01,
      invoiceId: 'inv-1',
      tenantId: 't1',
      transitioned: true,
    });
    const held = calls.find((c) => c.text.includes('"PostpaidGrant"'));
    expect(held?.params[0]).toBe('100.01');
  });
});

describe('nextInvoiceNumberRow (Packet48-E)', () => {
  it('per-month advisory xact lock precedes count + candidate probe', async () => {
    const { tx, calls } = fakeTx([[], [{ count: '2' }], []]);
    await expect(
      nextInvoiceNumberRow(tx, new Date(2026, 11, 18)),
    ).resolves.toBe('INV-2612-0003');
    expect(calls[0].text).toContain('pg_advisory_xact_lock(hashtext($1))');
    expect(calls[0].params).toEqual(['billing-invoice-number:INV-2612-']);
    expect(calls[1].text).toContain('count(*)::text');
    expect(calls[2].params).toEqual(['INV-2612-0003']);
  });
});
