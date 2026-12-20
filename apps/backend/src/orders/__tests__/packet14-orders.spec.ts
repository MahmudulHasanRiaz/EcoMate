import { Decimal } from '../../database/shared-types';
import { OrdersDrizzleRepository } from '../orders-drizzle.repository';
const T = '11111111-1111-4111-8111-111111111111';
describe('packet14 orders reads', () => {
  it('userEmails/NamesByIds: tenant-scoped exact selects', async () => {
    const query = jest.fn(async () => [{ id: 'u1', email: 'a@x', firstName: 'A', lastName: 'B' }]);
    const withTenant = jest.fn(async (_id: string, fn: any, _o?: unknown) => fn({ query }));
    const r = new OrdersDrizzleRepository({ withTenant } as never);
    await expect(r.userEmailsByIds(T, ['u1'])).resolves.toEqual([{ id: 'u1', email: 'a@x' }]);
    await expect(r.userNamesByIds(T, ['u1'])).resolves.toEqual([{ id: 'u1', firstName: 'A', lastName: 'B' }]);
    for (const [sql, params] of query.mock.calls as any[]) {
      expect(sql).toContain('tenant_id = $1'); expect(params).toEqual([T, ['u1']]);
    }
  });
  it('findOneDetail: null after id+displayId miss, both tenant-scoped', async () => {
    const query = jest.fn(async () => []);
    const withTenant = jest.fn(async (_id: string, fn: any, _o?: unknown) => fn({ query }));
    const r = new OrdersDrizzleRepository({ withTenant } as never);
    await expect(r.findOneDetail(T, 'ORD-9')).resolves.toBeNull();
    expect(query).toHaveBeenCalledTimes(2);
    expect((query.mock.calls[0] as any[])[0]).toContain('o.id = $2');
    expect((query.mock.calls[1] as any[])[0]).toContain('o."displayId" = $2');
    for (const [sql] of query.mock.calls as any[]) {
      expect(sql).toContain('tenant_id = $1');
      expect(sql).toContain('"total"::text');
    }
  });
  it('Decimal exactness contract: string -> Prisma.Decimal, never float', () => {
    expect(new Decimal('1234.50').toString()).toBe('1234.5');
    expect(JSON.stringify({ total: new Decimal('0.10') })).toBe('{"total":"0.1"}');
  });
});
