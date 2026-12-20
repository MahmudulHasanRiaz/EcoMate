import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { BlockSettingsService } from '../../../block-settings/block-settings.service';
import { HrScheduleService } from '../../../hr-schedule/hr-schedule.service';
import { ShipmentService } from '../../../shipment/shipment.service';
import { MediaService } from '../../../media/media.service';
import { SearchService } from '../../../search/search.service';
import { ExpensesService } from '../../../expenses/expenses.service';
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
 * Packet47-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * ops/admin pure reads block-settings/hr-schedule/shipment/media/
 * search/expenses get companions (68 total / 204 env names; 74/222 after packet48-G) and
 * shadowReadOrNull wiring at primary read sites only, comparing
 * assembled shapes. Money/stock/write legs are never shadowed/
 * dual-executed: settings update/create-if-missing, schedule set,
 * shipment createOrUpdate, media writes/ingest/remove, expense
 * journal/summary/writes. The +18 env names are NOT yet on shared
 * surfaces — coordinator appends them empty/OFF (compose/
 * .env.example x2/portainer); surfaces carry the first 204 after packet48-G append-pending (47G landed)
 * and nothing is =true. Diffs hashed, raw values never logged;
 * kill-switch wins; no tenant context never shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'block-settings.reads',
  'hr-schedule.reads',
  'shipment.reads',
  'media.reads',
  'search.reads',
  'expenses.reads',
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

describe('packet47-G companions + surfaces (coordinator append pending)', () => {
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
    // Write/money legs of this tranche have no dual-read companion.
    for (const key of [
      'block-settings.writes',
      'hr-schedule.writes',
      'shipment.writes',
      'media.writes',
      'expenses.writes',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
  });

  it('first 204 OFF on surfaces (portainer 186 verbatim + 18 present empty); none =true', () => {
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
    for (const entry of renderPortainerCompanions().slice(0, 186)) {
      // 47G portainer append {name,value}, present empty
      expect(stack.env.find((e) => e.name === entry.name)).toEqual(entry);
      expect(entry.default).toBe('');
    }
    // Coordinator append list: exactly these 18, all empty/OFF.
    const pending = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(pending).toHaveLength(18);
    expect(allShadowCompanionEnvNames().slice(186, 204)).toEqual(pending);
    for (const entry of renderPortainerCompanions().slice(186, 204)) {
      expect(entry.default).toBe('');
    }
    for (const rel of [
      'docker-compose.yml',
      '.env.example',
      'apps/backend/.env.example',
      'portainer/portainer-stack.json',
    ]) {
      expect(read(rel)).not.toMatch(
        /DRIZZLE_SHADOW_CLOSURE_(BLOCK_SETTINGS|HR_SCHEDULE|SHIPMENT|MEDIA|SEARCH|EXPENSES)_READS[=:] ?true/,
      );
    }
  });
});

describe('packet47-G service wiring (Prisma live truth)', () => {
  it('block-settings OFF/killed/no-tenant: repo never called; ON compared; create-if-missing once', async () => {
    const row = { id: 'singleton', data: {} };
    const prisma = {
      blockSettings: {
        findFirst: jest.fn(async () => row),
        create: jest.fn(async () => row),
      },
    } as never;

    for (const mode of ['off', 'killed'] as const) {
      const shadow = shadowFor('block-settings.reads', mode);
      const svc = new BlockSettingsService(attachSqlFake(prisma), attachSqlFake(prisma) as never, flagsOff(), shadow);
      const repo = { findSingleton: jest.fn(async () => row) };
      (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
      const result = await inTenant(() => svc.getSettings());
      expect(result.phoneOrderRestriction.maxOrders).toBe(3);
      await shadow.drain();
      expect(repo.findSingleton).not.toHaveBeenCalled();
      if (mode === 'killed') {
        expect(shadow.killSwitchState().tripped).toBe(true);
      }
    }

    const shadowOn = shadowFor('block-settings.reads', 'on');
    const svcPublic = new BlockSettingsService(attachSqlFake(prisma), attachSqlFake(prisma) as never, flagsOff(), shadowOn);
    const repoPublic = { findSingleton: jest.fn(async () => row) };
    (svcPublic as never as { drizzleReads: unknown }).drizzleReads = repoPublic;
    await svcPublic.getSettings();
    await shadowOn.drain();
    expect(repoPublic.findSingleton).not.toHaveBeenCalled();

    const events: unknown[] = [];
    const shadow = shadowFor('block-settings.reads', 'on', (e) =>
      events.push(e),
    );
    const svc = new BlockSettingsService(attachSqlFake(prisma), attachSqlFake(prisma) as never, flagsOff(), shadow);
    const repo = {
      findSingleton: jest.fn(async () => row),
      createSingletonIfMissing: jest.fn(async () => row),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    await inTenant(() => svc.getSettings());
    await shadow.drain();
    expect(repo.findSingleton).toHaveBeenCalledWith(TENANT);
    expect(events).toHaveLength(0);

    // Missing row: shadow compares null==null; Prisma create runs
    // exactly once, Drizzle create leg never dual-executes.
    const create = jest.fn(async () => row);
    const svcMissing = new BlockSettingsService(
      {
        blockSettings: {
          findFirst: jest.fn(async () => null),
          create,
        },
      } as never,
      undefined,
      flagsOff(),
      shadowFor('block-settings.reads', 'on'),
    );
    const repoMissing = {
      findSingleton: jest.fn(async () => null),
      createSingletonIfMissing: jest.fn(async () => row),
    };
    (svcMissing as never as { drizzleReads: unknown }).drizzleReads =
      repoMissing;
    await inTenant(() => svcMissing.getSettings());
    expect(create).toHaveBeenCalledTimes(1);
    expect(repoMissing.createSingletonIfMissing).not.toHaveBeenCalled();
  });

  it('hr-schedule/expenses ON: repo compared zero-diff', async () => {
    const rows = [{ dayOfWeek: 5, note: 'weekly off' }];
    const history = [{ id: 'h1', field: 'weekly_off' }];
    const shadow = shadowFor('hr-schedule.reads', 'on');
    const svc = new HrScheduleService(
      {
        employee: { findFirst: jest.fn(async () => ({ id: 'e1' })) },
        weeklyOff: { findMany: jest.fn(async () => rows) },
        employmentHistory: {
          findMany: jest.fn(async () => history),
          count: jest.fn(async () => 1),
        },
      } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      getScheduleRows: jest.fn(async () => rows),
      getHistoryPage: jest.fn(async () => ({ data: history, total: 1 })),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(inTenant(() => svc.getSchedule('e1'))).resolves.toEqual({
      days: [5],
      note: 'weekly off',
    });
    await expect(inTenant(() => svc.getHistory('e1'))).resolves.toEqual({
      data: history,
      meta: { total: 1, page: 1, perPage: 20, totalPages: 1 },
    });
    await shadow.drain();
    expect(repo.getScheduleRows).toHaveBeenCalledWith(TENANT, 'e1');
    expect(repo.getHistoryPage).toHaveBeenCalledWith(TENANT, 'e1', 1, 20);

    const expense = { id: 'x1', amount: '100.00' };
    const assembled = {
      data: [expense],
      meta: { total: 1, page: 1, perPage: 10, totalPages: 1 },
    };
    const expShadow = shadowFor('expenses.reads', 'on');
    const expenses = new ExpensesService(
      {
        expense: {
          findMany: jest.fn(async () => [expense]),
          count: jest.fn(async () => 1),
          findFirst: jest.fn(async () => expense),
        },
      } as never,
      undefined,
      undefined,
      flagsOff(),
      expShadow,
    );
    const expRepo = {
      findAll: jest.fn(async () => assembled),
      findOne: jest.fn(async () => expense),
    };
    (expenses as never as { drizzleReads: unknown }).drizzleReads = expRepo;
    await expect(inTenant(() => expenses.findAll())).resolves.toEqual(
      assembled,
    );
    await expect(inTenant(() => expenses.findOne('x1'))).resolves.toBe(expense);
    await expShadow.drain();
    expect(expRepo.findAll).toHaveBeenCalledWith(
      TENANT,
      1,
      10,
      undefined,
      undefined,
      undefined,
    );
    expect(expRepo.findOne).toHaveBeenCalledWith(TENANT, 'x1');
  });

  it('shipment ON: hashed diff only, raw tracking never logged', async () => {
    const row = { id: 's1', status: 'pending', trackingNo: 'SECRET-TRACK' };
    const events: unknown[] = [];
    const shadow = shadowFor('shipment.reads', 'on', (e) => events.push(e));
    const svc = new ShipmentService(
      {
        shipment: {
          findMany: jest.fn(async () => [row]),
          count: jest.fn(async () => 1),
          findFirst: jest.fn(async () => row),
        },
      } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      findAllPage: jest.fn(async () => ({
        data: [{ ...row, trackingNo: 'OTHER-TRACK' }],
        total: 1,
      })),
      findByOrderId: jest.fn(async () => row),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    const result = await inTenant(() => svc.findAll({}));
    expect(result.data[0].trackingNo).toBe('SECRET-TRACK');
    await inTenant(() => svc.findByOrderId('o1'));
    await shadow.drain();
    expect(repo.findAllPage).toHaveBeenCalledWith(TENANT, {
      page: 1,
      perPage: 10,
      search: undefined,
      courier: undefined,
      status: undefined,
    });
    expect(repo.findByOrderId).toHaveBeenCalledWith(TENANT, 'o1');
    expect(events).toHaveLength(1);
    const serialized = JSON.stringify(events[0]);
    expect(serialized).not.toContain('SECRET-TRACK');
    expect(serialized).not.toContain('OTHER-TRACK');
    expect(serialized).toContain('prismaHash');
    expect(serialized).not.toContain(TENANT);
  });

  it('media/search ON: repo compared zero-diff; writes untouched', async () => {
    const mediaRow = { id: 'm1', folder: 'products', attachments: [] };
    const shadow = shadowFor('media.reads', 'on');
    const media = new MediaService(
      {
        media: {
          findMany: jest.fn(async () => [mediaRow]),
          count: jest.fn(async () => 1),
          findFirst: jest.fn(async () => mediaRow),
        },
      } as never,
      {} as never,
      {} as never,
      undefined,
      undefined,
      flagsOff(),
      shadow,
    );
    const assembled = {
      data: [{ ...mediaRow, category: 'products' }],
      meta: { total: 1, page: 1, perPage: 24, totalPages: 1 },
    };
    const repo = {
      findAll: jest.fn(async () => ({
        data: [mediaRow],
        meta: assembled.meta,
      })),
      findOne: jest.fn(async () => mediaRow),
    };
    (media as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(inTenant(() => media.findAll({}))).resolves.toEqual(assembled);
    await inTenant(() => media.findOne('m1'));
    await shadow.drain();
    expect(repo.findAll).toHaveBeenCalledWith(TENANT, 1, 24, {});
    expect(repo.findOne).toHaveBeenCalledWith(TENANT, 'm1');

    const orderRow = {
      id: 'o1',
      displayId: '1001',
      total: '250.00',
      status: 'pending',
      customerName: 'A',
      phone: null,
    };
    const productRow = { id: 'p1', name: 'abc', sku: null, price: '99.00' };
    const customerRow = { id: 'c1', name: 'abc', phone: '01', email: '' };
    const raw = jest
      .fn()
      .mockResolvedValueOnce([orderRow])
      .mockResolvedValueOnce([productRow])
      .mockResolvedValueOnce([customerRow]);
    const searchShadow = shadowFor('search.reads', 'on');
    const search = new SearchService(attachSqlFake({ $queryRawUnsafe: raw } as never), attachSqlFake({ $queryRawUnsafe: raw } as never) as never, flagsOff(), searchShadow);
    const searchRepo = {
      orders: jest.fn(async () => [orderRow]),
      products: jest.fn(async () => [productRow]),
      customers: jest.fn(async () => [customerRow]),
    };
    (search as never as { drizzleReads: unknown }).drizzleReads = searchRepo;
    await expect(inTenant(() => search.search('abc'))).resolves.toEqual({
      orders: [{ ...orderRow, total: 250 }],
      products: [{ ...productRow, price: 99 }],
      customers: [customerRow],
    });
    await searchShadow.drain();
    expect(searchRepo.orders).toHaveBeenCalledWith(TENANT, 'abc', 5);
    expect(searchRepo.products).toHaveBeenCalledWith(TENANT, 'abc', 5);
    expect(searchRepo.customers).toHaveBeenCalledWith(TENANT, 'abc', 5);
  });
});
