import { ConfigService } from '@nestjs/config';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { TrackingSettingsService } from '../tracking-settings.service';
import {
  TrackingSettingsDrizzleRepository,
  selectTrackingSettingsRead,
} from '../tracking-settings-drizzle.repository';

/**
 * Packet42-B unit: 'tracking.settings-read' selector + service
 * dual-path shaping (flag OFF = Prisma, context-less = Prisma,
 * enabled-but-unwired throws outside the env-fallback catch,
 * Drizzle error keeps warn + env fallback, empty = absent).
 */
const TENANT = '11111111-1111-4111-8111-111111111111';
const KEY = 'tracking.settings-read';
const REGISTRY = {
  [KEY]: { owner: 'drizzle-migration', description: 't', expiry: 't' },
};
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: KEY }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });

function fakeDb(rows: unknown[] | Error) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const db = {
    withTenant: async (
      _tenantId: string,
      fn: (tx: { query: (s: string, p: unknown[]) => Promise<unknown[]> }) => Promise<unknown>,
    ) =>
      fn({
        query: async (sql: string, params: unknown[]) => {
          calls.push({ sql, params });
          if (rows instanceof Error) throw rows;
          return rows;
        },
      }),
  };
  return { db: db as never, calls };
}

function service(opts: {
  on: boolean;
  rows?: unknown[] | Error;
  prismaValue?: string | null;
  wired?: boolean;
}) {
  const findFirst = jest
    .fn()
    .mockResolvedValue(
      opts.prismaValue === null
        ? null
        : { key: 'k', value: opts.prismaValue ?? 'PRISMA' },
    );
  const prisma = { systemSetting: { findFirst } } as never;
  const config = new ConfigService();
  config.set('ENV_KEY', 'ENVVAL');
  const { db, calls } = fakeDb(opts.rows ?? [{ value: 'DRIZZLE' }]);
  const svc = new TrackingSettingsService(
    prisma,
    config,
    undefined,
    opts.wired === false ? undefined : db,
    flags(opts.on),
  );
  return { svc, findFirst, calls };
}

const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

describe('packet42-B tracking.settings-read', () => {
  it('flag OFF serves Prisma even inside tenant context', async () => {
    const { svc, findFirst, calls } = service({ on: false });
    await expect(inTenant(() => svc.get('k', 'ENV_KEY'))).resolves.toBe(
      'PRISMA',
    );
    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
  });

  it('flag ON serves SQL with explicit tenant_id=$1, Prisma untouched', async () => {
    const { svc, findFirst, calls } = service({ on: true });
    await expect(inTenant(() => svc.get('k', 'ENV_KEY'))).resolves.toBe(
      'DRIZZLE',
    );
    expect(findFirst).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('WHERE tenant_id = $1 AND key = $2');
    expect(calls[0].params).toEqual([TENANT, 'k']);
  });

  it('flag ON without tenant context stays Prisma (pinned)', async () => {
    const { svc, findFirst, calls } = service({ on: true });
    await expect(svc.get('k', 'ENV_KEY')).resolves.toBe('PRISMA');
    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
  });

  it('enabled but unwired throws, not swallowed into env fallback', async () => {
    const { svc } = service({ on: true, wired: false });
    await expect(inTenant(() => svc.get('k', 'ENV_KEY'))).rejects.toThrow(
      'tracking.settings-read',
    );
  });

  it('Drizzle read error keeps warn + env fallback semantics', async () => {
    const { svc } = service({ on: true, rows: new Error('db down') });
    await expect(inTenant(() => svc.get('k', 'ENV_KEY'))).resolves.toBe(
      'ENVVAL',
    );
  });

  it('absent row and empty value both fall back to env', async () => {
    const absent = service({ on: true, rows: [] });
    await expect(
      inTenant(() => absent.svc.get('k', 'ENV_KEY')),
    ).resolves.toBe('ENVVAL');
    const empty = service({ on: true, rows: [{ value: '' }] });
    await expect(inTenant(() => empty.svc.get('k', 'ENV_KEY'))).resolves.toBe(
      'ENVVAL',
    );
    const emptyPrisma = service({ on: false, prismaValue: '' });
    await expect(
      inTenant(() => emptyPrisma.svc.get('k', 'ENV_KEY')),
    ).resolves.toBe('ENVVAL');
  });

  it('selector: no flags / flag off / no context all null', async () => {
    const repo = new TrackingSettingsDrizzleRepository(fakeDb([]).db);
    expect(selectTrackingSettingsRead(undefined, repo)).toBeNull();
    await inTenant(async () => {
      expect(selectTrackingSettingsRead(flags(false), repo)).toBeNull();
      expect(selectTrackingSettingsRead(flags(true), repo)?.tenantId).toBe(
        TENANT,
      );
    });
    expect(selectTrackingSettingsRead(flags(true), repo)).toBeNull();
  });
});
