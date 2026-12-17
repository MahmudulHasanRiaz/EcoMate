import type { PlatformTx } from '../database';
import {
  TrustedNotEnabledError,
  approveDepositRow,
  approveRefundRow,
  billingMoneyEnabled,
  createOpenCreditNoteRow,
  enableTrustedRow,
  monthEndTopUpRow,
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
});

describe('monthEndTopUpRow', () => {
  it('no active grant throws sentinel (rollback, null, no audit)', async () => {
    const { tx } = fakeTx([[], [{ ...GRANT, revokedAt: NOW }]]);
    await expect(monthEndTopUpRow(tx, 't1', 1200)).rejects.toBeInstanceOf(
      TrustedNotEnabledError,
    );
  });
  it('exact calc: bill 1200, held/peak 900 -> top-up 300, peak persists conditionally', async () => {
    const { tx, calls } = fakeTx([
      [], // advisory lock
      [GRANT],
      [], // sweep: no paid-unapplied
      [GRANT], // fresh grant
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
    const { tx, calls } = fakeTx([[], [GRANT], [], [GRANT], []]);
    const result = await monthEndTopUpRow(tx, 't1', 800);
    expect(result.depositTopUpDue).toBe(0);
    expect(result.totalDue).toBe(800);
    expect(calls).toHaveLength(5);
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
});
