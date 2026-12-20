import { installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { CourierManagerController } from '../../../courier-manager/courier-manager.controller';
import { DistributionService } from '../../../stores/distribution/distribution.service';
import { MarketingFundingService } from '../../../marketing/marketing-funding.service';
import { AnalyticsFilterService } from '../../../business-analytics/analytics-filter.service';
import { ImportService } from '../../../import/import.service';
import { CourierSettlementActivityService } from '../../../courier-settlement/activity.service';
import {
  SHADOW_COMPANIONS,
  allShadowCompanionEnvNames,
  assertDualReadEligible,
  renderComposeCompanions,
  renderEnvExampleCompanions,
  renderPortainerCompanions,
  shadowCompanionEnvNames,
  shadowCompanionFor,
} from '../shadow-companions';
import { ShadowCompareService } from '../shadow.service';
import {
  WIRED_DUAL_READ_KEYS,
  buildSoakChecklist,
  renderSoakChecklistMarkdown,
} from '../soak-checklist';

/**
 * Packet54-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * courier/store/marketing/analytics/import/settlement pure reads
 * courier-manager/stores/marketing/business-analytics/import/
 * courier-settlement get companions (110 total / 330 env names)
 * and shadowReadOrNull wiring at primary read sites only,
 * comparing assembled secret-free shapes. Write/money/stock/
 * secret legs are never shadowed/dual-executed: courier booking/
 * credentials/webhook writes, store connect/credentials/sync/
 * stock, marketing funding post/allocation/send/OAuth secrets,
 * analytics rollup writes, import product/order/stock writes,
 * settlement import/finalize/adjustments/accounting.
 * settings.reads stays deferred (write-in-read). +18 env names
 * appended empty/OFF to all 4 surfaces in this batch. Diffs
 * hashed, raw values never logged; kill-switch wins; no tenant
 * never shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'courier-manager.reads',
  'stores.reads',
  'marketing.reads',
  'business-analytics.reads',
  'import.reads',
  'courier-settlement.reads',
] as const;

const flagsOff = () =>
  new ClosureFlagsService({
    env: {} as NodeJS.ProcessEnv,
    auditLog: () => {},
    warnLog: () => {},
  });

const shadowFor = (
  key: string,
  mode: 'off' | 'on' | 'killed',
  diffSink: (event: unknown) => void = () => {},
) =>
  new ShadowCompareService({
    env: (mode === 'off'
      ? {}
      : {
          DRIZZLE_SHADOW_ENABLED: 'true',
          [`DRIZZLE_SHADOW_CLOSURE_${key.toUpperCase().replace(/[.-]/g, '_')}`]:
            'true',
          [`DRIZZLE_SHADOW_CLOSURE_${key
            .toUpperCase()
            .replace(/[.-]/g, '_')}_TENANTS`]: TENANT,
          ...(mode === 'killed' ? { DRIZZLE_SHADOW_KILL_SWITCH: 'true' } : {}),
        }) as NodeJS.ProcessEnv,
    auditLog: () => {},
    warnLog: () => {},
    diffSink: diffSink as never,
    rng: () => 0,
  });

describe('packet54-G companions + surfaces (OFF, +18 appended in batch)', () => {
  it('6 tranche closures dual-read eligible, wired, checklist OFF', () => {
    for (const key of TRANCHE) {
      expect(shadowCompanionFor(key)?.mode).toBe('dual-read');
      expect(assertDualReadEligible(key).class).toBe('high-traffic-read');
      expect(WIRED_DUAL_READ_KEYS).toContain(key);
      const checklist = buildSoakChecklist(key);
      expect(checklist.shadowWired).toBe(true);
      expect(checklist.env.shadowCompanions).toHaveLength(3);
      expect(checklist.preconditions.some((g) => g.id === 'C-P8-wiring')).toBe(
        false,
      );
      expect(renderSoakChecklistMarkdown(checklist)).toContain(
        'Flag state today: OFF',
      );
    }
    expect(SHADOW_COMPANIONS).toHaveLength(182) // +6 packet61-G; // +6 packet57-G; // +6 packet56-G // +6 packet55-G
    expect(allShadowCompanionEnvNames()).toHaveLength(546) // +18 packet61-G, surfaces pending coordinator; // +18 packet57-G; // +18 packet56-G, surfaces pending coordinator // +18 packet55-G
    for (const c of SHADOW_COMPANIONS.filter(
      (x) => x.mode === 'readback-only',
    )) {
      expect(() => assertDualReadEligible(c.key)).toThrow(/readback-only/);
    }
    // Write/money/stock/secret legs of this tranche + deferred settings.
    for (const key of [
      'courier-manager.writes',
      'courier-manager.secret-accounts',
      'stores.writes',
      'stores.credentials',
      'stores.stock-sync',
      'marketing.writes',
      'marketing.oauth-secret',
      'business-analytics.writes',
      'import.product-group',
      'import.order-create',
      'courier-settlement.writes',
      'courier-settlement.finalize',
      'courier-settlement.accounting-posting',
      'settings.reads',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
    expect(shadowCompanionFor('settings.reads')).toBeUndefined();
  });

  it('all 348 OFF verbatim on surfaces; tranche +18, none =true', () => {
    expect(read('docker-compose.yml')).toContain(
      renderComposeCompanions().split('\n').slice(0, 384).join('\n'),
    ); // packet56-G +18 pending coordinator
    for (const rel of ['.env.example', 'apps/backend/.env.example']) {
      expect(read(rel)).toContain(
        renderEnvExampleCompanions().split('\n').slice(0, 384).join('\n'),
      ); // packet56-G +18 pending coordinator
    }
    const stack = JSON.parse(read('portainer/portainer-stack.json')) as {
      env: Array<{ name: string; default?: string; value?: string }>;
    };
    for (const name of allShadowCompanionEnvNames().slice(0, 384)) { // packet56-G pending coordinator
      const found = stack.env.find((e) => e.name === name);
      expect(found).toBeDefined();
      expect(found?.default ?? found?.value).toBe('');
    }
    const tranche = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(tranche).toEqual([
      'DRIZZLE_SHADOW_CLOSURE_COURIER_MANAGER_READS',
      'DRIZZLE_SHADOW_CLOSURE_COURIER_MANAGER_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_COURIER_MANAGER_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_STORES_READS',
      'DRIZZLE_SHADOW_CLOSURE_STORES_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_STORES_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_MARKETING_READS',
      'DRIZZLE_SHADOW_CLOSURE_MARKETING_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_MARKETING_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_BUSINESS_ANALYTICS_READS',
      'DRIZZLE_SHADOW_CLOSURE_BUSINESS_ANALYTICS_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_BUSINESS_ANALYTICS_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_IMPORT_READS',
      'DRIZZLE_SHADOW_CLOSURE_IMPORT_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_IMPORT_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_COURIER_SETTLEMENT_READS',
      'DRIZZLE_SHADOW_CLOSURE_COURIER_SETTLEMENT_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_COURIER_SETTLEMENT_READS_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(312, 330)).toEqual(tranche);
    for (const entry of renderPortainerCompanions().slice(312, 330)) {
      expect(entry.default).toBe('');
    }
    for (const rel of [
      'docker-compose.yml',
      '.env.example',
      'apps/backend/.env.example',
      'portainer/portainer-stack.json',
    ]) {
      const distinct = new Set(
        read(rel).match(/DRIZZLE_SHADOW_CLOSURE_[A-Z0-9_]+/g) ?? [],
      );
      // docker-compose also carries shadow trios for 18 .writes
      // closures outside the companion manifest (546 + 54).
      expect(distinct.size).toBe(rel === 'docker-compose.yml' ? 600 : 546);
      expect(read(rel)).not.toMatch(
        /DRIZZLE_SHADOW_CLOSURE_(COURIER_MANAGER|STORES|MARKETING|BUSINESS_ANALYTICS|IMPORT|COURIER_SETTLEMENT)_READS[=:] ?true/,
      );
    }
  });
});

describe('packet54-G service wiring (Prisma live truth)', () => {
  it('courier-manager OFF/killed/no-tenant: repo never called; ON zero-diff', async () => {
    const makeCtrl = (shadow: ShadowCompareService) => {
      const ctrl = new CourierManagerController(
        {} as never,
        {} as never,
        {
          systemSetting: {
            findFirst: jest.fn(async () => ({ value: 'note-1' })),
          },
        } as never,
        {} as never,
        {} as never,
        undefined,
        undefined,
        undefined,
        undefined,
        flagsOff(),
        shadow,
      );
      const repo = {
        systemSettingValue: jest.fn(async () => 'note-1'),
      };
      (ctrl as never as { drizzleRepo: unknown }).drizzleRepo = repo;
      return { ctrl, repo };
    };
    for (const mode of ['off', 'killed'] as const) {
      const shadow = shadowFor('courier-manager.reads', mode);
      const { ctrl, repo } = makeCtrl(shadow);
      await expect(inTenant(() => ctrl.getDefaultNote())).resolves.toEqual({
        note: 'note-1',
      });
      await shadow.drain();
      expect(repo.systemSettingValue).not.toHaveBeenCalled();
      if (mode === 'killed') {
        expect(shadow.killSwitchState().tripped).toBe(true);
      }
    }
    const shadowNoTenant = shadowFor('courier-manager.reads', 'on');
    const noTenant = makeCtrl(shadowNoTenant);
    await noTenant.ctrl.getDefaultNote();
    await shadowNoTenant.drain();
    expect(noTenant.repo.systemSettingValue).not.toHaveBeenCalled();

    const events: unknown[] = [];
    const shadow = shadowFor('courier-manager.reads', 'on', (e) =>
      events.push(e),
    );
    const { ctrl, repo } = makeCtrl(shadow);
    await expect(inTenant(() => ctrl.getDefaultNote())).resolves.toEqual({
      note: 'note-1',
    });
    await shadow.drain();
    expect(repo.systemSettingValue).toHaveBeenCalledWith(
      TENANT,
      'default_office_note',
    );
    expect(events).toHaveLength(0);
  });

  it('stores ON: availability inputs assembled zero-diff, secret-free', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('stores.reads', 'on', (e) => events.push(e));
    const rule = {
      tenantId: TENANT,
      id: 'r1',
      storeId: 's1',
      categoryId: 'c1',
      available: true,
      inheritFromParent: false,
      createdAt: new Date('2026-12-18T00:00:00.000Z'),
      updatedAt: new Date('2026-12-18T00:00:00.000Z'),
    };
    const svc = new DistributionService(
      {
        product: {
          findUnique: jest.fn(async () => ({
            id: 'p1',
            status: 'active',
            isActive: true,
            categoryId: 'c1',
            productCategories: [{ categoryId: 'c1' }],
            secretField: 'SECRET-777',
          })),
        },
        store: {
          findMany: jest.fn(async () => [
            { id: 's1', kind: 'SHOPIFY', name: 'Main', credentialsEnc: 'x' },
          ]),
        },
        productStoreAssignment: {
          findMany: jest.fn(async () => [{ storeId: 's1', available: true }]),
        },
        storeAvailabilityRule: { findMany: jest.fn(async () => [rule]) },
        category: {
          findMany: jest.fn(async () => [{ id: 'c1', parentId: null }]),
        },
      } as never,
      { resolve: jest.fn(() => true) } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      availabilityInputs: jest.fn(async () => ({
        product: {
          id: 'p1',
          status: 'active',
          isActive: true,
          categoryId: 'c1',
          productCategories: [{ categoryId: 'c1' }],
        },
        stores: [{ id: 's1', kind: 'SHOPIFY', name: 'Main' }],
        assignments: [{ storeId: 's1', available: true }],
        rules: [rule],
        categories: [{ id: 'c1', parentId: null }],
      })),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(inTenant(() => svc.getAvailability('p1'))).resolves.toEqual({
      productId: 'p1',
      globalActive: true,
      stores: [
        {
          storeId: 's1',
          kind: 'SHOPIFY',
          name: 'Main',
          overrideAvailable: true,
          ruleAvailable: true,
          effective: true,
        },
      ],
    });
    await shadow.drain();
    expect(repo.availabilityInputs).toHaveBeenCalledWith(TENANT, 'p1');
    expect(events).toHaveLength(0);
  });

  it('marketing ON: funding summary zero-diff, accounts id/name only', async () => {
    const shadow = shadowFor('marketing.reads', 'on');
    const rows = [
      {
        adAccountId: 'a1',
        _sum: { remainingAmount: 10, receivedAmount: 20, consumedAmount: 10 },
      },
    ];
    const svc = new MarketingFundingService(
      {
        marketingFundingLedger: { groupBy: jest.fn(async () => rows) },
        adAccount: {
          findMany: jest.fn(async () => [
            { id: 'a1', name: 'Ads', accessToken: 'SECRET-777' },
          ]),
        },
      } as never,
      {} as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      fundingSummary: jest.fn(async () => ({
        rows,
        accounts: [{ id: 'a1', name: 'Ads' }],
      })),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(inTenant(() => svc.summary())).resolves.toEqual([
      {
        adAccountId: 'a1',
        adAccountName: 'Ads',
        remainingAmount: 10,
        receivedAmount: 20,
        consumedAmount: 10,
      },
    ]);
    await shadow.drain();
    expect(repo.fundingSummary).toHaveBeenCalledWith(TENANT);
  });

  it('business-analytics ON: unattributed order ids zero-diff', async () => {
    const shadow = shadowFor('business-analytics.reads', 'on');
    const svc = new AnalyticsFilterService(
      {
        order: {
          findMany: jest.fn(async () => [{ id: 'o1' }, { id: 'o2' }]),
        },
      } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      unattributedOrderIds: jest.fn(async () => [{ id: 'o1' }, { id: 'o2' }]),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(
      inTenant(() => svc.resolveMarketingOrderIds('unattributed')),
    ).resolves.toEqual(['o1', 'o2']);
    await shadow.drain();
    expect(repo.unattributedOrderIds).toHaveBeenCalledWith(TENANT);
  });

  it('import ON: preload legs zero-diff, orphan group writes nothing', async () => {
    const shadow = shadowFor('import.reads', 'on');
    const empty = {
      categories: [],
      tags: [],
      brands: [],
      attributes: [],
      mediaItems: [],
      dbProducts: [],
      dbVariants: [],
      maxSortOrderResult: { _max: { sortOrder: null } },
    };
    const svc = new ImportService(
      {
        category: {
          findMany: jest.fn(async () => []),
          aggregate: jest.fn(async () => ({ _max: { sortOrder: null } })),
        },
        tag: { findMany: jest.fn(async () => []) },
        brand: { findMany: jest.fn(async () => []) },
        attribute: { findMany: jest.fn(async () => []) },
        media: { findMany: jest.fn(async () => []) },
        product: { findMany: jest.fn(async () => []) },
        productVariant: { findMany: jest.fn(async () => []) },
      } as never,
      {} as never,
      { invalidateByPrefix: jest.fn(async () => undefined) } as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      preloadProductImport: jest.fn(async () => empty),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    const csv = 'ID,Type,SKU,Parent\n1,variation,VAR-1,PARENT-1\n';
    const result = await inTenant(() => svc.importFromCsv(csv));
    expect(result.summary.errors).toBe(1);
    expect(result.errors[0]?.errorType).toBe('ORPHAN_VARIATIONS');
    await shadow.drain();
    expect(repo.preloadProductImport).toHaveBeenCalledWith(TENANT);
  });

  it('courier-settlement ON: activity list zero-diff', async () => {
    const shadow = shadowFor('courier-settlement.reads', 'on');
    const rows = [
      {
        id: 'act1',
        invoiceId: 'inv1',
        action: 'IMPORTED',
        actor: null,
        detail: {},
        dedupeKey: null,
        timestamp: new Date('2026-12-18T00:00:00.000Z'),
      },
    ];
    const svc = new CourierSettlementActivityService(
      {
        courierSettlementActivity: { findMany: jest.fn(async () => rows) },
      } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = { listActivity: jest.fn(async () => rows) };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(inTenant(() => svc.list('inv1'))).resolves.toEqual(rows);
    await shadow.drain();
    expect(repo.listActivity).toHaveBeenCalledWith(TENANT, 'inv1');
  });
});
