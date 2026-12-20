import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { loadLinkedReturnCandidates } from '../../../scanner/purposes/linked-return-candidates';
import { CombosService } from '../../../combos/combos.service';
import { StockReconciliationService } from '../../../stock/stock-reconciliation.service';
import { CostingLotService } from '../../../stock/costing-lot.service';
import { MediaQueueProcessor } from '../../../media/media-queue/media-queue.processor';
import { BlockedEntriesService } from '../../../blocked-entries/blocked-entries.service';
import {
  SHADOW_COMPANIONS,
  allShadowCompanionEnvNames,
  assertDualReadEligible,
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
 * Packet63-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * candidates/guard/scan/processor/list pure reads
 * scanner.linked-return-candidates (loadLinked leg only)/
 * combos.stock-guard (ok projection)/stock.reconcile-scan
 * (dry-run scan bundle only)/stock.costing-restorable
 * (no-tx quantity only)/media.queue-processor (load leg
 * only)/blocked-entries.crud (findAll list leg only) get
 * companions (164 total / 492 env names) and
 * shadowReadOrNull wiring at primary read sites only.
 * Write/money/stock/secret/send legs are never shadowed/
 * dual-executed: return receive/finalize, combo writes +
 * stock movement, heal/repair writes, FIFO/restore +
 * caller-tx reads, media status writes + derivatives,
 * block create/unblock/expire. Money/stock writes stay
 * readback-only, never dual-executed. settings.reads
 * stays deferred (write-in-read). The +18 env names are
 * appended empty/OFF to all 4 surfaces in this batch.
 * Diffs hashed, raw values never logged; kill-switch
 * wins; no tenant never shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'scanner.linked-return-candidates',
  'combos.stock-guard',
  'stock.reconcile-scan',
  'stock.costing-restorable',
  'media.queue-processor',
  'blocked-entries.crud',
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

describe('packet63-G companions (OFF, +18 surfaces appended)', () => {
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
    expect(SHADOW_COMPANIONS).toHaveLength(182);
    expect(allShadowCompanionEnvNames()).toHaveLength(546);
    for (const c of SHADOW_COMPANIONS.filter(
      (x) => x.mode === 'readback-only',
    )) {
      expect(() => assertDualReadEligible(c.key)).toThrow(/readback-only/);
    }
    // Write/money/stock/secret/send legs of this tranche + deferred.
    for (const key of [
      'returns.writes',
      'combos.writes',
      'stock.managed-operate',
      'stock.costing-fifo',
      'media.writes',
      'orders.create',
      'settings.reads',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
    expect(shadowCompanionFor('settings.reads')).toBeUndefined();
  });

  it('tranche +18 exact names; surfaces 492 appended OFF', () => {
    const tranche = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(tranche).toEqual([
      'DRIZZLE_SHADOW_CLOSURE_SCANNER_LINKED_RETURN_CANDIDATES',
      'DRIZZLE_SHADOW_CLOSURE_SCANNER_LINKED_RETURN_CANDIDATES_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_SCANNER_LINKED_RETURN_CANDIDATES_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_COMBOS_STOCK_GUARD',
      'DRIZZLE_SHADOW_CLOSURE_COMBOS_STOCK_GUARD_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_COMBOS_STOCK_GUARD_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_STOCK_RECONCILE_SCAN',
      'DRIZZLE_SHADOW_CLOSURE_STOCK_RECONCILE_SCAN_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_STOCK_RECONCILE_SCAN_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_STOCK_COSTING_RESTORABLE',
      'DRIZZLE_SHADOW_CLOSURE_STOCK_COSTING_RESTORABLE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_STOCK_COSTING_RESTORABLE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_MEDIA_QUEUE_PROCESSOR',
      'DRIZZLE_SHADOW_CLOSURE_MEDIA_QUEUE_PROCESSOR_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_MEDIA_QUEUE_PROCESSOR_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_BLOCKED_ENTRIES_CRUD',
      'DRIZZLE_SHADOW_CLOSURE_BLOCKED_ENTRIES_CRUD_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_BLOCKED_ENTRIES_CRUD_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(474, 492)).toEqual(tranche);
    for (const entry of renderPortainerCompanions().slice(474, 492)) {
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
      for (const name of tranche) {
        expect(distinct.has(name)).toBe(true);
      }
    }
  });
});

describe('packet63-G service wiring (Prisma live truth)', () => {
  it('scanner candidates ON: shaped candidate zero-diff, no receive leg', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('scanner.linked-return-candidates', 'on', (e) =>
      events.push(e),
    );
    const ret = {
      id: 'r1',
      displayId: 'RTN-260101-0001',
      status: 'PENDING',
      type: 'RETURN',
      exchangeOrderId: null,
      stockReconciled: false,
      items: [],
    };
    const prisma = {
      return: { findMany: jest.fn(async () => [ret]) },
      order: {
        findMany: jest.fn(async () => []),
        findFirst: jest.fn(async () => ({
          displayId: 'ORD-260101-0001',
          items: [],
        })),
      },
    };
    const repo = {
      loadLinked: jest.fn(async () => ({
        returns: [ret],
        exchanges: [],
        order: { displayId: 'ORD-260101-0001', items: [] },
        products: [],
        variants: [],
      })),
    };
    const result = await inTenant(() =>
      loadLinkedReturnCandidates(prisma as never, 'o1', null, {
        shadow,
        repository: repo as never,
      }),
    );
    await shadow.drain();
    expect(repo.loadLinked).toHaveBeenCalledWith(TENANT, 'o1');
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('r1');
    expect(result[0].kind).toBe('return');
    expect(events).toHaveLength(0);
  });

  it('combos guard OFF/killed/no-tenant: repo never called; ON ok zero-diff', async () => {
    const make = (shadow: ShadowCompareService) => {
      const svc = new CombosService(
        {
          product: {
            findMany: jest.fn(async () => [
              {
                id: 'p1',
                name: 'P1',
                availabilityMode: 'ALWAYS_IN_STOCK',
                managedStockQuantity: 0,
                reservedStock: 0,
                manageStock: false,
                variants: [],
              },
            ]),
          },
        } as never,
        {} as never,
        {
          isInventoryManagementEnabled: jest.fn(async () => false),
        } as never,
        undefined,
        flagsOff(),
        shadow,
      );
      const repo = {
        validateComboItems: jest.fn(async () => undefined),
      };
      (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
      const validate = (
        svc as never as {
          validateComboItems: (
            items: { productId: string; quantity: number }[],
          ) => Promise<void>;
        }
      ).validateComboItems.bind(svc);
      return { repo, validate };
    };
    const items = [{ productId: 'p1', quantity: 1 }];
    for (const mode of ['off', 'killed'] as const) {
      const shadow = shadowFor('combos.stock-guard', mode);
      const { repo, validate } = make(shadow);
      await expect(inTenant(() => validate(items))).resolves.toBeUndefined();
      await shadow.drain();
      expect(repo.validateComboItems).not.toHaveBeenCalled();
      if (mode === 'killed') {
        expect(shadow.killSwitchState().tripped).toBe(true);
      }
    }
    const shadowNoTenant = shadowFor('combos.stock-guard', 'on');
    const noTenant = make(shadowNoTenant);
    await expect(noTenant.validate(items)).resolves.toBeUndefined();
    await shadowNoTenant.drain();
    expect(noTenant.repo.validateComboItems).not.toHaveBeenCalled();

    const events: unknown[] = [];
    const shadow = shadowFor('combos.stock-guard', 'on', (e) =>
      events.push(e),
    );
    const { repo, validate } = make(shadow);
    await expect(inTenant(() => validate(items))).resolves.toBeUndefined();
    await shadow.drain();
    expect(repo.validateComboItems).toHaveBeenCalledWith(TENANT, items);
    expect(events).toHaveLength(0);
  });

  it('stock reconcile scan ON: normalised bundle zero-diff, no heal write', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('stock.reconcile-scan', 'on', (e) =>
      events.push(e),
    );
    const order = (id: string) => ({
      id,
      displayId: `ORD-${id}`,
      status: { name: 'Delivered' },
      items: [
        {
          managedStockReserved: true,
          managedStockDeducted: false,
          comboComponents: [],
        },
      ],
    });
    const svc = new StockReconciliationService(attachSqlFake({
        // Unsorted Prisma scan: snapshot normalises both legs.
        order: { findMany: jest.fn(async () => [order('o2'), order('o1')]) }), physicalReservation: { findMany: jest.fn(async () => []) },
        comboComponentPhysicalReservation: {
          findMany: jest.fn(async () => []),
        },
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      undefined,
      flagsOff(),
      undefined,
      shadow,, undefined, undefined, undefined, attachSqlFake({
        // Unsorted Prisma scan: snapshot normalises both legs.
        order: { findMany: jest.fn(async () => [order('o2'), order('o1')]) }) as never);
    const repo = {
      reconcileScan: jest.fn(async () => ({
        orders: [order('o1'), order('o2')],
        activePhysical: [],
        activeCombo: [],
      })),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    const result = await inTenant(() => svc.scanDriftedOrders());
    await shadow.drain();
    expect(repo.reconcileScan).toHaveBeenCalledWith(TENANT);
    expect(result.map((r) => r.id)).toEqual(['o1', 'o2']);
    expect(result[0].reasons).toEqual(['reserved-not-deducted']);
    expect(events).toHaveLength(0);
  });

  it('stock costing restorable ON: quantity zero-diff; caller-tx excluded', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('stock.costing-restorable', 'on', (e) =>
      events.push(e),
    );
    const findFirst = jest.fn(async () => ({
      quantity: 10,
      restorations: [{ quantity: 3 }],
    }));
    const svc = new CostingLotService(attachSqlFake({ costingLotConsumption: { findFirst } } as never), attachSqlFake({ costingLotConsumption: { findFirst } } as never) as never, flagsOff(), shadow);
    const repo = {
      restorableQuantity: jest.fn(async () => 7),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(
      inTenant(() => svc.getRestorableQuantity('c1')),
    ).resolves.toBe(7);
    await shadow.drain();
    expect(repo.restorableQuantity).toHaveBeenCalledWith(TENANT, 'c1');
    expect(events).toHaveLength(0);
    // Caller-tx form stays Prisma-only: no second shadow run.
    await expect(
      inTenant(() =>
        svc.getRestorableQuantity('c1', {
          costingLotConsumption: { findFirst },
        } as never),
      ),
    ).resolves.toBe(7);
    await shadow.drain();
    expect(repo.restorableQuantity).toHaveBeenCalledTimes(1);
  });

  it('media processor load ON: row zero-diff, status write Prisma once', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('media.queue-processor', 'on', (e) =>
      events.push(e),
    );
    const row = {
      id: 'm1',
      filename: 'f.pdf',
      url: '/uploads/f.pdf',
      mimeType: 'application/pdf',
      processingStatus: 'UPLOADED',
    };
    const update = jest.fn(async () => ({}));
    const proc = new MediaQueueProcessor(
      {
        media: {
          findFirst: jest.fn(async () => row),
          update,
        },
      } as never,
      {} as never,
      {} as never,
      undefined,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      load: jest.fn(async () => ({ ...row })),
    };
    (proc as never as { queueProcessorRepo: unknown }).queueProcessorRepo =
      repo;
    const handle = (
      proc as never as {
        handle: (job: unknown) => Promise<void>;
      }
    ).handle.bind(proc);
    await inTenant(() => handle({ data: { mediaId: 'm1' } }));
    await shadow.drain();
    expect(repo.load).toHaveBeenCalledWith(TENANT, 'm1');
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({
      where: { id: 'm1' },
      data: { processingStatus: 'READY' },
    });
    expect(events).toHaveLength(0);
  });

  it('blocked list ON: sorted rows zero-diff, no block write', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('blocked-entries.crud', 'on', (e) =>
      events.push(e),
    );
    const d1 = new Date('2026-12-01T00:00:00.000Z');
    const d2 = new Date('2026-12-02T00:00:00.000Z');
    const ip = (id: string, blockedAt: Date) => ({
      id,
      ip: `10.0.0.${id}`,
      blockType: 'order',
      reason: null,
      blockedAt,
      blockedBy: null,
      isActive: true,
      whitelisted: false,
      autoBlocked: false,
      expiresAt: null,
    });
    const svc = new BlockedEntriesService(attachSqlFake({
        // Unsorted Prisma list: snapshot sorts both legs.
        blockedIp: {
          findMany: jest.fn(async () => [ip('1', d1), ip('2', d2)]),
        }), blockedPhone: { findMany: jest.fn(async () => []) },
      } as never,
      undefined,
      undefined,
      flagsOff(),
      shadow,, attachSqlFake({
        // Unsorted Prisma list: snapshot sorts both legs.
        blockedIp: {
          findMany: jest.fn(async () => [ip('1', d1), ip('2', d2)]),
        }) as never);
    const repo = {
      listEntries: jest.fn(async () => ({
        ipBlocks: [ip('2', d2), ip('1', d1)],
        phoneBlocks: [],
      })),
    };
    (svc as never as { drizzleCrud: unknown }).drizzleCrud = repo;
    const result = await inTenant(() => svc.findAll());
    await shadow.drain();
    expect(repo.listEntries).toHaveBeenCalledWith(TENANT, true, true, undefined);
    expect(result.map((r) => r.id)).toEqual(['2', '1']);
    expect(events).toHaveLength(0);
  });
});
