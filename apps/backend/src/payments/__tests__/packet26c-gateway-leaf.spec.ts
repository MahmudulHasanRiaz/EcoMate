import {
  assertEligibleAssetAccountInTx,
  assertGatewayUsableOnSurfaceInTx,
  findConfiguredGatewayInTx,
  normalizeAccountIdInTx,
  requireConfiguredGatewayInTx,
  resolveConfiguredGatewayCodeInTx,
  resolveGatewayAccountIdInTx,
  resolvePaymentAccountIdInTx,
  type PaymentAccountTx,
} from '../payment-account-drizzle';

/**
 * Packet26-C unit proof (DB-free): gateway/asset InTx leaf
 * branching, exact Prisma-twin messages, tenant predicate +
 * bound params on every query. Real-DB equivalence is the
 * packet26c golden.
 */
const T = 'tenant-1';

function fakeTx(responses: Record<string, unknown>[][]) {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const tx: PaymentAccountTx = {
    query: async (sql, params) => {
      calls.push({ sql, params });
      return responses.shift() ?? [];
    },
  };
  return { tx, calls };
}

const GW = {
  id: 'gw1',
  code: 'bkash',
  name: 'bKash',
  enabled: true,
  type: 'manual',
  accountId: 'acc1',
  showOnStorefront: true,
  showOnAdmin: true,
  showOnPos: false,
};

describe('packet26c gateway InTx leaf', () => {
  it('find: tenant-predicated exact code, shape preserved; miss = null', async () => {
    const { tx, calls } = fakeTx([[GW], []]);
    await expect(findConfiguredGatewayInTx(tx, T, 'bkash')).resolves.toEqual(GW);
    await expect(findConfiguredGatewayInTx(tx, T, 'nope')).resolves.toBeNull();
    expect(calls[0].sql).toContain('tenant_id = $1');
    expect(calls[0].sql).toContain('g.code = $2');
    expect(calls[0].params).toEqual([T, 'bkash']);
  });

  it('require: blank + unknown are the Prisma 400s, no query on blank', async () => {
    const { tx, calls } = fakeTx([[]]);
    await expect(requireConfiguredGatewayInTx(tx, T, '  ')).rejects.toThrow(
      'Payment gateway is required',
    );
    expect(calls).toHaveLength(0);
    await expect(requireConfiguredGatewayInTx(tx, T, 'xyz')).rejects.toThrow(
      'Unknown payment gateway "xyz". Configure it in Settings → Payment Gateways.',
    );
  });

  it('asset: eligible returns account; missing 404; ineligible 400', async () => {
    const ok = { id: 'a1', code: 'cash', name: 'Cash', type: 'asset', isGroup: false, isActive: true };
    const { tx, calls } = fakeTx([[ok], [], [{ ...ok, isGroup: true }]]);
    await expect(assertEligibleAssetAccountInTx(tx, T, 'a1')).resolves.toEqual(ok);
    expect(calls[0].sql).toContain('tenant_id = $1');
    await expect(assertEligibleAssetAccountInTx(tx, T, 'gone')).rejects.toThrow(
      'Account gone not found',
    );
    await expect(assertEligibleAssetAccountInTx(tx, T, 'a1')).rejects.toThrow(
      'Account "Cash" is not an active, non-group Asset account (Cash/Bank)',
    );
  });

  it('resolvePaymentAccountId: supplied wins after validation; else gateway mapping', async () => {
    const ok = { id: 'a9', code: 'bank', name: 'Bank', type: 'asset', isGroup: false, isActive: true };
    const { tx, calls } = fakeTx([[ok]]);
    await expect(
      resolvePaymentAccountIdInTx(tx, T, { accountId: 'a9', gatewayAccountId: 'acc1' }),
    ).resolves.toBe('a9');
    await expect(
      resolvePaymentAccountIdInTx(tx, T, { gatewayAccountId: 'acc1' }),
    ).resolves.toBe('acc1');
    await expect(resolvePaymentAccountIdInTx(tx, T, {})).resolves.toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('normalize: undefined/null/empty/non-string without touching DB', async () => {
    const { tx, calls } = fakeTx([]);
    await expect(normalizeAccountIdInTx(tx, T, undefined)).resolves.toBeUndefined();
    await expect(normalizeAccountIdInTx(tx, T, null)).resolves.toBeNull();
    await expect(normalizeAccountIdInTx(tx, T, '')).resolves.toBeNull();
    await expect(normalizeAccountIdInTx(tx, T, 42)).rejects.toThrow(
      'Account must be an account id',
    );
    expect(calls).toHaveLength(0);
  });

  it('resolveCode: exact, then CI, then normalized name, then COD alias, else null', async () => {
    const all = [
      { code: 'cod', name: 'Cash on Delivery', type: 'cash', paymentOptionType: 'CASH_ON_DELIVERY' },
      { code: 'bkash', name: 'bKash', type: 'manual', paymentOptionType: 'PARTIAL' },
    ];
    let f = fakeTx([[GW]]);
    await expect(resolveConfiguredGatewayCodeInTx(f.tx, T, ' bkash ')).resolves.toBe('bkash');
    f = fakeTx([[], [{ code: 'bkash' }]]);
    await expect(resolveConfiguredGatewayCodeInTx(f.tx, T, 'BKASH')).resolves.toBe('bkash');
    expect(f.calls[1].sql).toContain('lower(g.code) = lower($2)');
    f = fakeTx([[], [], all]);
    await expect(resolveConfiguredGatewayCodeInTx(f.tx, T, 'b-kash!')).resolves.toBe('bkash');
    f = fakeTx([[], [], all]);
    await expect(resolveConfiguredGatewayCodeInTx(f.tx, T, 'CASH_ON_DELIVERY')).resolves.toBe('cod');
    f = fakeTx([[], [], all]);
    await expect(resolveConfiguredGatewayCodeInTx(f.tx, T, 'unknown')).resolves.toBeNull();
    f = fakeTx([]);
    await expect(resolveConfiguredGatewayCodeInTx(f.tx, T, '   ')).resolves.toBeNull();
    expect(f.calls).toHaveLength(0);
    for (const c of f.calls) expect(c.sql).toContain('tenant_id = $1');
  });

  it('resolveGatewayAccountId: exact, CI legacy, empty code, miss', async () => {
    let f = fakeTx([[GW]]);
    await expect(resolveGatewayAccountIdInTx(f.tx, T, 'bkash')).resolves.toBe('acc1');
    f = fakeTx([[], [{ accountId: 'acc2' }]]);
    await expect(resolveGatewayAccountIdInTx(f.tx, T, 'BKASH')).resolves.toBe('acc2');
    f = fakeTx([[]]);
    await expect(resolveGatewayAccountIdInTx(f.tx, T, '')).resolves.toBeNull();
    expect(f.calls).toHaveLength(1);
    f = fakeTx([[], []]);
    await expect(resolveGatewayAccountIdInTx(f.tx, T, 'nope')).resolves.toBeNull();
  });

  it('surface: unknown passes, disabled 400, hidden-on-pos 400, visible passes', async () => {
    let f = fakeTx([[], []]);
    await expect(assertGatewayUsableOnSurfaceInTx(f.tx, T, 'legacy', 'pos')).resolves.toBeUndefined();
    f = fakeTx([[{ ...GW, enabled: false }]]);
    await expect(assertGatewayUsableOnSurfaceInTx(f.tx, T, 'bkash', 'admin')).rejects.toThrow(
      'Payment gateway "bKash" is disabled.',
    );
    f = fakeTx([[GW]]);
    await expect(assertGatewayUsableOnSurfaceInTx(f.tx, T, 'bkash', 'pos')).rejects.toThrow(
      'Payment gateway "bKash" is not available on POS.',
    );
    f = fakeTx([[GW]]);
    await expect(assertGatewayUsableOnSurfaceInTx(f.tx, T, 'bkash', 'admin')).resolves.toBeUndefined();
  });
});
