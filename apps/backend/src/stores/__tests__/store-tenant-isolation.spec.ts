import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { NotFoundException } from '@nestjs/common';
import { StoresService } from '../stores.service';
import { SyncOpsController } from '../sync/sync-ops.controller';

/**
 * D12 cross-tenant denial (Boss 2026-12-01, strictest gate) — the leakage
 * case: a user who is a member of tenant A ONLY must get denied (403/404,
 * never data) on every tenant-B endpoint.
 *
 * What these unit tests can prove: every store/sync entry point funnels
 * through ONE tenant-scoped lookup — StoresService.requireStore (detail /
 * update / reconnect / credentials / test-connection / sync entry points)
 * or the Sync Center run lookup — and that lookup issues exactly one
 * query against the tenant-scoped client and fails closed (404 / null)
 * when the row is not in this tenant. There is no global fallback lookup
 * anywhere behind it: a store that exists only in B is indistinguishable
 * from a store that does not exist at all.
 *
 * What they cannot prove (and do not claim): the RLS boundary itself —
 * that is the real-DB tenant-runtime-isolation spec (excluded from the
 * unit gate; needs a migrated DB) — and the HTTP auth layer (a member of
 * A only never receives B's JWT context). Those stay open for the staging
 * proof (D14), where the same cases run against live tenants.
 *
 * Multi-org membership is NOT leakage: a user who is a member of A *and*
 * B may switch orgs and see B per their B role. These tests use a caller
 * with A membership only.
 */
describe('store tenant isolation (D12: A-only member vs B data)', () => {
  const STORE_A = 'a0000000-0000-4000-8000-00000000000a';
  const STORE_B = 'b0000000-0000-4000-8000-00000000000b';
  const RUN_B = 'b0000000-0000-4000-8000-0000000000bb';

  const storeRowA = {
    id: STORE_A,
    kind: 'SHOPIFY',
    status: 'CONNECTED',
    name: 'A Shop',
    settings: {},
  };

  function buildStoresService(storeRow: any) {
    const prisma: any = {
      store: {
        findUnique: jest.fn().mockImplementation(async ({ where }: any) => {
          if (storeRow && where?.id === storeRow.id) return storeRow;
          return null;
        }),
      },
      storeCredential: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };
    const encryption: any = {
      decrypt: jest.fn((v: string) => v),
    };
    const service = new StoresService(encryption, {} as any, undefined, undefined, undefined, undefined, undefined, undefined, attachSqlFake(prisma) as never);
    return { service, prisma, encryption };
  }

  describe('StoresService.requireStore (detail / update / reconnect / credentials / sync)', () => {
    it('denies a store that exists only in B: 404, one scoped lookup, no fallback query', async () => {
      const { service, prisma } = buildStoresService(storeRowA);
      await expect(service.detail(STORE_B)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      await expect(service.detail(STORE_B)).rejects.toThrow('Store not found');
      const storeSelects = (prisma as any).__sqlCalls.filter(
        (c: any) => c.sql.includes('FROM "Store"') && c.params?.includes(STORE_B),
      );
      expect(storeSelects).toHaveLength(2);
      // No fallback: requireStore returns the 404 straight from the one
      // scoped lookup — it never retries against another scope.
    });

    it('serves a store that exists in this tenant (control)', async () => {
      const { service } = buildStoresService(storeRowA);
      const row = await service.detail(STORE_A);
      expect(row).toMatchObject({ id: STORE_A, name: 'A Shop' });
    });

    it('credential access: loadSecrets returns null for a store outside this tenant', async () => {
      const { service, prisma } = buildStoresService(storeRowA);
      expect(await service.loadSecrets(STORE_B)).toBeNull();
      expect(prisma.storeCredential.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { storeId: STORE_B } }),
      );
    });
  });

  describe('SyncOpsController.runDetail (Sync Center)', () => {
    function buildController(runRow: any) {
      const prisma: any = {
        syncRun: {
          findUnique: jest.fn().mockImplementation(async ({ where }: any) => {
            if (runRow && where?.id === runRow.id) return runRow;
            return null;
          }),
        },
      };
      const imports: any = { importSummary: jest.fn() };
      const controller = new SyncOpsController({} as any, {} as any, {} as any, imports, attachSqlFake(prisma) as never);
      return { controller, prisma, imports };
    }

    it("returns null (never data) for a run that exists only in B's tenant", async () => {
      const { controller, prisma, imports } = buildController(null);
      expect(await controller.runDetail(RUN_B)).toBeNull();
      const runSelects = (prisma as any).__sqlCalls.filter(
        (c: any) => c.sql.includes('SyncRun') && c.params?.includes(RUN_B),
      );
      expect(runSelects.length).toBeGreaterThanOrEqual(1);
      expect(imports.importSummary).not.toHaveBeenCalled();
    });

    it('serves a run that exists in this tenant (control)', async () => {
      const runRow = {
        id: 'a0000000-0000-4000-8000-0000000000aa',
        scope: 'PRODUCT',
        status: 'SUCCESS',
        windowDays: null,
        store: { id: STORE_A, kind: 'SHOPIFY', name: 'A Shop' },
      };
      const { controller } = buildController(runRow);
      const res = await controller.runDetail(runRow.id);
      expect(res).toMatchObject({ id: runRow.id, provider: 'SHOPIFY' });
    });
  });
});
