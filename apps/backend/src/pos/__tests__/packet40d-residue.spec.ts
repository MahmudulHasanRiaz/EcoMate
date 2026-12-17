import {
  PosDrizzleRepository,
  selectPosCustomerLookupCreate,
} from '../pos-drizzle.repository';
import { runWithTenant } from '../../tenancy/tenant-context';

/**
 * Packet40-D unit: 'pos.customer-lookup-create' (2 sites)
 * selection + SQL shape. Flag OFF / context-less = Prisma
 * (null); enabled-but-unwired throws; every query carries
 * explicit tenant_id = $1 and no secret column.
 */
const TENANT = '22222222-2222-4222-8222-222222222222';
const flags = (on: boolean) =>
  ({ isClosureEnabled: () => on }) as never;

describe('packet40-D residue selection', () => {
  it('flag OFF and context-less stay Prisma', () => {
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(
        selectPosCustomerLookupCreate(flags(false), {} as never),
      ).toBeNull();
    });
    expect(selectPosCustomerLookupCreate(flags(true), {} as never)).toBeNull();
    expect(selectPosCustomerLookupCreate(undefined, undefined)).toBeNull();
  });

  it('enabled but unwired throws instead of silent Prisma fallback', () => {
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(() => selectPosCustomerLookupCreate(flags(true), undefined)).toThrow(
        /pos\.customer-lookup-create.*not wired/,
      );
    });
  });

  it('repository SQL is parameterized with explicit tenant_id', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const database = {
      withTenant: async (
        _t: string,
        fn: (tx: unknown) => Promise<unknown>,
      ) =>
        fn({
          query: async (sql: string, params: unknown[] = []) => {
            queries.push({ sql, params });
            return [
              {
                id: 'u1',
                firstName: 'Walk',
                lastName: '',
                phoneNumber: '0171',
                betterAuthUserId: null,
              },
            ];
          },
        }),
    };
    const repo = new PosDrizzleRepository(database as never);
    const candidates = await repo.customerCandidatesByPhone(TENANT, '0171');
    expect(candidates).toHaveLength(1);
    const created = await repo.quickCreateCustomerProfile(TENANT, {
      firstName: 'Walk',
      username: 'cust_0171',
      email: '0171@shop.example.com',
      phoneNumber: '0171',
    });
    expect(created.id).toBe('u1');
    expect(queries).toHaveLength(2);
    for (const q of queries) {
      expect(q.sql).toContain('tenant_id');
      expect(q.params[0]).toBe(TENANT);
      expect(q.sql).not.toMatch(/password|secret|token/i);
    }
    expect(queries[0].sql).toContain('"phoneNumber" = $2');
    expect(queries[1].sql).toContain('INSERT INTO "User"');
    expect(queries[1].sql).toContain(`'active'::"UserStatus"`);
    expect(queries[1].params).toContain('cust_0171');
  });
});
