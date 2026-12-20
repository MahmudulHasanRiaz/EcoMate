import {
  STORE_SPEC,
  StoresPinnedDrizzleRepository,
  colsSql,
  mapSpecRow,
  selectStoresPinned,
} from '../stores-pinned-drizzle.repository';
import { runWithTenant } from '../../tenancy/tenant-context';

const TENANT = '11111111-1111-4111-8111-111111111111';

describe('StoresPinnedDrizzleRepository', () => {
  it('selectStoresPinned requires tenant context and wiring', () => {
    expect(() => selectStoresPinned(undefined)).toThrow();
    const db: any = { withTenant: async (_t: string, fn: any) => fn({ query: async () => [] }) };
    const repo = new StoresPinnedDrizzleRepository(db);
    expect(() => selectStoresPinned(repo)).toThrow(/Tenant context/);
    const picked = runWithTenant(
      { tenantId: TENANT, slug: 't', status: 'ACTIVE' },
      () => selectStoresPinned(repo),
    );
    expect(picked.tenantId).toBe(TENANT);
  });

  it('STORE_SPEC never selects credential secrets', () => {
    const sql = colsSql('s', STORE_SPEC);
    expect(sql).not.toContain('credentialsEnc');
    expect(sql).toContain('s."tenant_id" AS "tenantId"');
  });

  it('mapSpecRow maps enums/dates/json, missing -> null', () => {
    const row = mapSpecRow(
      { id: 's1', kind: 'WOOCOMMERCE', settings: { a: 1 } },
      STORE_SPEC,
    );
    expect(row.id).toBe('s1');
    expect(row.kind).toBe('WOOCOMMERCE');
    expect(row.settings).toEqual({ a: 1 });
    expect(row.name).toBeNull();
  });

  it('read/write pass tenant through withTenant', async () => {
    const seen: string[] = [];
    const db: any = {
      withTenant: async (t: string, fn: any) => {
        seen.push(t);
        return fn({ query: async () => [{ ok: 1 }] });
      },
    };
    const repo = new StoresPinnedDrizzleRepository(db);
    await repo.read(TENANT, (tx) => tx.query('SELECT 1', []));
    await repo.write(TENANT, (tx) => tx.query('SELECT 1', []));
    expect(seen).toEqual([TENANT, TENANT]);
  });
});
