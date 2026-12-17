import { applyDispatchCancelInTx } from '../dispatch-cancel-drizzle.repository';
import type { DispatchCancelPlan } from '../dispatch-cancel.service';

/**
 * Packet29-A dispatch apply SQL twin (owning closure
 * 'refunds.cancel-too'): entry strings/marker semantics mirror
 * DispatchCancelService.apply; tenant+order predicates are
 * the pinned hardening. Golden proof:
 * packet29a-refunds-cancel-too.golden.spec.ts.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';

function harness() {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const tx = {
    query: jest.fn(async (text: string, params?: unknown[]) => {
      calls.push({ text, params });
      return [{ id: 'x' }];
    }),
  };
  return { tx, calls };
}
const plan = (outcomes: DispatchCancelPlan['outcomes']): DispatchCancelPlan => ({
  orderId: 'ord-1',
  dispatches: [],
  cancellable: [],
  blockedReason: null,
  outcomes,
});
const entriesOf = (calls: Array<{ text: string; params?: unknown[] }>) =>
  JSON.parse(
    calls.find((c) => c.text.includes('COALESCE(o.timeline'))?.params?.[2] as string,
  ) as Array<Record<string, unknown>>;

describe('applyDispatchCancelInTx (packet29-A)', () => {
  it('MANUAL with reference: panel marker stays pending, entry owed', async () => {
    const { tx, calls } = harness();
    await applyDispatchCancelInTx(
      tx,
      TENANT_ID,
      plan([
        {
          dispatchId: 'dsp-1',
          courier: 'steadfast',
          reference: 'SF-9',
          mode: 'MANUAL',
          response: { manual: true, warning: 'w' },
        },
      ]),
      'user-1',
    );
    const upd = calls[0];
    expect(upd.text).toContain('d.tenant_id = $1');
    expect(upd.text).toContain('d."orderId" = $3');
    expect(upd.text).toContain("d.status <> 'CANCELLED'");
    expect(upd.text).not.toContain('"panelCancelConfirmedAt" =');
    expect(upd.params?.[0]).toBe(TENANT_ID);
    expect(upd.params).toHaveLength(7); // no unused binds (golden-caught)
    expect(entriesOf(calls)[0]).toMatchObject({
      type: 'dispatch.cancelled',
      panelCancelPending: true,
      panelCancelOwedBy: 'user-1',
      courierCancelMode: 'MANUAL',
    });
  });

  it('PICKUP_FAILED MANUAL: auto-confirms, nothing owed', async () => {
    const { tx, calls } = harness();
    await applyDispatchCancelInTx(
      tx,
      TENANT_ID,
      plan([
        {
          dispatchId: 'dsp-1',
          courier: 'pathao',
          reference: 'P-1',
          mode: 'MANUAL',
          response: { pickupFailed: true, note: 'dead' },
        },
      ]),
      'user-1',
    );
    expect(calls[0].text).toContain('"panelCancelConfirmedAt" =');
    expect(calls[0].text).toContain('"panelCancelConfirmedBy" = $8');
    expect(entriesOf(calls)[0]).toMatchObject({ panelCancelPending: false });
    expect(String(entriesOf(calls)[0].note)).toContain('pickup had');
  });

  it('API outcome: courier entry; null response writes SQL NULL', async () => {
    const { tx, calls } = harness();
    await applyDispatchCancelInTx(
      tx,
      TENANT_ID,
      plan([
        {
          dispatchId: 'dsp-1',
          courier: 'carrybee',
          reference: 'CB-1',
          mode: 'API',
          response: null,
        },
      ]),
    );
    expect(calls[0].text).toContain('"courierCancelResponse" = NULL');
    expect(calls[0].text).not.toContain('"panelCancelConfirmedAt" =');
    expect(entriesOf(calls)[0]).toMatchObject({
      courierCancelMode: 'API',
      panelCancelPending: false,
      performedBy: 'system',
    });
  });

  it('empty outcomes: no statements (Prisma parity)', async () => {
    const { tx, calls } = harness();
    await applyDispatchCancelInTx(tx, TENANT_ID, plan([]), 'user-1');
    expect(calls).toHaveLength(0);
  });
});
