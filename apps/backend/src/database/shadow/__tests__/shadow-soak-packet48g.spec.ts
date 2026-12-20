import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { AccountsService } from '../../../accounts/accounts.service';
import { FinancialPeriodsService } from '../../../financial-periods/financial-periods.service';
import { OpeningBalancesService } from '../../../opening-balances/opening-balances.service';
import { CodMismatchService } from '../../../cod-mismatch/cod-mismatch.service';
import { RefundsService } from '../../../refunds/refunds.service';
import { PurchasesService } from '../../../purchases/purchases.service';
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
 * Packet48-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * finance/ops pure reads accounts/financial-periods/
 * opening-balances/cod-mismatch/refunds/purchases get companions
 * (74 total / 222 env names) and shadowReadOrNull wiring at
 * primary read sites only, comparing assembled shapes.
 * Money/stock/write legs are never shadowed/dual-executed:
 * account/period writes + close/open, set-balance, COD
 * resolve/recompute, refund create/approve/cancel, purchase
 * create/GRN/stock. The +18 env names are NOT yet on shared
 * surfaces — coordinator appends them empty/OFF (compose/
 * .env.example x2/portainer); surfaces still carry the first
 * 204 and nothing is =true. Diffs hashed, raw values never
 * logged; kill-switch wins; no tenant context never shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'accounts.reads',
  'financial-periods.reads',
  'opening-balances.reads',
  'cod-mismatch.reads',
  'refunds.reads',
  'purchases.reads',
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

describe('packet48-G companions + surfaces (coordinator append pending)', () => {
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
    // Money/write legs of this tranche have no dual-read companion.
    for (const key of [
      'accounts.writes',
      'financial-periods.writes',
      'opening-balances.set-balance',
      'cod-mismatch.writes',
      'refunds.create-approve',
      'purchases.create',
      'purchases.grn',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
  });

  it('first 204 OFF verbatim on surfaces; +18 rendered OFF, none =true', () => {
    expect(read('docker-compose.yml')).toContain(
      renderComposeCompanions().split('\n').slice(0, 204).join('\n'),
    );
    for (const rel of ['.env.example', 'apps/backend/.env.example']) {
      expect(read(rel)).toContain(
        renderEnvExampleCompanions().split('\n').slice(0, 204).join('\n'),
      );
    }
    const stack = JSON.parse(read('portainer/portainer-stack.json')) as {
      env: Array<{ name: string; default?: string; label?: string }>;
    };
    // Portainer: first 186 verbatim rendered entries; packet47
    // coordinator append (186..204) landed as {name, value:''}
    // at stack end — names present and empty/OFF, shape differs
    // from renderer (coordinator to normalize at integration).
    for (const entry of renderPortainerCompanions().slice(0, 186)) {
      expect(stack.env.find((e) => e.name === entry.name)).toEqual(entry);
      expect(entry.default).toBe('');
    }
    for (const name of allShadowCompanionEnvNames().slice(186, 204)) {
      const found = stack.env.find((e) => e.name === name) as
        { default?: string; value?: string } | undefined;
      expect(found).toBeDefined();
      expect(found?.default ?? found?.value).toBe('');
    }
    // Coordinator append list: exactly these 18, all empty/OFF.
    const pending = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(pending).toHaveLength(18);
    expect(allShadowCompanionEnvNames().slice(204, 222)).toEqual(pending);
    for (const entry of renderPortainerCompanions().slice(204, 222)) {
      expect(entry.default).toBe('');
    }
    for (const rel of [
      'docker-compose.yml',
      '.env.example',
      'apps/backend/.env.example',
      'portainer/portainer-stack.json',
    ]) {
      expect(read(rel)).not.toMatch(
        /DRIZZLE_SHADOW_CLOSURE_(ACCOUNTS|FINANCIAL_PERIODS|OPENING_BALANCES|COD_MISMATCH|REFUNDS|PURCHASES)_READS[=:] ?true/,
      );
    }
  });
});

describe('packet48-G service wiring (Prisma live truth)', () => {
  it('accounts OFF/killed/no-tenant: repo never called; ON compared', async () => {
    const row = { id: 'a1', code: '1000', parentId: null, children: [] };
    const prisma = {
      account: {
        findMany: jest.fn(async () => [row]),
        findFirst: jest.fn(async () => row),
      },
    } as never;

    for (const mode of ['off', 'killed'] as const) {
      const shadow = shadowFor('accounts.reads', mode);
      const svc = new AccountsService(attachSqlFake(prisma), attachSqlFake(prisma) as never, flagsOff(), shadow);
      const repo = { findAll: jest.fn(async () => [row]) };
      (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
      await expect(inTenant(() => svc.findAll())).resolves.toEqual([row]);
      await shadow.drain();
      expect(repo.findAll).not.toHaveBeenCalled();
      if (mode === 'killed') {
        expect(shadow.killSwitchState().tripped).toBe(true);
      }
    }

    const shadowOn = shadowFor('accounts.reads', 'on');
    const svcPublic = new AccountsService(attachSqlFake(prisma), attachSqlFake(prisma) as never, flagsOff(), shadowOn);
    const repoPublic = { findAll: jest.fn(async () => [row]) };
    (svcPublic as never as { drizzleReads: unknown }).drizzleReads = repoPublic;
    await svcPublic.findAll();
    await shadowOn.drain();
    expect(repoPublic.findAll).not.toHaveBeenCalled();

    const events: unknown[] = [];
    const shadow = shadowFor('accounts.reads', 'on', (e) => events.push(e));
    const svc = new AccountsService(attachSqlFake(prisma), attachSqlFake(prisma) as never, flagsOff(), shadow);
    const repo = {
      findAll: jest.fn(async () => [row]),
      findOne: jest.fn(async () => row),
      findAllForChart: jest.fn(async () => [row]),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    await inTenant(() => svc.findAll('asset'));
    await expect(inTenant(() => svc.findOne('a1'))).resolves.toBe(row);
    await expect(inTenant(() => svc.getChartOfAccounts())).resolves.toEqual([
      { ...row, children: [] },
    ]);
    await shadow.drain();
    expect(repo.findAll).toHaveBeenCalledWith(TENANT, 'asset');
    expect(repo.findOne).toHaveBeenCalledWith(TENANT, 'a1');
    expect(repo.findAllForChart).toHaveBeenCalledWith(TENANT);
    expect(events).toHaveLength(0);
  });

  it('financial-periods/opening-balances/cod-mismatch ON: zero-diff', async () => {
    const period = { id: 'p1', isClosed: false };
    const fpShadow = shadowFor('financial-periods.reads', 'on');
    const fp = new FinancialPeriodsService(
      {
        financialPeriod: {
          findMany: jest.fn(async () => [period]),
          findFirst: jest.fn(async () => period),
        },
      } as never,
      undefined,
      flagsOff(),
      fpShadow,
    );
    const fpRepo = {
      listPeriods: jest.fn(async () => [period]),
      findPeriod: jest.fn(async () => period),
    };
    (fp as never as { drizzleReads: unknown }).drizzleReads = fpRepo;
    await expect(inTenant(() => fp.findAll())).resolves.toEqual([period]);
    await expect(inTenant(() => fp.findOne('p1'))).resolves.toBe(period);
    await fpShadow.drain();
    expect(fpRepo.listPeriods).toHaveBeenCalledWith(TENANT);
    expect(fpRepo.findPeriod).toHaveBeenCalledWith(TENANT, 'p1');

    const balance = { id: 'b1', debit: '10.00', account: { id: 'a1' } };
    const obShadow = shadowFor('opening-balances.reads', 'on');
    const ob = new OpeningBalancesService(
      {
        openingBalance: { findMany: jest.fn(async () => [balance]) },
      } as never,
      undefined,
      flagsOff(),
      obShadow,
    );
    const obRepo = { getBalances: jest.fn(async () => [balance]) };
    (ob as never as { drizzleReads: unknown }).drizzleReads = obRepo;
    await expect(inTenant(() => ob.getBalances('p1'))).resolves.toEqual([
      balance,
    ]);
    await obShadow.drain();
    expect(obRepo.getBalances).toHaveBeenCalledWith(TENANT, 'p1');

    const alert = { id: 'c1', orderId: 'o1', status: 'open' };
    const codShadow = shadowFor('cod-mismatch.reads', 'on');
    const cod = new CodMismatchService(
      {
        codMismatchAlert: { findMany: jest.fn(async () => [alert]) },
      } as never,
      undefined,
      flagsOff(),
      codShadow,
    );
    const codRepo = { listForOrder: jest.fn(async () => [alert]) };
    (cod as never as { drizzleReads: unknown }).drizzleReads = codRepo;
    await expect(inTenant(() => cod.listForOrder('o1'))).resolves.toEqual([
      alert,
    ]);
    await codShadow.drain();
    expect(codRepo.listForOrder).toHaveBeenCalledWith(TENANT, 'o1');
  });

  it('refunds ON: hashed diff only, raw amount never logged', async () => {
    const row = { id: 'r1', amount: '777.77', status: 'pending' };
    const events: unknown[] = [];
    const shadow = shadowFor('refunds.reads', 'on', (e) => events.push(e));
    const svc = new RefundsService(
      {
        refund: {
          findMany: jest.fn(async () => [row]),
          count: jest.fn(async () => 1),
          findFirst: jest.fn(async () => row),
        },
      } as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      listRefunds: jest.fn(async () => ({
        data: [{ ...row, amount: '888.88' }],
        total: 1,
      })),
      refundById: jest.fn(async () => row),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    const result = await inTenant(() => svc.findAll({}));
    expect(result.data[0].amount).toBe('777.77');
    await expect(inTenant(() => svc.findOne('r1'))).resolves.toBe(row);
    await shadow.drain();
    expect(repo.listRefunds).toHaveBeenCalledWith(
      TENANT,
      { status: undefined, orderId: undefined },
      1,
      10,
    );
    expect(repo.refundById).toHaveBeenCalledWith(TENANT, 'r1');
    expect(events).toHaveLength(1);
    const serialized = JSON.stringify(events[0]);
    expect(serialized).not.toContain('777.77');
    expect(serialized).not.toContain('888.88');
    expect(serialized).toContain('prismaHash');
    expect(serialized).not.toContain(TENANT);
  });

  it('purchases ON: repo compared zero-diff; summary after compare', async () => {
    const row = { id: 'pu1', items: [], grns: [], total: '50.00' };
    const shadow = shadowFor('purchases.reads', 'on');
    const svc = new PurchasesService(
      {
        purchase: {
          findMany: jest.fn(async () => [row]),
          count: jest.fn(async () => 1),
          findFirst: jest.fn(async () => row),
        },
      } as never,
      {} as never,
      {} as never,
      undefined,
      flagsOff(),
      undefined,
      undefined,
      shadow,
    );
    const repo = {
      findAll: jest.fn(async () => ({ data: [row], total: 1 })),
      findOne: jest.fn(async () => row),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(inTenant(() => svc.findAll())).resolves.toEqual({
      data: [row],
      meta: { total: 1, page: 1, perPage: 10, totalPages: 1 },
    });
    const one = await inTenant(() => svc.findOne('pu1'));
    expect(one.id).toBe('pu1');
    expect(one.summary).toBeDefined();
    await shadow.drain();
    expect(repo.findAll).toHaveBeenCalledWith(
      TENANT,
      1,
      10,
      undefined,
      undefined,
      undefined,
    );
    expect(repo.findOne).toHaveBeenCalledWith(TENANT, 'pu1');
  });
});
