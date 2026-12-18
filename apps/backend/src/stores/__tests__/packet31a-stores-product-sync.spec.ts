import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import {
  StoresProductSyncDrizzleRepository,
  storesProductImport,
  storesProductSync,
} from '../stores-product-sync-drizzle.repository';

/**
 * Packet31-A dual-path unit tests (proposed keys
 * 'stores.product-sync' / 'stores.product-import', flag OFF
 * default). Golden embedded-PG proof:
 * packet31a-stores-product-sync.golden.spec.ts (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const KEYS = ['stores.product-sync', 'stores.product-import'];
const REGISTRY = Object.fromEntries(
  KEYS.map((k) => [
    k,
    { owner: 'drizzle-migration', description: 't', expiry: 't' },
  ]),
);
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: KEYS.join(','),
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

describe('packet31-A selectors', () => {
  it('flag OFF -> null (Prisma path), both closures', async () => {
    const repo = new StoresProductSyncDrizzleRepository({
      withTenant: jest.fn(),
    } as never);
    await inTenant(async () => {
      expect(storesProductSync(flags(false), repo)).toBeNull();
      expect(storesProductImport(flags(false), repo)).toBeNull();
    });
  });

  it('no tenant context -> null even flag ON', () => {
    const repo = new StoresProductSyncDrizzleRepository({
      withTenant: jest.fn(),
    } as never);
    expect(storesProductSync(flags(true), repo)).toBeNull();
    expect(storesProductImport(flags(true), repo)).toBeNull();
  });

  it('enabled but unwired -> throws (never silent Prisma)', async () => {
    await inTenant(async () => {
      expect(() => storesProductSync(flags(true), undefined)).toThrow(
        /not\s+wired/,
      );
      expect(() => storesProductImport(flags(true), undefined)).toThrow(
        /not\s+wired/,
      );
    });
  });

  it('enabled + wired + tenant -> repository + tenantId', async () => {
    const repo = new StoresProductSyncDrizzleRepository({
      withTenant: jest.fn(),
    } as never);
    await inTenant(async () => {
      expect(storesProductSync(flags(true), repo)).toEqual({
        repository: repo,
        tenantId: TENANT_ID,
      });
      expect(storesProductImport(flags(true), repo)).toEqual({
        repository: repo,
        tenantId: TENANT_ID,
      });
    });
  });
});

describe('packet31-A repository SQL discipline', () => {
  const source = readFileSync(
    join(__dirname, '..', 'stores-product-sync-drizzle.repository.ts'),
    'utf8',
  ).replace(/\/\*[\s\S]*?\*\//g, '');

  it('no sql.raw / db.query / new Pool / credential columns', () => {
    expect(source).not.toMatch(/sql\.raw/);
    expect(source).not.toMatch(/db\.query/);
    expect(source).not.toMatch(/new Pool/);
    expect(source).not.toMatch(/StoreCredential/);
    expect(source).not.toMatch(/secret|token|password/i);
  });

  it('every INSERT/UPDATE alias uses AS', () => {
    const bare = source.match(/INSERT INTO "[A-Za-z]+" [a-z] \(/g);
    expect(bare).toBeNull();
  });

  it('tenant predicate on mapping/field-state legs', () => {
    expect(source).toMatch(/WHERE tenant_id = \$1 AND "storeId" = \$2 AND "productId" = \$3/);
    expect(source).toMatch(/ON CONFLICT \("storeId", "productId", field\)/);
  });
});
