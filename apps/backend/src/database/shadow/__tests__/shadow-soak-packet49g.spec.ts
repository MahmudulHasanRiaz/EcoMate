import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { DeliveryAreasController } from '../../../delivery-areas/delivery-areas.controller';
import { ReferralsService } from '../../../referrals/referrals.service';
import { OrderSmsService } from '../../../order-sms/order-sms.service';
import { DispatchService } from '../../../dispatch/dispatch.service';
import { PackingService } from '../../../packing/packing.service';
import { ReturnsService } from '../../../returns/returns.service';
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
 * Packet49-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * ops pure reads delivery-areas/referrals/order-sms/dispatch/
 * packing/returns get companions (80 total / 240 env names,
 * appended empty/OFF to all 4 surfaces in this batch) and
 * shadowReadOrNull wiring at primary read sites only, comparing
 * assembled shapes. Money/stock/write legs are never shadowed/
 * dual-executed: referral claim/convert/settings, SMS enqueue/
 * send/settings writes, dispatch create/status/stock, packing
 * lock/scan/mark, return create/receive/restock/refund-link.
 * Diffs hashed, raw values never logged; kill-switch wins; no
 * tenant context never shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'delivery-areas.reads',
  'referrals.reads',
  'order-sms.reads',
  'dispatch.reads',
  'packing.reads',
  'returns.reads',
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

describe('packet49-G companions + surfaces (all 4 OFF)', () => {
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
    expect(SHADOW_COMPANIONS).toHaveLength(182) // +6 packet61-G; // +6 packet57-G; // +6 packet56-G // +6 packet55-G // +6 packet54-G // +6 packet53-G // +6 packet51-G
    expect(allShadowCompanionEnvNames()).toHaveLength(546) // +18 packet61-G, surfaces pending coordinator; // +18 packet57-G; // +18 packet56-G, surfaces pending coordinator // +18 packet55-G // +18 packet54-G, appended OFF all surfaces // +18 packet53-G, surfaces pending coordinator // +18 packet51-G, surfaces pending coordinator
    for (const c of SHADOW_COMPANIONS.filter(
      (x) => x.mode === 'readback-only',
    )) {
      expect(() => assertDualReadEligible(c.key)).toThrow(/readback-only/);
    }
    // Money/stock/write legs of this tranche: no dual-read.
    for (const key of [
      'referrals.writes',
      'order-sms.writes',
      'order-sms.exactly-once',
      'dispatch.create',
      'dispatch.writes',
      'packing.writes',
      'returns.create-adjust',
      'returns.writes',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
  });

  it('all 258 OFF verbatim on surfaces; tranche +18, none =true', () => {
    expect(read('docker-compose.yml')).toContain(
      renderComposeCompanions().split('\n').slice(0, 258).join('\n'),
    ); // packet51-G +18 pending coordinator surfaces
    for (const rel of ['.env.example', 'apps/backend/.env.example']) {
      expect(read(rel)).toContain(
        renderEnvExampleCompanions().split('\n').slice(0, 258).join('\n'),
      );
    }
    const stack = JSON.parse(read('portainer/portainer-stack.json')) as {
      env: Array<{ name: string; default?: string; value?: string }>;
    };
    for (const name of allShadowCompanionEnvNames().slice(0, 258)) {
      const found = stack.env.find((e) => e.name === name);
      expect(found).toBeDefined();
      expect(found?.default ?? found?.value).toBe('');
    }
    // Tranche entries are renderer-verbatim in portainer.
    for (const entry of renderPortainerCompanions().slice(222, 240)) {
      expect(stack.env.find((e) => e.name === entry.name)).toEqual(entry);
      expect(entry.default).toBe('');
    }
    const tranche = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(tranche).toHaveLength(18);
    expect(allShadowCompanionEnvNames().slice(222, 240)).toEqual(tranche);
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
        /DRIZZLE_SHADOW_CLOSURE_(DELIVERY_AREAS|REFERRALS|ORDER_SMS|DISPATCH|PACKING|RETURNS)_READS[=:] ?true/,
      );
    }
  });
});

describe('packet49-G service wiring (Prisma live truth)', () => {
  it('delivery-areas OFF/killed/no-tenant: repo never called; ON compared', async () => {
    const row = { id: 's1', key: 'district_charges', value: '{"Dhaka":60}' };
    const prisma = {
      systemSetting: { findFirst: jest.fn(async () => row) },
    } as never;
    const cache = {
      get: jest.fn(async () => null),
      set: jest.fn(async () => undefined),
    } as never;

    for (const mode of ['off', 'killed'] as const) {
      const shadow = shadowFor('delivery-areas.reads', mode);
      const ctl = new DeliveryAreasController(attachSqlFake(prisma), cache, attachSqlFake(prisma) as never, flagsOff(), shadow);
      const repo = { settingByKey: jest.fn(async () => row) };
      (ctl as never as { drizzleReads: unknown }).drizzleReads = repo;
      const districts = await inTenant(() => ctl.getDistricts());
      expect(districts.find((d) => d.name === 'Dhaka')?.charge).toBe(60);
      await shadow.drain();
      expect(repo.settingByKey).not.toHaveBeenCalled();
      if (mode === 'killed') {
        expect(shadow.killSwitchState().tripped).toBe(true);
      }
    }

    const shadowOn = shadowFor('delivery-areas.reads', 'on');
    const ctlPublic = new DeliveryAreasController(attachSqlFake(prisma), cache, attachSqlFake(prisma) as never, flagsOff(), shadowOn);
    const repoPublic = { settingByKey: jest.fn(async () => row) };
    (ctlPublic as never as { drizzleReads: unknown }).drizzleReads = repoPublic;
    await ctlPublic.getDistricts();
    await shadowOn.drain();
    expect(repoPublic.settingByKey).not.toHaveBeenCalled();

    const events: unknown[] = [];
    const shadow = shadowFor('delivery-areas.reads', 'on', (e) =>
      events.push(e),
    );
    const ctl = new DeliveryAreasController(attachSqlFake(prisma), cache, attachSqlFake(prisma) as never, flagsOff(), shadow);
    const repo = { settingByKey: jest.fn(async () => row) };
    (ctl as never as { drizzleReads: unknown }).drizzleReads = repo;
    await inTenant(() => ctl.getDistricts());
    await shadow.drain();
    expect(repo.settingByKey).toHaveBeenCalledWith(TENANT, 'district_charges');
    expect(events).toHaveLength(0);
  });

  it('referrals/order-sms ON: assembled zero-diff', async () => {
    const referral = { id: 'r1', code: 'ABC', totalReward: '10.00' };
    const refShadow = shadowFor('referrals.reads', 'on');
    const ref = new ReferralsService(
      {
        referral: {
          findMany: jest.fn(async () => [referral]),
          count: jest.fn(async () => 1),
          findFirst: jest.fn(async () => referral),
        },
        referralLead: {
          findMany: jest.fn(async () => [{ id: 'l1', rewardAmount: null }]),
          count: jest.fn(async () => 1),
        },
      } as never,
      undefined,
      undefined,
      flagsOff(),
      refShadow,
    );
    const refRepo = {
      listReferrals: jest.fn(async () => ({ data: [referral], total: 1 })),
      referralDetail: jest.fn(async () => referral),
      listLeads: jest.fn(async () => ({
        data: [{ id: 'l1', rewardAmount: null }],
        total: 1,
      })),
    };
    (ref as never as { drizzleReads: unknown }).drizzleReads = refRepo;
    await expect(inTenant(() => ref.findAll())).resolves.toMatchObject({
      meta: { total: 1 },
    });
    await expect(inTenant(() => ref.findOne('r1'))).resolves.toEqual(referral);
    await expect(inTenant(() => ref.findLeads('r1'))).resolves.toMatchObject({
      meta: { total: 1 },
    });
    await refShadow.drain();
    expect(refRepo.listReferrals).toHaveBeenCalledWith(TENANT, 0, 20);
    expect(refRepo.referralDetail).toHaveBeenCalledWith(TENANT, 'r1');
    expect(refRepo.listLeads).toHaveBeenCalledWith(TENANT, 'r1', 0, 20);

    const smsShadow = shadowFor('order-sms.reads', 'on');
    const sms = new OrderSmsService(
      {
        notificationSetting: { findMany: jest.fn(async () => []) },
        orderStatus: { findMany: jest.fn(async () => []) },
        orderSmsLog: {
          findMany: jest.fn(async () => [{ id: 'log1' }]),
          count: jest.fn(async () => 1),
        },
      } as never,
      {} as never,
      {} as never,
      undefined,
      flagsOff(),
      smsShadow,
    );
    const smsRepo = {
      settingRows: jest.fn(async () => []),
      statusNames: jest.fn(async () => []),
      listLogs: jest.fn(async () => ({ data: [{ id: 'log1' }], total: 1 })),
    };
    (sms as never as { drizzleReads: unknown }).drizzleReads = smsRepo;
    await inTenant(() => sms.getSettings());
    await inTenant(() => sms.getStatusSettings());
    await expect(inTenant(() => sms.listLogs())).resolves.toMatchObject({
      meta: { total: 1 },
    });
    await smsShadow.drain();
    expect(smsRepo.settingRows).toHaveBeenCalled();
    expect(smsRepo.listLogs).toHaveBeenCalledWith(
      TENANT,
      {
        status: undefined,
        orderId: undefined,
        eventType: undefined,
        search: undefined,
      },
      0,
      20,
    );
  });

  it('dispatch/packing ON: assembled zero-diff', async () => {
    const row = { id: 'd1', status: 'PENDING', courier: 'pathao' };
    const dShadow = shadowFor('dispatch.reads', 'on');
    const dispatch = new DispatchService(
      {
        dispatch: {
          count: jest.fn(async () => 1),
          findMany: jest.fn(async () => [row]),
          findFirst: jest.fn(async () => row),
          groupBy: jest.fn(async () => []),
        },
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      flagsOff(),
      dShadow,
    );
    const dRepo = {
      findAll: jest.fn(async () => ({
        rows: [row],
        total: 1,
        facets: { status: {}, courier: {} },
      })),
      findOne: jest.fn(async () => row),
      findFlagged: jest.fn(async () => [row]),
      getMetrics: jest.fn(async () => ({
        total: 1,
        byCourier: [],
        byStatus: [],
      })),
    };
    (dispatch as never as { drizzleReads: unknown }).drizzleReads = dRepo;
    await expect(inTenant(() => dispatch.findAll({}))).resolves.toMatchObject({
      total: 1,
    });
    await expect(inTenant(() => dispatch.findOne('d1'))).resolves.toMatchObject(
      {
        id: 'd1',
      },
    );
    await inTenant(() => dispatch.findFlagged());
    await inTenant(() => dispatch.getMetrics({}));
    await dShadow.drain();
    expect(dRepo.findAll).toHaveBeenCalledWith(TENANT, {}, 1, 10);
    expect(dRepo.findOne).toHaveBeenCalledWith(TENANT, 'd1');
    expect(dRepo.findFlagged).toHaveBeenCalledWith(TENANT);
    expect(dRepo.getMetrics).toHaveBeenCalledWith(TENANT, {});

    const pShadow = shadowFor('packing.reads', 'on');
    const packing = new PackingService(
      {
        orderStatus: {
          findFirst: jest.fn(async ({ where }: never) => ({
            id: (where as { name: string }).name,
            name: (where as { name: string }).name,
          })),
        },
        order: {
          findMany: jest.fn(async () => []),
          count: jest.fn(async () => 0),
          findFirst: jest.fn(async () => null),
        },
        packingLock: {
          findMany: jest.fn(async () => []),
          deleteMany: jest.fn(async () => ({})),
        },
      } as never,
      {} as never,
      undefined,
      flagsOff(),
      pShadow,
    );
    const pRepo = {
      queue: jest.fn(async () => ({ orders: [], total: 0 })),
      orderDetail: jest.fn(async () => ({ statusesFound: true, order: null })),
      activeLocks: jest.fn(async () => []),
      checkOrderStatus: jest.fn(async () => null),
      pruneExpiredLocks: jest.fn(async () => undefined),
    };
    (packing as never as { drizzleReads: unknown }).drizzleReads = pRepo;
    await expect(inTenant(() => packing.getQueue())).resolves.toEqual({
      orders: [],
      photoCatalog: {},
      total: 0,
    });
    await expect(
      inTenant(() => packing.getOrderDetail('o1')),
    ).resolves.toBeNull();
    await expect(inTenant(() => packing.getActiveLocks())).resolves.toEqual([]);
    await expect(
      inTenant(() => packing.checkOrderStatus('ORD-1')),
    ).resolves.toEqual({ exists: false });
    await pShadow.drain();
    expect(pRepo.queue).toHaveBeenCalledWith(TENANT, undefined, 100);
    expect(pRepo.orderDetail).toHaveBeenCalledWith(TENANT, 'o1');
    expect(pRepo.activeLocks).toHaveBeenCalledWith(TENANT);
    expect(pRepo.checkOrderStatus).toHaveBeenCalledWith(TENANT, 'ORD-1');
    // Lock prune is a write leg: shadow never dual-executes it.
    expect(pRepo.pruneExpiredLocks).not.toHaveBeenCalled();
  });

  it('returns ON: hashed diff only, raw amount never logged', async () => {
    const row = { id: 'ret1', displayId: 'RET-1', total: '777.77' };
    const events: unknown[] = [];
    const shadow = shadowFor('returns.reads', 'on', (e) => events.push(e));
    const svc = new ReturnsService(
      {
        return: {
          findMany: jest.fn(async () => [row]),
          count: jest.fn(async () => 1),
          findFirst: jest.fn(async () => ({
            ...row,
            exchangeOrderId: null,
            refundId: null,
          })),
        },
      } as never,
      {} as never,
      undefined,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      list: jest.fn(async () => ({
        data: [{ ...row, total: '888.88' }],
        total: 1,
      })),
      get: jest.fn(async () => ({
        ...row,
        exchangeOrderId: null,
        refundId: null,
        exchangeOrder: null,
        refund: null,
      })),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    const result = await inTenant(() => svc.list({}));
    expect((result.data[0] as typeof row).total).toBe('777.77');
    await expect(inTenant(() => svc.get('ret1'))).resolves.toMatchObject({
      id: 'ret1',
    });
    await shadow.drain();
    expect(repo.list).toHaveBeenCalledWith(TENANT, { page: 1, limit: 20 });
    expect(repo.get).toHaveBeenCalledWith(TENANT, 'ret1');
    expect(events).toHaveLength(1);
    const serialized = JSON.stringify(events[0]);
    expect(serialized).not.toContain('777.77');
    expect(serialized).not.toContain('888.88');
    expect(serialized).toContain('prismaHash');
    expect(serialized).not.toContain(TENANT);
  });
});
