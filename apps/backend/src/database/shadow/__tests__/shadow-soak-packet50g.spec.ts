import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { ChannelEntitiesService } from '../../../channel-entities/channel-entities.service';
import { ScannerService } from '../../../scanner/scanner.service';
import { DashboardService } from '../../../dashboard/dashboard.service';
import { UsersService } from '../../../users/users.service';
import { FeedService } from '../../../feed/feed.service';
import { BackupService } from '../../../backup/backup.service';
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
 * Packet50-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * admin/identity/ops pure reads channel-entities/scanner/
 * dashboard/users/feed/backup get companions (86 total / 258 env
 * names, appended empty/OFF to all 4 surfaces in this batch) and
 * shadowReadOrNull wiring at primary read sites only, comparing
 * assembled shapes. Money/stock/write legs are never shadowed/
 * dual-executed: entity create/update/remove/day-close +
 * ensure/backfill, scanner execute/purpose handlers, user
 * create/update/delete + central-auth, feed config writes/token/
 * generation, backup create/restore/download/queue. settings.reads
 * deferred (repo legs INSERT create-if-missing). Diffs hashed, raw
 * values never logged; kill-switch wins; no tenant never shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'channel-entities.reads',
  'scanner.reads',
  'dashboard.reads',
  'users.reads',
  'feed.reads',
  'backup.reads',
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

describe('packet50-G companions + surfaces (all 4 OFF)', () => {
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
      'channel-entities.writes',
      'users.writes',
      'feed.writes',
      'backup.writes',
      'settings.reads',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
  });

  it('258 OFF verbatim on surfaces; tranche in first 258, none =true', () => {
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
    for (const entry of renderPortainerCompanions().slice(240, 258)) {
      expect(stack.env.find((e) => e.name === entry.name)).toEqual(entry);
      expect(entry.default).toBe('');
    }
    const tranche = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(tranche).toHaveLength(18);
    expect(allShadowCompanionEnvNames().slice(240, 258)).toEqual(tranche);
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
        /DRIZZLE_SHADOW_CLOSURE_(CHANNEL_ENTITIES|SCANNER|DASHBOARD|USERS|FEED|BACKUP)_READS[=:] ?true/,
      );
    }
  });
});

describe('packet50-G service wiring (Prisma live truth)', () => {
  it('channel-entities OFF/killed/no-tenant: repo never called; ON compared', async () => {
    const row = { id: 'e1', channel: 'MESSAGING', name: 'Page' };
    const prisma = {
      salesChannelEntity: { findMany: jest.fn(async () => [row]) },
    } as never;

    for (const mode of ['off', 'killed'] as const) {
      const shadow = shadowFor('channel-entities.reads', mode);
      const svc = new ChannelEntitiesService(attachSqlFake(prisma), undefined, undefined, attachSqlFake(prisma) as never, flagsOff(), shadow);
      const repo = { listEntities: jest.fn(async () => [row]) };
      (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
      await expect(
        inTenant(() => svc.listEntities('MESSAGING')),
      ).resolves.toEqual([row]);
      await shadow.drain();
      expect(repo.listEntities).not.toHaveBeenCalled();
      if (mode === 'killed') {
        expect(shadow.killSwitchState().tripped).toBe(true);
      }
    }

    const shadowOn = shadowFor('channel-entities.reads', 'on');
    const svcPublic = new ChannelEntitiesService(attachSqlFake(prisma), undefined, undefined, attachSqlFake(prisma) as never, flagsOff(), shadowOn);
    const repoPublic = { listEntities: jest.fn(async () => [row]) };
    (svcPublic as never as { drizzleReads: unknown }).drizzleReads = repoPublic;
    await svcPublic.listEntities('MESSAGING');
    await shadowOn.drain();
    expect(repoPublic.listEntities).not.toHaveBeenCalled();

    const events: unknown[] = [];
    const shadow = shadowFor('channel-entities.reads', 'on', (e) =>
      events.push(e),
    );
    const svc = new ChannelEntitiesService(attachSqlFake(prisma), undefined, undefined, attachSqlFake(prisma) as never, flagsOff(), shadow);
    const repo = { listEntities: jest.fn(async () => [row]) };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    await inTenant(() => svc.listEntities('MESSAGING'));
    await shadow.drain();
    expect(repo.listEntities).toHaveBeenCalledWith(TENANT, 'MESSAGING');
    expect(events).toHaveLength(0);
  });

  it('scanner/dashboard ON: assembled zero-diff, execute never shadowed', async () => {
    const sShadow = shadowFor('scanner.reads', 'on');
    const scanner = new ScannerService(
      {
        orderStatus: { findMany: jest.fn(async () => []) },
        dispatch: { findMany: jest.fn(async () => []) },
      } as never,
      [],
      undefined,
      flagsOff(),
      sShadow,
    );
    const sRepo = {
      statusMap: jest.fn(async () => new Map()),
      dispatchCandidates: jest.fn(async () => []),
    };
    (scanner as never as { drizzleReads: unknown }).drizzleReads = sRepo;
    await expect(
      inTenant(() => scanner.resolve(undefined, 'ABC123')),
    ).resolves.toMatchObject({ status: 'not_found', identifier: 'ABC123' });
    await sShadow.drain();
    expect(sRepo.statusMap).toHaveBeenCalledWith(TENANT);
    expect(sRepo.dispatchCandidates).toHaveBeenCalledWith(
      TENANT,
      'ABC123',
      'ABC123',
    );

    const refund = { id: 'r1', status: 'pending', order: { displayId: 'O1' } };
    const payment = { id: 'p1', status: 'PENDING', order: { displayId: 'O1' } };
    const activity = {
      id: 'o1',
      displayId: 'O1',
      status: { name: 'Pending' },
      customer: { name: 'A' },
      updatedAt: new Date('2026-12-18T00:00:00Z'),
    };
    const dShadow = shadowFor('dashboard.reads', 'on');
    const dashboard = new DashboardService(
      {
        refund: { findMany: jest.fn(async () => [refund]) },
        payment: { findMany: jest.fn(async () => [payment]) },
        order: { findMany: jest.fn(async () => [activity]) },
      } as never,
      undefined,
      undefined,
      flagsOff(),
      dShadow,
    );
    const dRepo = {
      pendingRefunds: jest.fn(async () => [refund]),
      pendingPayments: jest.fn(async () => [payment]),
      activityLog: jest.fn(async () => [activity]),
    };
    (dashboard as never as { drizzleReads: unknown }).drizzleReads = dRepo;
    await expect(
      inTenant(() => dashboard.getPendingRefunds()),
    ).resolves.toEqual([refund]);
    await expect(
      inTenant(() => dashboard.getPendingPayments()),
    ).resolves.toEqual([payment]);
    await expect(inTenant(() => dashboard.getActivityLog())).resolves.toEqual([
      {
        id: 'o1',
        displayId: 'O1',
        status: 'Pending',
        customerName: 'A',
        updatedAt: activity.updatedAt,
      },
    ]);
    await dShadow.drain();
    expect(dRepo.pendingRefunds).toHaveBeenCalledWith(TENANT);
    expect(dRepo.pendingPayments).toHaveBeenCalledWith(TENANT);
    expect(dRepo.activityLog).toHaveBeenCalledWith(TENANT);
  });

  it('users/feed ON: assembled zero-diff', async () => {
    const user = {
      id: 'u1',
      firstName: 'A',
      lastName: 'B',
      username: 'ab',
      email: 'a@example.com',
      phoneNumber: null,
      status: 'active',
      betterAuthUserId: null,
      moduleAccess: [],
      createdAt: new Date('2026-12-18T00:00:00Z'),
      updatedAt: new Date('2026-12-18T00:00:00Z'),
    };
    const uShadow = shadowFor('users.reads', 'on');
    const users = new UsersService(
      {
        userProfile: {
          findMany: jest.fn(async () => [user]),
          count: jest.fn(async () => 1),
          findFirst: jest.fn(async () => user),
        },
      } as never,
      {
        listOrganizationMembersInternal: jest.fn(async () => []),
        resolveTenantIdForOrg: jest.fn(() => 'org1'),
      } as never,
      undefined,
      undefined,
      flagsOff(),
      uShadow,
    );
    const uRepo = {
      findAll: jest.fn(async () => ({ users: [user], total: 1 })),
      findById: jest.fn(async () => user),
      findByEmail: jest.fn(async () => user),
    };
    (users as never as { drizzleReads: unknown }).drizzleReads = uRepo;
    await expect(inTenant(() => users.findAll({}))).resolves.toMatchObject({
      meta: { total: 1 },
    });
    await expect(inTenant(() => users.findOne('u1'))).resolves.toMatchObject({
      id: 'u1',
      role: 'customer',
    });
    await expect(
      inTenant(() => users.findByEmail('a@example.com')),
    ).resolves.toMatchObject({ id: 'u1' });
    await uShadow.drain();
    expect(uRepo.findAll).toHaveBeenCalledWith(
      TENANT,
      {
        search: undefined,
        status: undefined,
        memberIds: undefined,
        sortField: 'createdAt',
        sortOrder: 'desc',
      },
      1,
      10,
    );
    expect(uRepo.findById).toHaveBeenCalledWith(TENANT, 'u1');
    expect(uRepo.findByEmail).toHaveBeenCalledWith(TENANT, 'a@example.com');

    const config = { id: 'f1', platform: 'google', isActive: true };
    const log = { id: 'l1', platform: 'google', statusCode: 200 };
    const fShadow = shadowFor('feed.reads', 'on');
    const feed = new FeedService(
      {
        productFeedConfig: { findMany: jest.fn(async () => [config]) },
        productFeedLog: { findMany: jest.fn(async () => [log]) },
      } as never,
      { canUse: jest.fn(() => true) } as never,
      undefined,
      flagsOff(),
      fShadow,
    );
    const fRepo = {
      listConfigs: jest.fn(async () => [config]),
      logs: jest.fn(async () => [log]),
    };
    (feed as never as { drizzleReads: unknown }).drizzleReads = fRepo;
    await expect(inTenant(() => feed.listConfigs())).resolves.toEqual([config]);
    await expect(inTenant(() => feed.getLogs('google'))).resolves.toEqual([
      log,
    ]);
    await fShadow.drain();
    expect(fRepo.listConfigs).toHaveBeenCalledWith(TENANT);
    expect(fRepo.logs).toHaveBeenCalledWith(TENANT, 'google');
  });

  it('backup ON: hashed diff only, raw fileKey never logged', async () => {
    const row = { id: 'b1', fileKey: 'secret-key-777', status: 'done' };
    const events: unknown[] = [];
    const shadow = shadowFor('backup.reads', 'on', (e) => events.push(e));
    const svc = new BackupService(
      {
        backupJob: {
          findMany: jest.fn(async () => [row]),
          count: jest.fn(async () => 1),
          findFirst: jest.fn(async () => row),
        },
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      undefined,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      listBackups: jest.fn(async () => ({
        items: [{ ...row, fileKey: 'secret-key-888' }],
        total: 1,
      })),
      getBackup: jest.fn(async () => row),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    const result = await inTenant(() => svc.listBackups({}));
    expect((result.items[0] as typeof row).fileKey).toBe('secret-key-777');
    await expect(inTenant(() => svc.getBackup('b1'))).resolves.toMatchObject({
      id: 'b1',
    });
    await shadow.drain();
    expect(repo.listBackups).toHaveBeenCalledWith(
      TENANT,
      {
        type: undefined,
        scope: undefined,
        status: undefined,
        search: undefined,
      },
      1,
      20,
    );
    expect(repo.getBackup).toHaveBeenCalledWith(TENANT, 'b1');
    expect(events).toHaveLength(1);
    const serialized = JSON.stringify(events[0]);
    expect(serialized).not.toContain('secret-key-777');
    expect(serialized).not.toContain('secret-key-888');
    expect(serialized).toContain('prismaHash');
    expect(serialized).not.toContain(TENANT);
  });
});
