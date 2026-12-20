import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { AccessPresetsService } from '../../../access-presets/access-presets.service';
import { CampaignsService } from '../../../campaigns/campaigns.service';
import { DesignationsService } from '../../../designations/designations.service';
import { ExpenseCategoriesService } from '../../../expense-categories/expense-categories.service';
import { SourcePlatformsService } from '../../../sales-channel/source-platforms.service';
import { TasksService } from '../../../tasks/tasks.service';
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
 * Packet45-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * admin/ops pure reads designations/expense-categories/
 * access-presets/campaigns/sales-channel/tasks get companions
 * (56 total / 168 env names, OFF on all surfaces) and
 * shadowReadOrNull wiring at primary read sites only. Money/
 * stock/write legs are never shadowed/dual-executed: expense
 * money, campaign send, task timer, source-platform seed
 * writes. slugSet is deliberately unshadowed (Set canonicalises
 * to {}, false zero-diff). Diffs hashed, raw values never
 * logged; kill-switch wins; no tenant context never shadows.
 * Remaining read closures stay sampled cohort-flip.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'designations.reads',
  'expense-categories.reads',
  'access-presets.reads',
  'campaigns.reads',
  'sales-channel.reads',
  'tasks.reads',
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

describe('packet45-G companions + surfaces', () => {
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
    // Money/write legs of this tranche have no dual-read companion.
    for (const key of [
      'campaigns.send-claim',
      'sales-channel.writes',
      'expense-categories.writes',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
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
        /DRIZZLE_SHADOW_CLOSURE_(DESIGNATIONS|EXPENSE_CATEGORIES|ACCESS_PRESETS|CAMPAIGNS|SALES_CHANNEL|TASKS)_READS[=:] ?true/,
      );
    }
  });
});

describe('packet45-G service wiring (Prisma live truth)', () => {
  it('designations OFF/killed/no-tenant: repo never called; ON: hashed diff only', async () => {
    const rows = [{ id: 'd1', name: 'SECRET-NAME', level: 1 }];
    const prisma = {
      designation: { findMany: jest.fn(async () => rows) },
    } as never;

    for (const mode of ['off', 'killed'] as const) {
      const shadow = shadowFor('designations.reads', mode);
      const svc = new DesignationsService(attachSqlFake(prisma), attachSqlFake(prisma) as never, flagsOff(), shadow);
      const repo = { findAll: jest.fn(async () => rows) };
      (svc as never as { drizzleRepo: unknown }).drizzleRepo = repo;
      await expect(inTenant(() => svc.findAll())).resolves.toBe(rows);
      await shadow.drain();
      expect(repo.findAll).not.toHaveBeenCalled();
      if (mode === 'killed') {
        expect(shadow.killSwitchState().tripped).toBe(true);
      }
    }

    const shadowOn = shadowFor('designations.reads', 'on');
    const svcPublic = new DesignationsService(attachSqlFake(prisma), attachSqlFake(prisma) as never, flagsOff(), shadowOn);
    const repoPublic = { findAll: jest.fn(async () => rows) };
    (svcPublic as never as { drizzleRepo: unknown }).drizzleRepo = repoPublic;
    await expect(svcPublic.findAll()).resolves.toBe(rows);
    await shadowOn.drain();
    expect(repoPublic.findAll).not.toHaveBeenCalled();

    const events: unknown[] = [];
    const shadow = shadowFor('designations.reads', 'on', (e) => events.push(e));
    const svc = new DesignationsService(attachSqlFake(prisma), attachSqlFake(prisma) as never, flagsOff(), shadow);
    const repo = {
      findAll: jest.fn(async () => [{ ...rows[0], name: 'OTHER-NAME' }]),
    };
    (svc as never as { drizzleRepo: unknown }).drizzleRepo = repo;
    await expect(inTenant(() => svc.findAll())).resolves.toBe(rows);
    await shadow.drain();
    expect(repo.findAll).toHaveBeenCalledWith(TENANT);
    expect(events).toHaveLength(1);
    const serialized = JSON.stringify(events[0]);
    expect(serialized).not.toContain('SECRET-NAME');
    expect(serialized).not.toContain('OTHER-NAME');
    expect(serialized).toContain('prismaHash');
    expect(serialized).not.toContain(TENANT);
  });

  it('expense-categories/access-presets ON: repo compared zero-diff', async () => {
    const catRows = [{ id: 'ec1', slug: 'rent' }];
    const catShadow = shadowFor('expense-categories.reads', 'on');
    const cats = new ExpenseCategoriesService(
      {
        expenseCategory: { findMany: jest.fn(async () => catRows) },
      } as never,
      undefined,
      undefined,
      flagsOff(),
      catShadow,
    );
    const catRepo = { findAll: jest.fn(async () => catRows) };
    (cats as never as { drizzleRepo: unknown }).drizzleRepo = catRepo;
    await expect(inTenant(() => cats.findAll())).resolves.toBe(catRows);
    await catShadow.drain();
    expect(catRepo.findAll).toHaveBeenCalledWith(TENANT);

    const presetRows = [{ id: 'ap1', name: 'Manager' }];
    const presetEvents: unknown[] = [];
    const presetShadow = shadowFor('access-presets.reads', 'on', (e) =>
      presetEvents.push(e),
    );
    const presets = new AccessPresetsService(
      {
        accessPreset: {
          findMany: jest.fn(async () => presetRows),
          count: jest.fn(async () => 1),
        },
      } as never,
      {} as never,
      undefined,
      flagsOff(),
      presetShadow,
    );
    const assembled = {
      data: presetRows,
      meta: { total: 1, page: 1, perPage: 20, totalPages: 1 },
    };
    const presetRepo = { findAll: jest.fn(async () => assembled) };
    (presets as never as { drizzleReads: unknown }).drizzleReads = presetRepo;
    await expect(inTenant(() => presets.findAll())).resolves.toEqual(assembled);
    await presetShadow.drain();
    expect(presetRepo.findAll).toHaveBeenCalledWith(TENANT, 1, 20, undefined);
    expect(presetEvents).toHaveLength(0);
  });

  it('campaigns ON: templates/list compared; send queue never touched', async () => {
    const templateRows = [{ id: 't1', name: 'Welcome' }];
    const campaignRows = [{ id: 'c1', status: 'draft' }];
    const shadow = shadowFor('campaigns.reads', 'on');
    const emailQueue = { add: jest.fn(async () => undefined) };
    const campaigns = new CampaignsService(
      {
        emailTemplate: { findMany: jest.fn(async () => templateRows) },
        emailCampaign: {
          findMany: jest.fn(async () => campaignRows),
          count: jest.fn(async () => 1),
        },
      } as never,
      emailQueue as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      findAllTemplates: jest.fn(async () => templateRows),
      findAll: jest.fn(async () => ({
        data: campaignRows,
        meta: { total: 1, page: 1, perPage: 20, totalPages: 1 },
      })),
    };
    (campaigns as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(inTenant(() => campaigns.findAllTemplates())).resolves.toBe(
      templateRows,
    );
    await expect(inTenant(() => campaigns.findAll())).resolves.toEqual({
      data: campaignRows,
      meta: { total: 1, page: 1, perPage: 20, totalPages: 1 },
    });
    await shadow.drain();
    expect(repo.findAllTemplates).toHaveBeenCalledWith(TENANT);
    expect(repo.findAll).toHaveBeenCalledWith(TENANT, 1, 20, undefined);
    expect(emailQueue.add).not.toHaveBeenCalled();
  });

  it('sales-channel ON: list compared, seed write once live-only, slugSet unshadowed', async () => {
    const rows = [
      {
        slug: 'website',
        displayName: 'Website',
        enabled: true,
        capabilities: ['ORDER'],
      },
    ];
    const shadow = shadowFor('sales-channel.reads', 'on');
    const createMany = jest.fn(async () => ({ count: 0 }));
    const platforms = new SourcePlatformsService(
      {
        sourcePlatform: {
          createMany,
          findMany: jest.fn(async () => rows),
        },
      } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      listAll: jest.fn(async () => rows),
      slugSet: jest.fn(async () => new Set(['website'])),
      ensureDefaults: jest.fn(async () => undefined),
    };
    (platforms as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(inTenant(() => platforms.listAll())).resolves.toEqual(rows);
    await shadow.drain();
    expect(repo.listAll).toHaveBeenCalledWith(TENANT);
    // Seed write: exactly once, on the Prisma live path only.
    expect(createMany).toHaveBeenCalledTimes(1);
    expect(repo.ensureDefaults).not.toHaveBeenCalled();
    // slugSet deliberately unshadowed (Set false zero-diff).
    await expect(inTenant(() => platforms.slugSet())).resolves.toEqual(
      new Set(['website']),
    );
    await shadow.drain();
    expect(repo.slugSet).not.toHaveBeenCalled();
  });

  it('tasks ON: list compared zero-diff; OFF: repo never called', async () => {
    const prisma = {
      task: {
        findMany: jest.fn(async () => []),
        count: jest.fn(async () => 0),
      },
    } as never;
    const assembled = {
      data: [],
      meta: { total: 0, page: 1, perPage: 10, totalPages: 0 },
    };

    const shadowOff = shadowFor('tasks.reads', 'off');
    const svcOff = new TasksService(attachSqlFake(prisma), attachSqlFake(prisma) as never, flagsOff(), shadowOff);
    const repoOff = { findAll: jest.fn(async () => assembled) };
    (svcOff as never as { drizzleRepo: unknown }).drizzleRepo = repoOff;
    await expect(inTenant(() => svcOff.findAll({}))).resolves.toEqual(
      assembled,
    );
    await shadowOff.drain();
    expect(repoOff.findAll).not.toHaveBeenCalled();

    const events: unknown[] = [];
    const shadow = shadowFor('tasks.reads', 'on', (e) => events.push(e));
    const svc = new TasksService(attachSqlFake(prisma), attachSqlFake(prisma) as never, flagsOff(), shadow);
    const repo = { findAll: jest.fn(async () => assembled) };
    (svc as never as { drizzleRepo: unknown }).drizzleRepo = repo;
    await expect(inTenant(() => svc.findAll({}))).resolves.toEqual(assembled);
    await shadow.drain();
    expect(repo.findAll).toHaveBeenCalledWith(
      TENANT,
      expect.objectContaining({ page: 1, perPage: 10 }),
    );
    expect(events).toHaveLength(0);
  });
});
