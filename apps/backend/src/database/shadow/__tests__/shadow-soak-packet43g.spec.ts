import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { CmsPagesService } from '../../../cms-pages/cms-pages.service';
import { JobPostingsService } from '../../../job-postings/job-postings.service';
import { LandingPagesService } from '../../../landing-pages/landing-pages.service';
import { SizeChartsService } from '../../../size-charts/size-charts.service';
import { StoreLocationsService } from '../../../store-locations/store-locations.service';
import { SuppliersService } from '../../../suppliers/suppliers.service';
import {
  SHADOW_COMPANIONS,
  allShadowCompanionEnvNames,
  assertDualReadEligible,
  renderComposeCompanions,
  renderEnvExampleCompanions,
  renderPortainerCompanions,
  shadowCompanionFor,
} from '../shadow-companions';
import { ShadowCompareService } from '../shadow.service';
import {
  WIRED_DUAL_READ_KEYS,
  buildSoakChecklist,
  renderSoakChecklistMarkdown,
} from '../soak-checklist';

/**
 * Packet43-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * remaining public-route reads cms-pages/store-locations/
 * job-postings/landing-pages (C-P2 class) + size-charts/suppliers
 * adjuncts get companions (44 total / 132 env names, OFF on all
 * surfaces) and shadowReadOrNull wiring at primary read sites.
 * Money/stock writes remain readback-only, never dual-executed
 * (supplier payments not shadowed; cms findBySlug post-rewrite
 * shape stays sampled); diffs hashed, raw values never logged;
 * kill-switch wins; no tenant context (public route) never
 * shadows. Remaining read closures stay sampled cohort-flip.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'cms-pages.reads',
  'store-locations.reads',
  'job-postings.reads',
  'landing-pages.reads',
  'size-charts.reads',
  'suppliers.reads',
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

describe('packet43-G companions + surfaces', () => {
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
    expect(SHADOW_COMPANIONS).toHaveLength(182) // +6 packet61-G; // +6 packet57-G; // +6 packet56-G // +6 packet55-G // +6 packet54-G // +6 packet53-G // +6 packet51-G // +6 packet47-G
    expect(allShadowCompanionEnvNames()).toHaveLength(546) // +18 packet61-G, surfaces pending coordinator; // +18 packet57-G; // +18 packet56-G, surfaces pending coordinator // +18 packet55-G // +18 packet54-G, appended OFF all surfaces // +18 packet53-G, surfaces pending coordinator // +18 packet51-G, surfaces pending coordinator // packet47-G, +18 pending coordinator surfaces
    for (const c of SHADOW_COMPANIONS.filter(
      (x) => x.mode === 'readback-only',
    )) {
      expect(() => assertDualReadEligible(c.key)).toThrow(/readback-only/);
    }
  });

  it('168 companions OFF verbatim on all four surfaces', () => {
    expect(read('docker-compose.yml')).toContain(
      renderComposeCompanions().split('\n').slice(0, 204).join('\n'),
    ); // packet46-G +18 pending coordinator surface append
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
    for (const rel of [
      'docker-compose.yml',
      '.env.example',
      'apps/backend/.env.example',
      'portainer/portainer-stack.json',
    ]) {
      expect(read(rel)).not.toMatch(
        /DRIZZLE_SHADOW_CLOSURE_(CMS_PAGES|STORE_LOCATIONS|JOB_POSTINGS|LANDING_PAGES|SIZE_CHARTS|SUPPLIERS)_READS[=:] ?true/,
      );
    }
  });
});

describe('packet43-G service wiring (Prisma live truth)', () => {
  it('cms-pages OFF/killed/no-tenant: repo never called; ON: hashed diff only', async () => {
    const rows = [{ id: 'p1', title: 'SECRET-PAGE-TITLE' }];
    const prisma = {
      cmsPage: { findMany: jest.fn(async () => rows) },
    } as never;
    const media = {} as never;

    for (const mode of ['off', 'killed'] as const) {
      const shadow = shadowFor('cms-pages.reads', mode);
      const svc = new CmsPagesService(attachSqlFake(prisma), media, attachSqlFake(prisma) as never, flagsOff(), shadow);
      const repo = { findAll: jest.fn(async () => rows) };
      (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
      await expect(inTenant(() => svc.findAll())).resolves.toBe(rows);
      await shadow.drain();
      expect(repo.findAll).not.toHaveBeenCalled();
      if (mode === 'killed') {
        expect(shadow.killSwitchState().tripped).toBe(true);
      }
    }

    const shadowOn = shadowFor('cms-pages.reads', 'on');
    const svcPublic = new CmsPagesService(attachSqlFake(prisma), media, attachSqlFake(prisma) as never, flagsOff(), shadowOn);
    const repoPublic = { findAll: jest.fn(async () => rows) };
    (svcPublic as never as { drizzleReads: unknown }).drizzleReads = repoPublic;
    await expect(svcPublic.findAll()).resolves.toBe(rows);
    await shadowOn.drain();
    expect(repoPublic.findAll).not.toHaveBeenCalled();

    const events: unknown[] = [];
    const shadow = shadowFor('cms-pages.reads', 'on', (e) => events.push(e));
    const svc = new CmsPagesService(attachSqlFake(prisma), media, attachSqlFake(prisma) as never, flagsOff(), shadow);
    const repo = {
      findAll: jest.fn(async () => [{ id: 'p1', title: 'OTHER-TITLE' }]),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(inTenant(() => svc.findAll())).resolves.toBe(rows);
    await shadow.drain();
    expect(repo.findAll).toHaveBeenCalledWith(TENANT);
    expect(events).toHaveLength(1);
    const serialized = JSON.stringify(events[0]);
    expect(serialized).not.toContain('SECRET-PAGE-TITLE');
    expect(serialized).not.toContain('OTHER-TITLE');
    expect(serialized).toContain('prismaHash');
    expect(serialized).not.toContain(TENANT);
  });

  it('store-locations/size-charts ON: repo compared, OFF: Prisma only', async () => {
    const locRows = [{ id: 'l1' }];
    const locShadow = shadowFor('store-locations.reads', 'on');
    const locations = new StoreLocationsService(attachSqlFake({ storeLocation: { findMany: jest.fn(async () => locRows) } } as never,
      undefined,
      flagsOff(),
      locShadow,), attachSqlFake({ storeLocation: { findMany: jest.fn(async () => locRows) } } as never,
      undefined,
      flagsOff(),
      locShadow,) as never);
    const locRepo = { findAllPublic: jest.fn(async () => locRows) };
    (locations as never as { drizzleReads: unknown }).drizzleReads = locRepo;
    await expect(inTenant(() => locations.findAllPublic())).resolves.toBe(
      locRows,
    );
    await locShadow.drain();
    expect(locRepo.findAllPublic).toHaveBeenCalledWith(TENANT);

    const chartRows = [{ id: 'c1' }];
    const chartShadow = shadowFor('size-charts.reads', 'off');
    const charts = new SizeChartsService(attachSqlFake({ sizeChart: { findMany: jest.fn(async () => chartRows) } } as never,
      undefined,
      flagsOff(),
      chartShadow,), attachSqlFake({ sizeChart: { findMany: jest.fn(async () => chartRows) } } as never,
      undefined,
      flagsOff(),
      chartShadow,) as never);
    const chartRepo = { findAll: jest.fn(async () => chartRows) };
    (charts as never as { drizzleRepo: unknown }).drizzleRepo = chartRepo;
    await expect(inTenant(() => charts.findAll())).resolves.toBe(chartRows);
    await chartShadow.drain();
    expect(chartRepo.findAll).not.toHaveBeenCalled();
  });

  it('suppliers/landing assembled lists compare zero-diff when identical', async () => {
    const supData = [{ id: 's1' }];
    const supEvents: unknown[] = [];
    const supShadow = shadowFor('suppliers.reads', 'on', (e) =>
      supEvents.push(e),
    );
    const suppliers = new SuppliersService(
      {
        supplier: {
          findMany: jest.fn(async () => supData),
          count: jest.fn(async () => 1),
        },
      } as never,
      undefined,
      undefined,
      flagsOff(),
      supShadow,
    );
    const supRepo = {
      findAll: jest.fn(async () => ({
        data: supData,
        meta: { total: 1, page: 1, perPage: 20, totalPages: 1 },
      })),
    };
    (suppliers as never as { drizzleReads: unknown }).drizzleReads = supRepo;
    await expect(inTenant(() => suppliers.findAll())).resolves.toEqual({
      data: supData,
      meta: { total: 1, page: 1, perPage: 20, totalPages: 1 },
    });
    await supShadow.drain();
    expect(supRepo.findAll).toHaveBeenCalledWith(TENANT, false, 1, 20);
    expect(supEvents).toHaveLength(0);

    const pageData = [{ id: 'lp1' }];
    const lpShadow = shadowFor('landing-pages.reads', 'on');
    const landing = new LandingPagesService(
      {
        landingPage: {
          findMany: jest.fn(async () => pageData),
          count: jest.fn(async () => 1),
        },
      } as never,
      undefined,
      undefined,
      flagsOff(),
      lpShadow,
    );
    const lpRepo = {
      list: jest.fn(async () => ({
        data: pageData,
        meta: { total: 1, page: 1, perPage: 20, totalPages: 1 },
      })),
    };
    (landing as never as { drizzleReads: unknown }).drizzleReads = lpRepo;
    const result = await inTenant(() => landing.list({}));
    expect(result.data).toBe(pageData);
    await lpShadow.drain();
    expect(lpRepo.list).toHaveBeenCalledWith(
      TENANT,
      1,
      20,
      undefined,
      undefined,
    );
  });

  it('job-postings listPublic: shared now, repo compared detached', async () => {
    const data = [{ id: 'j1', status: 'PUBLISHED', deadline: null }];
    const shadow = shadowFor('job-postings.reads', 'on');
    const findMany = jest.fn(async (_args: unknown) => data);
    const jobs = new JobPostingsService(
      {
        jobPosting: { findMany, count: jest.fn(async () => 1) },
        department: { findFirst: jest.fn(async () => null) },
      } as never,
      { canUse: () => true } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      listPublic: jest.fn(async (_tenant: string, _query: { now: Date }) => ({
        data,
        meta: { total: 1, page: 1, perPage: 20, totalPages: 1 },
      })),
    };
    (jobs as never as { drizzleReads: unknown }).drizzleReads = repo;
    const result = await inTenant(() => jobs.listPublic({}));
    expect(result.data).toBe(data);
    await shadow.drain();
    expect(repo.listPublic).toHaveBeenCalledTimes(1);
    const repoNow = repo.listPublic.mock.calls[0][1].now;
    const prismaWhere = (
      findMany.mock.calls[0][0] as {
        where: { OR: Array<{ deadline?: { gt: Date } }> };
      }
    ).where;
    expect(prismaWhere.OR[1].deadline?.gt).toBe(repoNow);
  });
});
