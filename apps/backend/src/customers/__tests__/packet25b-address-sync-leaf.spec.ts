import { syncCustomerAddressesFromOrderInTx } from '../customers-drizzle.repository';
import { addressSyncCandidates } from '../customer-address.util';

/**
 * Packet25-B unit tests: SQL InTx leaf twin of
 * CustomerAddressService.syncFromOrder (orders.create
 * prerequisite, no closure key, no live caller — flag OFF).
 * Fake caller tx records SQL/params; real-DB equivalence,
 * isolation, concurrency and rollback are the packet25b
 * golden's job. PII fixtures are synthetic.
 */
const TENANT = '11111111-1111-4111-8111-111111111111';
const ADDR = {
  fullName: 'Test Person',
  phone: '+8801700000000',
  addressLine: 'House 12, Road 5',
  area: 'Mirpur',
  thana: 'Mirpur Thana',
  district: 'Dhaka',
  postalCode: '1216',
};

type Handler = (
  text: string,
  params?: readonly unknown[],
) => Record<string, unknown>[];
function makeTx(handler: Handler) {
  const calls: { text: string; params?: readonly unknown[] }[] = [];
  const tx = {
    query: jest.fn(async (text: string, params?: readonly unknown[]) => {
      calls.push({ text, params });
      return handler(text, params);
    }),
  };
  return { tx, calls };
}
/** Empty address book: no existing row, count 0, insert lands. */
const emptyBook: Handler = (text) => {
  if (text.includes('"CustomerProfile"')) return [{ id: 'cust-1' }];
  if (text.includes('pg_advisory_xact_lock')) return [];
  if (text.includes('count(*)')) return [{ n: 0 }];
  if (text.includes('INSERT INTO "CustomerAddress"')) return [{ id: 'new' }];
  return [];
};

describe('addressSyncCandidates (shared Prisma/leaf seeding)', () => {
  it('seeds BILLING from shipping when billing uncaptured', () => {
    expect(addressSyncCandidates(ADDR, null).map((c) => c.type)).toEqual([
      'SHIPPING',
      'BILLING',
    ]);
  });
  it('keeps captured billing independent; billing-only stays billing', () => {
    const both = addressSyncCandidates(ADDR, {
      ...ADDR,
      addressLine: 'Flat 9',
    });
    expect(both[1].addr.addressLine).toBe('Flat 9');
    expect(addressSyncCandidates(null, ADDR).map((c) => c.type)).toEqual([
      'BILLING',
    ]);
    expect(addressSyncCandidates({ area: 'Mirpur' }, null)).toEqual([]);
  });
});

describe('syncCustomerAddressesFromOrderInTx (packet25-B leaf)', () => {
  it('null profile is a no-op with zero queries', async () => {
    const { tx, calls } = makeTx(emptyBook);
    await expect(
      syncCustomerAddressesFromOrderInTx(tx, TENANT, {
        customerProfileId: null,
        shippingAddress: ADDR,
        billingAddress: null,
        orderId: 'o1',
      }),
    ).resolves.toBe(0);
    expect(calls).toHaveLength(0);
  });

  it('first order inserts both roles as default, tenant-bound, lock first', async () => {
    const { tx, calls } = makeTx(emptyBook);
    const created = await syncCustomerAddressesFromOrderInTx(tx, TENANT, {
      customerProfileId: 'cust-1',
      shippingAddress: ADDR,
      billingAddress: null,
      orderId: 'o1',
    });
    expect(created).toBe(2);
    // Profile tenant check, then per role:
    // advisory lock -> existing -> count -> insert.
    expect(calls).toHaveLength(9);
    expect(calls[0].text).toContain('"CustomerProfile"');
    expect(calls[0].text).toContain('cp.tenant_id = $1');
    expect(calls[1].text).toContain('pg_advisory_xact_lock');
    expect(calls[1].params).toEqual([
      `customer-address-sync:${TENANT}:cust-1:SHIPPING`,
    ]);
    expect(calls[5].params).toEqual([
      `customer-address-sync:${TENANT}:cust-1:BILLING`,
    ]);
    const inserts = calls.filter((c) => c.text.startsWith('INSERT'));
    expect(inserts).toHaveLength(2);
    for (const ins of inserts) {
      expect(ins.text).toContain('ON CONFLICT');
      expect(ins.text).toContain('DO NOTHING');
      // $1 tenant, $6 isDefault (first of role), $16 sourceOrderId.
      expect(ins.params?.[0]).toBe(TENANT);
      expect(ins.params?.[5]).toBe(true);
      expect(ins.params?.[15]).toBe('o1');
      // Identical contents per role -> identical fingerprint.
      expect(ins.params?.[4]).toBe(inserts[0].params?.[4]);
    }
    // Every read carries the explicit tenant predicate.
    for (const c of calls.filter((x) => x.text.startsWith('SELECT a.'))) {
      expect(c.text).toContain('a.tenant_id = $1');
      expect(c.params?.[0]).toBe(TENANT);
    }
  });

  it('existing fingerprint reuses: no count, no insert, created 0', async () => {
    const { tx, calls } = makeTx((text) =>
      text.includes('pg_advisory_xact_lock') ? [] : [{ id: 'addr-1' }],
    ); // profile check + existing both hit
    const created = await syncCustomerAddressesFromOrderInTx(tx, TENANT, {
      customerProfileId: 'cust-1',
      shippingAddress: ADDR,
      billingAddress: null,
      orderId: 'o2',
    });
    expect(created).toBe(0);
    expect(calls.some((c) => c.text.startsWith('INSERT'))).toBe(false);
    expect(calls.some((c) => c.text.includes('count(*)'))).toBe(false);
  });

  it('later address of a role is not default; ON CONFLICT reuse counts 0', async () => {
    const { tx, calls } = makeTx((text) => {
      if (text.includes('"CustomerProfile"')) return [{ id: 'cust-1' }];
      if (text.includes('pg_advisory_xact_lock')) return [];
      if (text.includes('count(*)')) return [{ n: 3 }];
      if (text.startsWith('INSERT')) return []; // conflict: reused
      return [];
    });
    const created = await syncCustomerAddressesFromOrderInTx(tx, TENANT, {
      customerProfileId: 'cust-1',
      shippingAddress: { ...ADDR, addressLine: 'House 99' },
      billingAddress: { ...ADDR, addressLine: 'House 99' },
      orderId: 'o3',
    });
    expect(created).toBe(0);
    for (const ins of calls.filter((c) => c.text.startsWith('INSERT'))) {
      expect(ins.params?.[5]).toBe(false);
    }
  });

  it('field fallbacks mirror Prisma create (empty/null/Bangladesh)', async () => {
    const { tx, calls } = makeTx(emptyBook);
    await syncCustomerAddressesFromOrderInTx(tx, TENANT, {
      customerProfileId: 'cust-1',
      shippingAddress: { addressLine: 'House 1' },
      billingAddress: { addressLine: 'House 1' },
      orderId: 'o4',
    });
    const ins = calls.find((c) => c.text.startsWith('INSERT'));
    // fullName, phone, addressLine, area..postalCode, country
    expect(ins?.params?.slice(6, 15)).toEqual([
      '',
      '',
      'House 1',
      null,
      null,
      null,
      null,
      null,
      'Bangladesh',
    ]);
  });

  it('profile outside this tenant P2003s before any lock/insert', async () => {
    const { tx, calls } = makeTx(() => []);
    await expect(
      syncCustomerAddressesFromOrderInTx(tx, TENANT, {
        customerProfileId: 'other-tenant-cust',
        shippingAddress: ADDR,
        billingAddress: null,
        orderId: 'o6',
      }),
    ).rejects.toMatchObject({ code: 'P2003' });
    expect(calls).toHaveLength(1);
  });

  it('FK failure surfaces P2003-mapped, as Prisma create would', async () => {
    const { tx } = makeTx((text) => {
      if (text.startsWith('INSERT')) {
        throw Object.assign(new Error('fk'), { code: '23503' });
      }
      return emptyBook(text);
    });
    await expect(
      syncCustomerAddressesFromOrderInTx(tx, TENANT, {
        customerProfileId: 'gone',
        shippingAddress: ADDR,
        billingAddress: null,
        orderId: 'o5',
      }),
    ).rejects.toMatchObject({ code: 'P2003' });
  });
});
