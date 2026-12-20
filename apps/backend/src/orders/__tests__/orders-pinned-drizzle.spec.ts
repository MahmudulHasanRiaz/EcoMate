import {
  OrdersPinnedDrizzleRepository,
  selectOrdersPinned,
} from '../orders-pinned-drizzle.repository';
import { runWithTenant } from '../../tenancy/tenant-context';

const TENANT = '11111111-1111-4111-8111-111111111111';

function fakeDb(rows: (sql: string, params: any[]) => any[]) {
  const calls: Array<{ sql: string; params: any[]; opts: any }> = [];
  const db: any = {
    withTenant: async (tenantId: string, fn: any, opts: any) => {
      expect(tenantId).toBe(TENANT);
      return fn({
        query: async (sql: string, params: any[] = []) => {
          calls.push({ sql, params, opts });
          return rows(sql, params);
        },
      });
    },
  };
  return { db, calls };
}

describe('OrdersPinnedDrizzleRepository', () => {
  it('selectOrdersPinned requires tenant context and wiring', () => {
    expect(() => selectOrdersPinned(undefined)).toThrow();
    const { db } = fakeDb(() => []);
    const repo = new OrdersPinnedDrizzleRepository(db);
    expect(() => selectOrdersPinned(repo)).toThrow(/Tenant context/);
    const picked = runWithTenant(
      { tenantId: TENANT, slug: 't', status: 'ACTIVE' },
      () => selectOrdersPinned(repo),
    );
    expect(picked.tenantId).toBe(TENANT);
  });

  it('paymentsForJournal is tenant-predicated, money as text', async () => {
    const { db, calls } = fakeDb(() => [
      { id: 'p1', amount: '1250.50', status: 'PAID' },
    ]);
    const repo = new OrdersPinnedDrizzleRepository(db);
    const rows = await repo.paymentsForJournal(TENANT, 'order-1');
    expect(rows[0].amount).toBe('1250.50');
    expect(calls[0].sql).toContain('tenant_id = $1');
    expect(calls[0].params).toEqual([TENANT, 'order-1']);
  });

  it('systemSetting reads by tenant + key', async () => {
    const { db, calls } = fakeDb(() => [{ key: 'k', value: 'v' }]);
    const repo = new OrdersPinnedDrizzleRepository(db);
    const row = await repo.systemSetting(TENANT, 'k');
    expect(row?.value).toBe('v');
    expect(calls[0].params).toEqual([TENANT, ['k']]);
  });
});
