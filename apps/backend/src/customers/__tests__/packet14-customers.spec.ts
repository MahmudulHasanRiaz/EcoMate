import { CustomersDrizzleRepository, mapCustomerAddressRow } from '../customers-drizzle.repository';

/** Packet14 customers expansion: SQL shape + mapping (fakes).
 * Real-DB proof: test/golden/packet14c-orders-customers-employees. */
const T = '11111111-1111-4111-8111-111111111111';
function repo(rows: unknown[][]) {
  const query = jest.fn(async () => rows.shift() ?? []);
  const withTenant = jest.fn(async (_id: string, fn: any, _o?: unknown) => fn({ query }));
  return { r: new CustomersDrizzleRepository({ withTenant } as never), query, withTenant };
}
describe('packet14 customers reads', () => {
  it('linkedPhoneParts: tenant-scoped, exact selects/order', async () => {
    const { r, query, withTenant } = repo([[{ phone: '+8801' }], [{ phone: '+8801', source: 'primary' }]]);
    await expect(r.linkedPhoneParts(T, 'c1')).resolves.toEqual({
      profilePhone: '+8801', rows: [{ phone: '+8801', source: 'primary' }],
    });
    expect(withTenant).toHaveBeenCalledWith(T, expect.any(Function), { accessMode: 'read-only', operationClass: 'read' });
    for (const [sql, params] of query.mock.calls as any[]) {
      expect(sql).toContain('tenant_id = $1'); expect(params[0]).toBe(T);
    }
    expect((query.mock.calls[1] as any[])[0]).toContain('ORDER BY source ASC, "createdAt" ASC, id ASC');
  });
  it('blockedPhones/Ips: live predicate only, now bound', async () => {
    const now = new Date('2026-12-17T00:00:00Z');
    const a = repo([[{ id: 'b1', phone: '+8801' }]]);
    await a.r.blockedPhones(T, ['+8801'], now);
    const [sql, params] = a.query.mock.calls[0] as any[];
    expect(sql).toContain('"isActive" = true'); expect(sql).toContain('whitelisted = false');
    expect(sql).toContain('"expiresAt" >'); expect(params).toEqual([T, ['+8801'], now.toISOString()]);
    const b = repo([[{ id: 'b2', ip: '1.2.3.4', reason: null }]]);
    await expect(b.r.blockedIps(T, ['1.2.3.4'], now)).resolves.toEqual([{ id: 'b2', ip: '1.2.3.4', reason: null }]);
  });
  it('orderIpRows: no money columns, take 200, Date mapped', async () => {
    const { r, query } = repo([[{ ipAddress: '1.1.1.1', createdAt: '2026-12-01T00:00:00Z', displayId: 'ORD-1' }]]);
    const rows = await r.orderIpRows(T, 'c1');
    expect(rows[0].createdAt).toBeInstanceOf(Date);
    const sql = (query.mock.calls[0] as any[])[0];
    expect(sql).not.toContain('total'); expect(sql).toContain('LIMIT 200');
    expect(sql).toContain('"trashedAt" IS NULL');
  });
  it('customerAddresses: full Prisma shape/key order', async () => {
    const raw = { tenantId: T, id: 'a1', customerProfileId: 'c1', type: 'SHIPPING', label: null, isDefault: true, fullName: 'A', phone: '01', addressLine: 'Road', area: null, thana: null, district: 'Dhaka', division: null, postalCode: null, country: 'Bangladesh', normalizedHash: null, sourceOrderId: null, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' };
    expect(Object.keys(mapCustomerAddressRow(raw))).toEqual(Object.keys(raw));
    const { r, query } = repo([[raw]]);
    await r.customerAddresses(T, 'c1');
    expect((query.mock.calls[0] as any[])[0]).toContain('ORDER BY type ASC, "isDefault" DESC, "createdAt" ASC, id ASC');
  });
  it('counts/statuses/suspended/resolve/summary: tenant + exact params', async () => {
    const c = repo([[{ total: '3' }]]);
    await expect(c.r.orderCountByStatuses(T, 'c1', ['s1'])).resolves.toBe(3);
    expect((c.query.mock.calls[0] as any[])[1]).toEqual([T, 'c1', 'SALE', ['s1']]);
    const s = repo([[]]);
    await expect(s.r.suspendedUserByPhone(T, '+8801')).resolves.toBeNull();
    expect((s.query.mock.calls[0] as any[])[0]).toContain('status = $3::"UserStatus"');
    const u = repo([[{ id: 'c1', firstName: 'A', lastName: 'B', phoneNumber: '+8801', betterAuthUserId: null }]]);
    await expect(u.r.summaryUser(T, { variants: ['+8801', '01'] })).resolves.toMatchObject({ id: 'c1' });
    expect((u.query.mock.calls[0] as any[])[0]).not.toContain('email');
  });
});
