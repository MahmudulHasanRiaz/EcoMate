import type { PlatformTx } from '../database';
import {
  billingWritesEnabled,
  createCouponRow,
  createCouponWholeOpRow,
  deletePaymentMethodWholeOpRow,
  disableTrustedWholeOpRow,
  grantPostpaidRow,
  grantPostpaidWholeOpRow,
  moneyText,
  rejectDepositRow,
  rejectDepositWholeOpRow,
  rejectProofRow,
  rejectProofWholeOpRow,
  rejectRefundWholeOpRow,
  requestDepositWholeOpRow,
  requestRefundRow,
  requestRefundWholeOpRow,
  revokePostpaidWholeOpRow,
  runBillingWrite,
  submitProofRow,
  updateCouponRow,
  updateCouponWholeOpRow,
} from './billing.writes.drizzle';

/**
 * Fake-tx spec for the billing.writes closure (P5-A): pins exact
 * bignumber money binds, conditional-claim SQL, validation
 * order/messages, P2002-shaped errors and fail-closed identity.
 * Real-DB shape + audit rollback proof is the golden harness's job
 * (billing.writes.golden.ts, coordinator moves to test/golden).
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
const COUPON_ROW = {
  id: 'coupon-1',
  code: 'SAVE10',
  type: 'PERCENT',
  value: '10.00',
  duration: 'ONCE',
  durationMonths: null,
  planIds: [],
  maxRedemptions: null,
  redeemedCount: 0,
  expiresAt: null,
  isActive: true,
  createdAt: NOW,
  updatedAt: NOW,
};

describe('moneyText (DEC-13 bignumber, rounding once)', () => {
  it('exact 2dp text, HALF_UP once', () => {
    expect(moneyText(10)).toBe('10.00');
    expect(moneyText(123.4)).toBe('123.40');
    expect(moneyText(1.005)).toBe('1.01');
    expect(moneyText(2.675)).toBe('2.68');
    expect(moneyText(0.1 + 0.2)).toBe('0.30');
  });
  it('rejects non-finite', () => {
    expect(() => moneyText(Number.NaN)).toThrow('finite');
    expect(() => moneyText(Number.POSITIVE_INFINITY)).toThrow('finite');
  });
});

describe('billingWritesEnabled / identity', () => {
  it('fail-to-Prisma when deps absent or closure unregistered', () => {
    expect(billingWritesEnabled({})).toBe(false);
    expect(
      billingWritesEnabled({
        platformDb: {} as never,
        closureFlags: {
          snapshot: () => [{ key: 'billing.reads' }],
          isEnabled: () => true,
        } as never,
      }),
    ).toBe(false);
  });
  it('operator write without role fails closed before checkout', () => {
    const deps = {
      platformDb: { withPlatform: jest.fn() } as never,
      closureFlags: {} as never,
    };
    expect(() =>
      runBillingWrite(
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

describe('createCouponRow', () => {
  it('binds value as exact numeric text, planIds text[], enums cast', async () => {
    const { tx, calls } = fakeTx([[], [COUPON_ROW]]);
    const row = await createCouponRow(tx, {
      code: 'SAVE10',
      type: 'PERCENT',
      value: 10.005,
      duration: 'ONCE',
      durationMonths: null,
      planIds: ['p1'],
      maxRedemptions: null,
      expiresAt: null,
      isActive: true,
    });
    expect(calls[1].text).toContain('$4::numeric');
    expect(calls[1].text).toContain('$7::text[]');
    expect(calls[1].params[3]).toBe('10.01');
    expect(String(row.value)).toBe('10');
    expect(row.createdAt).toBeInstanceOf(Date);
  });
  it('23505 surfaces P2002-shaped', async () => {
    const tx = {
      query: async (text: string) => {
        if (!text.startsWith('INSERT')) return [];
        throw Object.assign(new Error('dup'), {
          code: '23505',
          constraint: 'Coupon_code_key',
        });
      },
    } as unknown as PlatformTx;
    await expect(
      createCouponRow(tx, {
        code: 'SAVE10',
        type: 'PERCENT',
        value: 10,
        duration: 'ONCE',
        durationMonths: null,
        planIds: [],
        maxRedemptions: null,
        expiresAt: null,
        isActive: true,
      }),
    ).rejects.toMatchObject({ code: 'P2002', meta: { target: 'Coupon_code_key' } });
  });
});

describe('createCouponWholeOpRow (Packet53-E)', () => {
  const data = {
    code: 'SAVE10',
    type: 'PERCENT',
    value: 10.005,
    duration: 'ONCE',
    durationMonths: null,
    planIds: [] as string[],
    maxRedemptions: null,
    expiresAt: null,
    isActive: true,
  };
  it('per-code advisory lock first, value rounded once for row+audit', async () => {
    const { tx, calls } = fakeTx([[], [], [{ ...COUPON_ROW, value: '10.01' }]]);
    const result = await createCouponWholeOpRow(tx, data, {
      preCheckExisting: true,
      conflictMessage: 'An offer with this code already exists',
    });
    expect(calls[0].text).toContain('pg_advisory_xact_lock(hashtext($1))');
    expect(calls[0].params).toEqual(['ecomate:coupon-code:SAVE10']);
    expect(calls[1].text).toContain('SELECT id FROM "Coupon"');
    // Stored bind and audit valueText are the same exact text.
    expect(calls[2].params).toContain('10.01');
    expect(result.valueText).toBe('10.01');
    expect(String(result.coupon.value)).toBe('10.01');
  });
  it('existing code under lock is the offer 409, no insert', async () => {
    const { tx, calls } = fakeTx([[], [{ id: 'coupon-old' }]]);
    await expect(
      createCouponWholeOpRow(tx, data, {
        preCheckExisting: true,
        conflictMessage: 'An offer with this code already exists',
      }),
    ).rejects.toThrow('An offer with this code already exists');
    expect(calls).toHaveLength(2);
  });
  it('value rounding to 0.00 fails closed, no insert', async () => {
    const { tx, calls } = fakeTx([[]]);
    // Raw 0.004 passes the offer raw percent check (> 0);
    // rounded 0.00 must not mint a worthless coupon.
    await expect(
      createCouponWholeOpRow(tx, { ...data, value: 0.004 }),
    ).rejects.toThrow('Coupon value must be at least 0.01');
    expect(calls).toHaveLength(1);
  });
});

describe('updateCouponRow', () => {
  it('maxRedemptions below redeemedCount is 400 before UPDATE', async () => {
    const { tx, calls } = fakeTx([[{ ...COUPON_ROW, redeemedCount: 5 }]]);
    await expect(
      updateCouponRow(tx, 'coupon-1', { maxRedemptions: 3 }),
    ).rejects.toThrow('maxRedemptions cannot be below the redeemed count');
    expect(calls).toHaveLength(1);
  });
});

describe('updateCouponWholeOpRow (Packet54-E)', () => {
  it('coupon FOR UPDATE, conditional cap guard, exact valueText for audit', async () => {
    const before = { ...COUPON_ROW, value: '10.01', redeemedCount: 2 };
    const updated = { ...before, maxRedemptions: 5, isActive: false };
    const { tx, calls } = fakeTx([[before], [updated]]);
    const result = await updateCouponWholeOpRow(tx, 'coupon-1', {
      isActive: false,
      maxRedemptions: 5,
    });
    expect(calls[0].text).toContain('FROM "Coupon"');
    expect(calls[0].text).toContain('FOR UPDATE');
    expect(calls[0].params).toEqual(['coupon-1']);
    // Cap guard repeated in the UPDATE itself, bound exact.
    expect(calls[1].text).toContain('"redeemedCount" <= $5');
    expect(calls[1].params[0]).toBe(false);
    expect(calls[1].params[1]).toBe(5);
    expect(calls[1].params[3]).toBe('coupon-1');
    expect(calls[1].params[4]).toBe(5);
    // Stored value and audit valueText are the same exact text.
    expect(result.valueText).toBe('10.01');
    expect(String(result.row.value)).toBe('10.01');
    expect(result.before.redeemedCount).toBe(2);
    expect(result.row.maxRedemptions).toBe(5);
  });
  it('cap below redeemedCount under lock is 400, no UPDATE', async () => {
    const { tx, calls } = fakeTx([[{ ...COUPON_ROW, redeemedCount: 5 }]]);
    await expect(
      updateCouponWholeOpRow(tx, 'coupon-1', { maxRedemptions: 3 }),
    ).rejects.toThrow('maxRedemptions cannot be below the redeemed count');
    expect(calls).toHaveLength(1);
    expect(calls[0].text).toContain('FOR UPDATE');
  });
  it('missing coupon is 404 under lock probe, no UPDATE', async () => {
    const { tx, calls } = fakeTx([[]]);
    await expect(
      updateCouponWholeOpRow(tx, 'coupon-x', { isActive: false }),
    ).rejects.toThrow('Coupon not found');
    expect(calls).toHaveLength(1);
    expect(calls[0].text).toContain('FOR UPDATE');
  });
});

describe('deletePaymentMethodWholeOpRow (Packet55-E)', () => {
  const METHOD = {
    id: 'm1', type: 'BKASH', name: 'bKash', isActive: true,
    visibility: 'PUBLIC', sortOrder: 1,
  };
  it('method FOR UPDATE narrowed (no secrets), counts incl deposits, delete', async () => {
    const { tx, calls } = fakeTx([
      [METHOD],
      [{ proofs: '0', payments: '0', deposits: '0' }],
      [{ id: 'm1' }],
    ]);
    const result = await deletePaymentMethodWholeOpRow(tx, 'm1');
    expect(calls[0].text).toContain('FROM "PaymentMethod"');
    expect(calls[0].text).toContain('FOR UPDATE');
    expect(calls[0].text).not.toContain('accountNumber');
    expect(calls[0].text).not.toContain('accountName');
    expect(calls[0].text).not.toContain('instructions');
    expect(calls[1].text).toContain('"PrepaidDeposit"');
    expect(calls[1].text).toContain('"PaymentProof"');
    expect(calls[1].text).toContain('"Payment"');
    expect(calls[2].text).toContain('DELETE FROM "PaymentMethod"');
    expect(result.before).toEqual(METHOD);
    expect(result.referenceCounts).toEqual({
      proofs: 0, payments: 0, deposits: 0,
    });
  });
  it('deposit-only reference is 409 (was FK P2003), no DELETE', async () => {
    const { tx, calls } = fakeTx([
      [METHOD],
      [{ proofs: '0', payments: '0', deposits: '2' }],
    ]);
    await expect(deletePaymentMethodWholeOpRow(tx, 'm1')).rejects.toThrow(
      'referenced by payment proofs, payments or deposits',
    );
    expect(calls).toHaveLength(2);
  });
  it('missing method is 404 under lock probe, no counts/delete', async () => {
    const { tx, calls } = fakeTx([[]]);
    await expect(deletePaymentMethodWholeOpRow(tx, 'm-x')).rejects.toThrow(
      'Payment method not found',
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].text).toContain('FOR UPDATE');
  });
});

describe('rejectProofRow conditional claim', () => {
  it('0-row claim is the already-reviewed 409', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          tenantId: 't1',
          invoiceId: 'inv-1',
          amount: '250.01',
          status: 'APPROVED',
        },
      ],
      [{ tenantName: 'T', ownerEmail: 'o@example.com', invoiceNumber: 'INV-1' }],
      [],
    ]);
    await expect(
      rejectProofRow(tx, 'proof-1', 'bad slip', 'op-1'),
    ).rejects.toThrow('This payment proof was already reviewed');
    expect(calls[2].text).toContain('status = $7::"PaymentProofStatus"');
    expect(calls[2].params).toContain('PENDING');
  });
});

describe('rejectProofWholeOpRow (Packet56-E)', () => {
  it('proof FOR UPDATE narrowed, exact amountText for audit, claim kept', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          tenantId: 't1',
          invoiceId: 'inv-1',
          amount: '250.005',
          status: 'PENDING',
        },
      ],
      [{ tenantName: 'T', ownerEmail: 'o@example.com', invoiceNumber: 'INV-1' }],
      [{ id: 'proof-1' }],
    ]);
    const result = await rejectProofWholeOpRow(
      tx,
      'proof-1',
      'bad slip',
      'op-1',
    );
    expect(calls[0].text).toContain('FOR UPDATE');
    expect(calls[0].text).not.toContain('transactionId');
    expect(calls[0].text).not.toContain('senderNumber');
    // Stored amount rounded once HALF_UP; audit reuses this text.
    expect(result.amountText).toBe('250.01');
    expect(result.invoiceId).toBe('inv-1');
    expect(result.invoiceNumber).toBe('INV-1');
    expect(calls[2].params).toContain('REJECTED');
  });
  it('missing proof is 404 under lock probe, no further queries', async () => {
    const { tx, calls } = fakeTx([[]]);
    await expect(
      rejectProofWholeOpRow(tx, 'proof-x', 'bad slip', 'op-1'),
    ).rejects.toThrow('Payment proof not found');
    expect(calls).toHaveLength(1);
    expect(calls[0].text).toContain('FOR UPDATE');
  });
});

describe('submitProofRow whole-op (Packet50-E)', () => {
  it('invoice FOR UPDATE, amount rounded once, amountText for audit', async () => {
    const proofRow = {
      id: 'proof-1', invoiceId: 'inv-1', tenantId: 't1', methodId: 'm1',
      amount: '250.01', transactionId: 'TXN9', senderNumber: null,
      screenshotUrl: null, note: null, status: 'PENDING', reviewedBy: null,
      reviewedAt: null, rejectionReason: null, createdAt: NOW, updatedAt: NOW,
    };
    const { tx, calls } = fakeTx([
      [{ id: 'inv-1', tenantId: 't1', status: 'OPEN', number: 'INV-1' }],
      [{ id: 'm1', isActive: true, visibility: 'PUBLIC' }],
      [],
      [proofRow],
      [{ id: 'm1', name: 'bKash', type: 'BKASH' }],
    ]);
    const result = await submitProofRow(tx, 't1', {
      invoiceId: 'inv-1', methodId: 'm1', amount: 250.005,
      transactionId: ' TXN9 ',
    });
    expect(calls[0].text).toContain('FOR UPDATE');
    // Stored bind and audit amountText are the same exact text.
    expect(calls[3].params).toContain('250.01');
    expect(result.amountText).toBe('250.01');
    expect(result.invoiceNumber).toBe('INV-1');
    expect(String(result.proof.amount)).toBe('250.01');
  });
});

describe('submitProofRow validation order', () => {
  it('foreign invoice is 400 before method checks', async () => {
    const { tx, calls } = fakeTx([
      [{ id: 'inv-1', tenantId: 'other', status: 'OPEN', number: 'INV-1' }],
    ]);
    await expect(
      submitProofRow(tx, 't1', {
        invoiceId: 'inv-1',
        methodId: 'm1',
        amount: 100,
        transactionId: 'TXN1',
      }),
    ).rejects.toThrow('The invoice does not belong to this tenant');
    expect(calls).toHaveLength(1);
  });
});

describe('rejectDepositRow', () => {
  it('decided deposit 409s before reason check (Prisma order)', async () => {
    const decided = {
      id: 'dep-1',
      tenantId: 't1',
      amount: '500.00',
      currency: 'BDT',
      methodId: null,
      transactionId: null,
      status: 'APPROVED',
      reviewedById: null,
      rejectionReason: null,
      decidedAt: NOW,
      creditNoteId: 'cn-1',
      createdAt: NOW,
      updatedAt: NOW,
    };
    const { tx } = fakeTx([[decided]]);
    await expect(rejectDepositRow(tx, 'dep-1', 'op-1', '')).rejects.toThrow(
      'This deposit has already been decided',
    );
  });
});

describe('rejectDepositWholeOpRow (Packet57-E)', () => {
  const RETURNED = {
    id: 'dep-1',
    tenantId: 't1',
    amount: '2500.01',
    currency: 'BDT',
    methodId: 'm1',
    transactionId: 'TXN-1',
    status: 'REJECTED',
    reviewedById: 'op-1',
    rejectionReason: 'no proof',
    decidedAt: NOW,
    creditNoteId: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
  it('deposit FOR UPDATE narrowed, exact amountText for audit, claim kept', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          tenantId: 't1',
          amount: '2500.005',
          currency: 'BDT',
          status: 'PENDING',
        },
      ],
      [RETURNED],
    ]);
    const result = await rejectDepositWholeOpRow(tx, 'dep-1', 'op-1', ' no proof ');
    expect(calls[0].text).toContain('FOR UPDATE');
    expect(calls[0].text).not.toContain('transactionId');
    expect(calls[0].text).not.toContain('creditNoteId');
    // Stored amount rounded once HALF_UP; audit reuses this text.
    expect(result.amountText).toBe('2500.01');
    expect(result.currency).toBe('BDT');
    expect(result.deposit.status).toBe('REJECTED');
    expect(calls[1].text).toContain('status = $7');
    expect(calls[1].params).toContain('PENDING');
    expect(calls[1].params).toContain('no proof');
  });
  it('missing 404 / pending without reason 400, no claim query', async () => {
    const missing = fakeTx([[]]);
    await expect(
      rejectDepositWholeOpRow(missing.tx, 'dep-x', 'op-1', 'no proof'),
    ).rejects.toThrow('Deposit not found');
    expect(missing.calls).toHaveLength(1);
    const pending = fakeTx([
      [{ tenantId: 't1', amount: '10.00', currency: 'BDT', status: 'PENDING' }],
    ]);
    await expect(
      rejectDepositWholeOpRow(pending.tx, 'dep-1', 'op-1', '  '),
    ).rejects.toThrow('A rejection reason is required');
    expect(pending.calls).toHaveLength(1);
  });
  it('0-row claim is the already-decided 409', async () => {
    const { tx } = fakeTx([
      [{ tenantId: 't1', amount: '10.00', currency: 'BDT', status: 'PENDING' }],
      [],
    ]);
    await expect(
      rejectDepositWholeOpRow(tx, 'dep-1', 'op-1', 'no proof'),
    ).rejects.toThrow('This deposit has already been decided');
  });
});

describe('rejectRefundWholeOpRow (Packet58-E)', () => {
  const RETURNED = {
    id: 'ref-1',
    tenantId: 't1',
    subscriptionId: 'sub-1',
    invoiceId: 'inv-1',
    amount: '250.01',
    currency: 'BDT',
    reason: 'closing',
    status: 'REJECTED',
    reviewedById: 'op-1',
    rejectionReason: 'policy',
    decidedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  };
  it('refund FOR UPDATE narrowed, exact amountText for audit, claim kept', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          tenantId: 't1',
          amount: '250.005',
          currency: 'BDT',
          status: 'PENDING',
        },
      ],
      [RETURNED],
    ]);
    const result = await rejectRefundWholeOpRow(tx, 'ref-1', 'op-1', ' policy ');
    expect(calls[0].text).toContain('FROM "RefundRequest"');
    expect(calls[0].text).toContain('FOR UPDATE');
    expect(calls[0].text).not.toContain('reason');
    expect(calls[0].text).not.toContain('subscriptionId');
    expect(calls[0].text).not.toContain('invoiceId');
    // Stored amount rounded once HALF_UP; audit reuses this text.
    expect(result.amountText).toBe('250.01');
    expect(result.currency).toBe('BDT');
    expect(result.request.status).toBe('REJECTED');
    expect(calls[1].text).toContain('status = $7');
    expect(calls[1].params).toContain('PENDING');
    expect(calls[1].params).toContain('policy');
  });
  it('decided 409 before reason / missing 404 / blank reason 400, no claim', async () => {
    const decided = fakeTx([
      [{ tenantId: 't1', amount: '10.00', currency: 'BDT', status: 'APPROVED' }],
    ]);
    await expect(
      rejectRefundWholeOpRow(decided.tx, 'ref-1', 'op-1', ''),
    ).rejects.toThrow('This refund request has already been decided');
    expect(decided.calls).toHaveLength(1);
    const missing = fakeTx([[]]);
    await expect(
      rejectRefundWholeOpRow(missing.tx, 'ref-x', 'op-1', 'policy'),
    ).rejects.toThrow('Refund request not found');
    expect(missing.calls).toHaveLength(1);
    const pending = fakeTx([
      [{ tenantId: 't1', amount: '10.00', currency: 'BDT', status: 'PENDING' }],
    ]);
    await expect(
      rejectRefundWholeOpRow(pending.tx, 'ref-1', 'op-1', '  '),
    ).rejects.toThrow('A rejection reason is required');
    expect(pending.calls).toHaveLength(1);
  });
  it('0-row claim is the already-decided 409', async () => {
    const { tx } = fakeTx([
      [{ tenantId: 't1', amount: '10.00', currency: 'BDT', status: 'PENDING' }],
      [],
    ]);
    await expect(
      rejectRefundWholeOpRow(tx, 'ref-1', 'op-1', 'policy'),
    ).rejects.toThrow('This refund request has already been decided');
  });
});

describe('requestRefundRow exact amount compare', () => {
  it('amount above invoice total (exact text) is 400, no insert', async () => {
    const { tx, calls } = fakeTx([
      [{ id: 't1' }],
      [{ tenantId: 't1', total: '100.00' }],
    ]);
    await expect(
      requestRefundRow(tx, 't1', {
        invoiceId: 'inv-1',
        amount: 100.01,
        reason: 'changed mind',
      }),
    ).rejects.toThrow('Refund amount cannot exceed the invoice total');
    expect(calls).toHaveLength(2);
  });
});

describe('requestRefundWholeOpRow (Packet51-E)', () => {
  const refundRow = {
    id: 'ref-1', tenantId: 't1', subscriptionId: 'sub-1',
    invoiceId: 'inv-1', amount: '250.01', currency: 'BDT',
    reason: 'closing', status: 'PENDING', reviewedById: null,
    rejectionReason: null, decidedAt: null, createdAt: NOW,
    updatedAt: NOW,
  };
  it('subscription+invoice FOR UPDATE, amount rounded once for row+audit', async () => {
    const { tx, calls } = fakeTx([
      [{ id: 't1' }],
      [{ id: 'sub-1' }],
      [],
      [{ tenantId: 't1', total: '1000.00' }],
      [refundRow],
    ]);
    const result = await requestRefundWholeOpRow(tx, 't1', {
      subscriptionId: 'sub-1', invoiceId: 'inv-1', amount: 250.005,
      reason: ' closing ',
    });
    expect(calls[1].text).toContain('FROM "Subscription"');
    expect(calls[1].text).toContain('FOR UPDATE');
    expect(calls[3].text).toContain('FROM "Invoice"');
    expect(calls[3].text).toContain('FOR UPDATE');
    expect(calls[1].text).not.toContain('secret');
    expect(calls[3].text).not.toContain('secret');
    // Stored bind and audit amountText are the same exact text.
    expect(calls[4].params).toContain('250.01');
    expect(result.amountText).toBe('250.01');
    expect(String(result.request.amount)).toBe('250.01');
  });
  it('pending under subscription lock is 409 before invoice/insert', async () => {
    const { tx, calls } = fakeTx([
      [{ id: 't1' }],
      [{ id: 'sub-1' }],
      [{ id: 'ref-old' }],
    ]);
    await expect(
      requestRefundWholeOpRow(tx, 't1', {
        subscriptionId: 'sub-1', invoiceId: 'inv-1', amount: 10,
        reason: 'again',
      }),
    ).rejects.toThrow('already has a pending refund request');
    expect(calls).toHaveLength(3);
  });
});

describe('requestDepositWholeOpRow (Packet52-E)', () => {
  const depositRow = {
    id: 'dep-1', tenantId: 't1', amount: '2500.01', currency: 'BDT',
    methodId: 'm1', transactionId: 'tx-1', status: 'PENDING',
    reviewedById: null, rejectionReason: null, decidedAt: null,
    creditNoteId: null, createdAt: NOW, updatedAt: NOW,
  };
  it('method FOR UPDATE, amount rounded once for row+audit, no secret cols', async () => {
    const { tx, calls } = fakeTx([
      [{ id: 't1' }],
      [{ isActive: true, visibility: 'PUBLIC' }],
      [depositRow],
    ]);
    const result = await requestDepositWholeOpRow(
      tx, 't1',
      { amount: 2500.005, methodId: 'm1', transactionId: 'tx-1' },
      2000,
    );
    expect(calls[1].text).toContain('FROM "PaymentMethod"');
    expect(calls[1].text).toContain('FOR UPDATE');
    expect(calls[1].text).not.toContain('accountNumber');
    // Stored bind and audit amountText are the same exact text.
    expect(calls[2].params).toContain('2500.01');
    expect(result.amountText).toBe('2500.01');
    expect(String(result.deposit.amount)).toBe('2500.01');
  });
  it('rounded below exact minimum fails closed, no insert', async () => {
    const { tx, calls } = fakeTx([[{ id: 't1' }]]);
    // Raw 500.004 passes a 500.003 float minimum; rounded
    // 500.00 is below it exact — must not land.
    await expect(
      requestDepositWholeOpRow(tx, 't1', { amount: 500.004 }, 500.003),
    ).rejects.toThrow('Deposit amount must be at least');
    expect(calls).toHaveLength(1);
  });
  it('inactive / ADMIN_ONLY method under lock is 400, no insert', async () => {
    for (const method of [
      { isActive: false, visibility: 'PUBLIC' },
      { isActive: true, visibility: 'ADMIN_ONLY' },
    ]) {
      const { tx, calls } = fakeTx([[{ id: 't1' }], [method]]);
      await expect(
        requestDepositWholeOpRow(
          tx, 't1', { amount: 2500, methodId: 'm1' }, 2000,
        ),
      ).rejects.toThrow('Payment method not found or inactive');
      expect(calls).toHaveLength(2);
    }
  });
});

describe('grantPostpaidWholeOpRow (Packet60-E)', () => {
  const RETURNED = {
    id: 'g1',
    tenantId: 't1',
    metric: '*',
    grantedById: 'op-0',
    reason: 'trusted',
    revokedAt: null,
    revokedById: null,
    depositHeldAmount: '900.01',
    peakMonthlyAmount: '1200.00',
    createdAt: NOW,
    updatedAt: NOW,
  };
  const PRIOR = {
    id: 'g1',
    active: false,
    depositHeldAmount: '900.005',
    peakMonthlyAmount: '1199.995',
  };
  it('reactivation: grant FOR UPDATE narrowed, COALESCE fallbacks, exact held/peak texts', async () => {
    const { tx, calls } = fakeTx([[{ id: 't1' }], [PRIOR], [RETURNED]]);
    const result = await grantPostpaidWholeOpRow(
      tx,
      't1',
      '*',
      undefined,
      undefined,
    );
    expect(calls[1].text).toContain('FROM "PostpaidGrant"');
    expect(calls[1].text).toContain('FOR UPDATE');
    expect(calls[1].text).not.toContain('reason');
    expect(calls[1].text).not.toContain('grantedById');
    expect(calls[1].text).not.toContain('revokedById');
    expect(calls[1].params).toEqual(['t1', '*']);
    // Fallbacks stay in SQL; undefined binds null, never pre-read.
    expect(calls[2].text).toContain('COALESCE($1, "grantedById")');
    expect(calls[2].text).toContain('COALESCE($2, reason)');
    expect(calls[2].text).toContain('"revokedAt" IS NOT NULL');
    expect(calls[2].params[0]).toBeNull();
    expect(calls[2].params[1]).toBeNull();
    expect(calls[2].params[3]).toBe('g1');
    // Stored amounts rounded once HALF_UP; audit reuses these texts.
    expect(result.depositHeldText).toBe('900.01');
    expect(result.peakMonthlyText).toBe('1200.00');
    expect(String(result.grant.depositHeldAmount)).toBe('900.01');
    expect(result.grant.reason).toBe('trusted');
    expect(result.reactivated).toBe(true);
  });
  it('first grant: ON CONFLICT claim, zero held/peak texts', async () => {
    const fresh = {
      ...RETURNED,
      grantedById: 'op-1',
      reason: 'vip',
      depositHeldAmount: '0.00',
      peakMonthlyAmount: '0.00',
    };
    const { tx, calls } = fakeTx([[{ id: 't1' }], [], [fresh]]);
    const result = await grantPostpaidWholeOpRow(tx, 't1', '*', 'op-1', 'vip');
    expect(calls[2].text).toContain(
      'ON CONFLICT ("tenantId", metric) DO NOTHING',
    );
    expect(result.depositHeldText).toBe('0.00');
    expect(result.peakMonthlyText).toBe('0.00');
    expect(result.reactivated).toBe(false);
    expect(result.grant.revokedAt).toBeNull();
  });
  it('active grant is 409, no write; missing tenant is NotFound first', async () => {
    const active = fakeTx([[{ id: 't1' }], [{ ...PRIOR, active: true }]]);
    await expect(
      grantPostpaidWholeOpRow(active.tx, 't1', '*', 'op-1', undefined),
    ).rejects.toThrow('already has an active postpaid grant');
    expect(active.calls).toHaveLength(2);
    const missing = fakeTx([[]]);
    await expect(
      grantPostpaidWholeOpRow(missing.tx, 't1', '*', 'op-1', undefined),
    ).rejects.toThrow('Tenant not found');
    expect(missing.calls).toHaveLength(1);
  });
  it('0-row claims are the same 409 (reactivate race + insert race)', async () => {
    const reactivated = fakeTx([[{ id: 't1' }], [PRIOR], []]);
    await expect(
      grantPostpaidWholeOpRow(reactivated.tx, 't1', '*', 'op-1', undefined),
    ).rejects.toThrow('already has an active postpaid grant');
    const inserted = fakeTx([[{ id: 't1' }], [], []]);
    await expect(
      grantPostpaidWholeOpRow(inserted.tx, 't1', '*', 'op-1', undefined),
    ).rejects.toThrow('already has an active postpaid grant');
  });
  it('row-only wrapper keeps the P5-A shape', async () => {
    const { tx } = fakeTx([[{ id: 't1' }], [PRIOR], [RETURNED]]);
    const grant = await grantPostpaidRow(tx, 't1', '*', 'op-1', 'again');
    expect(grant.id).toBe('g1');
    expect(grant.revokedAt).toBeNull();
  });
});

describe('disableTrustedWholeOpRow (Packet49-E)', () => {
  const grant = {
    id: 'g1', tenantId: 't1', metric: '*', grantedById: 'op-0',
    reason: 'trusted', revokedAt: null, revokedById: null,
    depositHeldAmount: '900.00', peakMonthlyAmount: '1200.00',
    createdAt: NOW, updatedAt: NOW,
  };
  it('conditional revoke + exact unpaid-due status in one tx', async () => {
    const revoked = { ...grant, revokedAt: NOW, revokedById: 'op-1' };
    const { tx, calls } = fakeTx([
      [grant],
      [revoked],
      [
        { metadata: { trustedDepositKind: 'initial', trustedDepositAmount: 250.005 } },
        { metadata: { trustedDepositKind: 'topup', trustedDepositAmount: 0.005 } },
        { metadata: { trustedDepositKind: 'topup', trustedDepositAmount: 500, trustedDepositAppliedAt: NOW } },
        { metadata: { trustedDepositKind: 'topup', trustedDepositAmount: -5 } },
        { metadata: { trustedDepositKind: 'topup', trustedDepositAmount: 'x' } },
      ],
    ]);
    const r = await disableTrustedWholeOpRow(tx, 't1', 'op-1');
    // Exact per-invoice HALF_UP once: 250.005->250.01, 0.005->0.01.
    expect(r.depositHeldText).toBe('900.00');
    expect(r.peakMonthlyText).toBe('1200.00');
    expect(r.status).toMatchObject({
      enabled: false, depositHeld: 900, peakMonthly: 1200,
      requiredDeposit: 1200, unpaidDepositDue: 250.02, currency: 'BDT',
      reason: 'trusted',
    });
    expect(calls[1].text).toContain('"revokedAt" IS NULL');
    expect(calls[2].params).toEqual(['t1', 'OPEN', 'initial', 'topup']);
  });
  it('already revoked is NotFound, no status query', async () => {
    const { tx, calls } = fakeTx([[{ ...grant, revokedAt: NOW }]]);
    await expect(disableTrustedWholeOpRow(tx, 't1', 'op-1')).rejects.toThrow(
      'Tenant does not have trusted postpaid enabled',
    );
    expect(calls).toHaveLength(1);
  });
});

describe('revokePostpaidWholeOpRow (Packet59-E)', () => {
  const RETURNED = {
    id: 'g1',
    tenantId: 't1',
    metric: 'orders_per_month',
    grantedById: 'op-0',
    reason: 'trusted',
    revokedAt: NOW,
    revokedById: 'op-1',
    depositHeldAmount: '900.01',
    peakMonthlyAmount: '1200.00',
    createdAt: NOW,
    updatedAt: NOW,
  };
  it('grant FOR UPDATE narrowed, exact held/peak texts for audit, claim kept', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          id: 'g1',
          active: true,
          depositHeldAmount: '900.005',
          peakMonthlyAmount: '1199.995',
        },
      ],
      [RETURNED],
    ]);
    const result = await revokePostpaidWholeOpRow(
      tx,
      't1',
      'orders_per_month',
      'op-1',
    );
    expect(calls[0].text).toContain('FROM "PostpaidGrant"');
    expect(calls[0].text).toContain('FOR UPDATE');
    expect(calls[0].text).not.toContain('reason');
    expect(calls[0].text).not.toContain('grantedById');
    expect(calls[0].text).not.toContain('revokedById');
    expect(calls[0].params).toEqual(['t1', 'orders_per_month']);
    // Stored amounts rounded once HALF_UP; audit reuses these texts.
    expect(result.depositHeldText).toBe('900.01');
    expect(result.peakMonthlyText).toBe('1200.00');
    expect(String(result.grant.depositHeldAmount)).toBe('900.01');
    expect(result.grant.revokedById).toBe('op-1');
    expect(calls[1].text).toContain('"revokedAt" IS NULL');
    expect(calls[1].params).toContain('g1');
  });
  it('missing / already revoked is NotFound, no claim query', async () => {
    const missing = fakeTx([[]]);
    await expect(
      revokePostpaidWholeOpRow(missing.tx, 't1', 'orders_per_month', 'op-1'),
    ).rejects.toThrow(
      'No active postpaid grant for "orders_per_month" on this tenant',
    );
    expect(missing.calls).toHaveLength(1);
    const revoked = fakeTx([
      [
        {
          id: 'g1',
          active: false,
          depositHeldAmount: '900.00',
          peakMonthlyAmount: '1200.00',
        },
      ],
    ]);
    await expect(
      revokePostpaidWholeOpRow(revoked.tx, 't1', 'orders_per_month', 'op-1'),
    ).rejects.toThrow(
      'No active postpaid grant for "orders_per_month" on this tenant',
    );
    expect(revoked.calls).toHaveLength(1);
  });
  it('0-row claim is the same NotFound', async () => {
    const { tx } = fakeTx([
      [
        {
          id: 'g1',
          active: true,
          depositHeldAmount: '900.00',
          peakMonthlyAmount: '1200.00',
        },
      ],
      [],
    ]);
    await expect(
      revokePostpaidWholeOpRow(tx, 't1', 'orders_per_month', 'op-1'),
    ).rejects.toThrow(
      'No active postpaid grant for "orders_per_month" on this tenant',
    );
  });
});
