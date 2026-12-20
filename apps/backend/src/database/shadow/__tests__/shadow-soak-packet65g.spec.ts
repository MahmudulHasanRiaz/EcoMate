import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { AttributesService } from '../../../attributes/attributes.service';
import { GatewayConfigController } from '../../../gateways/gateway-config.controller';
import { DispatchCancelService } from '../../../dispatch-cancel/dispatch-cancel.service';
import { WarehousesService } from '../../../warehouses/warehouses.service';
import { TasksService } from '../../../tasks/tasks.service';
import { OrderImportService } from '../../../import/order-import.service';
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
 * Packet65-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * probe/list/candidate/pre-read pure reads
 * attributes.create-name-existence (409 id gate only)/
 * gateways.public-list-presence (public list projection +
 * pipraPayConfigured boolean only, credentials never
 * compared, context-less Prisma pending public-route
 * proof)/dispatch-cancel.confirm (confirm candidate row
 * only)/warehouses.bin-manage (update bin-row probe
 * only)/tasks.timer (start active-entry id probe only)/
 * import.ensure-statuses (existing status list leg only)
 * get companions (176 total / 528 env names) and
 * shadowReadOrNull wiring at primary read sites only.
 * Write/money/stock/secret/send legs are never
 * shadowed/dual-executed: attribute create+nested
 * values, gateway writes + credential values, CAS claim
 * + timeline, bin move/delete + stock guards, timer
 * create/assign, status create-missing. Money/stock
 * writes stay readback-only, never dual-executed.
 * settings.reads stays deferred (write-in-read). The
 * +18 env names are appended empty/OFF to all 4
 * surfaces in this batch. Diffs hashed, raw values
 * never logged; kill-switch wins; no tenant never
 * shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'attributes.create-name-existence',
  'gateways.public-list-presence',
  'dispatch-cancel.confirm',
  'warehouses.bin-manage',
  'tasks.timer',
  'import.ensure-statuses',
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

describe('packet65-G companions (OFF, +18 surfaces appended)', () => {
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
      'attributes.writes',
      'gateways.writes',
      'warehouses.writes',
      'tasks.writes',
      'orders.create',
      'stock.managed-operate',
      'settings.reads',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
    expect(shadowCompanionFor('settings.reads')).toBeUndefined();
  });

  it('tranche +18 exact names; surfaces 528 appended OFF', () => {
    const tranche = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(tranche).toEqual([
      'DRIZZLE_SHADOW_CLOSURE_ATTRIBUTES_CREATE_NAME_EXISTENCE',
      'DRIZZLE_SHADOW_CLOSURE_ATTRIBUTES_CREATE_NAME_EXISTENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_ATTRIBUTES_CREATE_NAME_EXISTENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_GATEWAYS_PUBLIC_LIST_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_GATEWAYS_PUBLIC_LIST_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_GATEWAYS_PUBLIC_LIST_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_DISPATCH_CANCEL_CONFIRM',
      'DRIZZLE_SHADOW_CLOSURE_DISPATCH_CANCEL_CONFIRM_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_DISPATCH_CANCEL_CONFIRM_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_WAREHOUSES_BIN_MANAGE',
      'DRIZZLE_SHADOW_CLOSURE_WAREHOUSES_BIN_MANAGE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_WAREHOUSES_BIN_MANAGE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_TASKS_TIMER',
      'DRIZZLE_SHADOW_CLOSURE_TASKS_TIMER_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_TASKS_TIMER_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_IMPORT_ENSURE_STATUSES',
      'DRIZZLE_SHADOW_CLOSURE_IMPORT_ENSURE_STATUSES_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_IMPORT_ENSURE_STATUSES_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(510, 528)).toEqual(tranche);
    for (const entry of renderPortainerCompanions().slice(510, 528)) {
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

describe('packet65-G service wiring (Prisma live truth)', () => {
  it('attribute name gate OFF/killed/no-tenant: repo never called; ON id zero-diff, create Prisma once', async () => {
    const make = (shadow: ShadowCompareService) => {
      const create = jest.fn(async () => ({ id: 'a1', name: 'Color' }));
      const svc = new AttributesService(
        {
          attribute: {
            findFirst: jest.fn(async () => null),
            create,
          },
        } as never,
        undefined,
        flagsOff(),
        shadow,
      );
      const repo = {
        findAttributeIdByName: jest.fn(async () => null),
      };
      (svc as never as { createNameExistenceRepo: unknown }).createNameExistenceRepo =
        repo;
      return { svc, repo, create };
    };
    for (const mode of ['off', 'killed'] as const) {
      const shadow = shadowFor('attributes.create-name-existence', mode);
      const { svc, repo } = make(shadow);
      await expect(
        inTenant(() => svc.create({ name: 'Color' } as never)),
      ).resolves.toMatchObject({ id: 'a1' });
      await shadow.drain();
      expect(repo.findAttributeIdByName).not.toHaveBeenCalled();
      if (mode === 'killed') {
        expect(shadow.killSwitchState().tripped).toBe(true);
      }
    }
    const shadowNoTenant = shadowFor('attributes.create-name-existence', 'on');
    const noTenant = make(shadowNoTenant);
    await expect(
      noTenant.svc.create({ name: 'Color' } as never),
    ).resolves.toMatchObject({ id: 'a1' });
    await shadowNoTenant.drain();
    expect(noTenant.repo.findAttributeIdByName).not.toHaveBeenCalled();

    const events: unknown[] = [];
    const shadow = shadowFor('attributes.create-name-existence', 'on', (e) =>
      events.push(e),
    );
    const { svc, repo, create } = make(shadow);
    await expect(
      inTenant(() => svc.create({ name: 'Color' } as never)),
    ).resolves.toMatchObject({ id: 'a1' });
    await shadow.drain();
    expect(repo.findAttributeIdByName).toHaveBeenCalledWith(TENANT, 'Color');
    expect(create).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
  });

  it('gateway public list ON: projection zero-diff, credentials never compared', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('gateways.public-list-presence', 'on', (e) =>
      events.push(e),
    );
    const row = {
      id: 'g1',
      code: 'bkash',
      name: 'bKash',
      type: 'manual',
      paymentOptionType: 'FULL_PAYMENT',
      paymentOptionName: 'Full Payment',
      enabled: true,
      mode: 'personal',
      phoneNumber: '01700000000',
      logoUrl: null,
      pipraPayConfigured: false,
      bankAccounts: [],
    };
    const ctl = new GatewayConfigController(
      {
        paymentGateway: {
          findMany: jest.fn(async () => [
            {
              ...row,
              paymentOption: { name: 'Full Payment' },
              credentials: { appSecret: 'ciphertext-never-compared' },
            },
          ]),
        },
      } as never,
      undefined,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      findAllPublic: jest.fn(async () => [row]),
    };
    (ctl as never as { drizzlePublicListPresence: unknown }).drizzlePublicListPresence =
      repo;
    const result: any = await inTenant(() => ctl.findAll());
    await shadow.drain();
    expect(repo.findAllPublic).toHaveBeenCalledWith(TENANT, false);
    expect(result).toEqual([
      {
        id: 'g1',
        code: 'bkash',
        name: 'bKash',
        type: 'manual',
        paymentOptionType: 'FULL_PAYMENT',
        paymentOptionName: 'Full Payment',
        enabled: true,
        mode: 'personal',
        phoneNumber: '01700000000',
        logoUrl: null,
        bankAccounts: [],
      },
    ]);
    expect(JSON.stringify(result)).not.toContain('ciphertext');
    expect(events).toHaveLength(0);
  });

  it('dispatch confirm candidate ON: row zero-diff, CAS tx Prisma once', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('dispatch-cancel.confirm', 'on', (e) =>
      events.push(e),
    );
    const candidate = {
      id: 'd1',
      orderId: 'o1',
      courier: 'steadfast',
      status: 'CANCELLED',
      courierCancelMode: 'MANUAL',
      courierCancelRef: 'REF1',
      panelCancelConfirmedAt: null,
      panelCancelConfirmedBy: null,
    };
    const tx = {
      dispatch: {
        updateMany: jest.fn(async () => ({ count: 1 })),
        findFirst: jest.fn(async () => ({ ...candidate })),
      },
      orderTimeline: { create: jest.fn(async () => ({})) },
      $executeRaw: jest.fn(async () => 1),
    };
    const transaction = jest.fn(async (fn: any) => fn(tx));
    const svc = new DispatchCancelService(
      {
        dispatch: { findFirst: jest.fn(async () => ({ ...candidate })) },
        $transaction: transaction,
      } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      confirmCandidate: jest.fn(async () => ({ ...candidate })),
    };
    (svc as never as { drizzleRepo: unknown }).drizzleRepo = repo;
    await inTenant(() => svc.confirmManualPanelCancel('d1', 'staff1'));
    await shadow.drain();
    expect(repo.confirmCandidate).toHaveBeenCalledWith(TENANT, 'd1');
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(tx.dispatch.updateMany).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
  });

  it('bin probe ON: bin row zero-diff, update Prisma once', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('warehouses.bin-manage', 'on', (e) =>
      events.push(e),
    );
    const bin = {
      tenantId: TENANT,
      id: 'b1',
      warehouseId: 'w1',
      code: 'B1',
      zoneId: null,
      rackId: null,
      shelfId: null,
      isActive: true,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    };
    const findFirst = jest
      .fn()
      .mockResolvedValueOnce({ ...bin })
      .mockResolvedValueOnce(null);
    const update = jest.fn(async () => ({ ...bin, code: 'B2' }));
    const svc = new WarehousesService(attachSqlFake({ binLocation: { findFirst, update } } as never), attachSqlFake({ binLocation: { findFirst, update } } as never) as never, flagsOff(), shadow);
    const repo = {
      findBinById: jest.fn(async () => ({ ...bin })),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(
      inTenant(() => svc.updateBinLocation('b1', { code: 'B2' } as never)),
    ).resolves.toMatchObject({ id: 'b1', code: 'B2' });
    await shadow.drain();
    expect(repo.findBinById).toHaveBeenCalledWith(TENANT, 'b1');
    expect(update).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
  });

  it('timer probe ON: active-entry id zero-diff, entry create Prisma once', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('tasks.timer', 'on', (e) => events.push(e));
    const create = jest.fn(async () => ({ id: 'e1', status: 'active' }));
    const svc = new TasksService(
      {
        task: {
          findFirst: jest.fn(async () => ({
            id: 't1',
            assignedEmployeeId: 'emp1',
            status: 'in_progress',
          })),
          update: jest.fn(async () => ({})),
        },
        taskTimeEntry: {
          findFirst: jest.fn(async () => null),
          create,
        },
      } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      findActiveTimerEntryId: jest.fn(async () => null),
    };
    (svc as never as { drizzleRepo: unknown }).drizzleRepo = repo;
    await expect(
      inTenant(() =>
        svc.startTimer('t1', { employeeId: 'emp1' } as never),
      ),
    ).resolves.toMatchObject({ id: 'e1' });
    await shadow.drain();
    expect(repo.findActiveTimerEntryId).toHaveBeenCalledWith(
      TENANT,
      't1',
      'emp1',
    );
    expect(create).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
  });

  it('ensure-statuses ON: status list zero-diff, no status create', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('import.ensure-statuses', 'on', (e) =>
      events.push(e),
    );
    const statuses = [
      { id: 's3', name: 'Returned' },
      { id: 's1', name: 'Pending' },
      { id: 's2', name: 'Delivered' },
      { id: 's4', name: 'Cancelled' },
      { id: 's5', name: 'Confirmed' },
      { id: 's6', name: 'Shipping' },
      { id: 's7', name: 'Hold' },
    ];
    const create = jest.fn(async () => ({}));
    const svc = new OrderImportService(
      {
        orderStatus: {
          findMany: jest.fn(async () => statuses),
          create,
        },
      } as never,
      {} as never,
      undefined,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      existingStatuses: jest.fn(async () =>
        [...statuses].sort((a, b) => a.id.localeCompare(b.id)),
      ),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    const ensureStatuses = (
      svc as never as { ensureStatuses: () => Promise<Map<string, string>> }
    ).ensureStatuses.bind(svc);
    const result = await inTenant(() => ensureStatuses());
    await shadow.drain();
    expect(repo.existingStatuses).toHaveBeenCalledWith(TENANT);
    expect(result.get('Pending')).toBe('s1');
    expect(create).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });
});
