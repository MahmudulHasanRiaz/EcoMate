import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { BlockSettingsService } from '../block-settings.service';

/**
 * Dual-path write tests (packet17-G, 'block-settings.writes').
 * Fakes only: NOT golden proof (DEC-22; packet17g golden).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = Object.fromEntries(
  ['block-settings.reads', 'block-settings.writes'].map((k) => [
    k,
    { owner: 'drizzle-migration', description: 'test', expiry: 'test' },
  ]),
);
const makeFlags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY,
    auditLog: () => {},
    warnLog: () => {},
  });
const writesOn = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'block-settings.writes',
  });
type Handler = (t: string, p?: unknown[]) => Record<string, unknown>[];
function makeDb(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: any, opts?: unknown) => {
    options.push(opts);
    return fn({ query });
  });
  return { database: { withTenant }, withTenant, calls, options };
}
function makePrisma(data: unknown = {}) {
  return {
    blockSettings: {
      findFirst: jest.fn().mockResolvedValue({ id: 'singleton', data }),
      create: jest.fn().mockResolvedValue({ id: 'singleton', data }),
      upsert: jest.fn().mockResolvedValue({ id: 'singleton', data }),
    },
  };
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
const dto = {
  phoneOrderRestriction: {
    maxOrders: 9,
    timeWindowMinutes: 30,
    blockDurationMinutes: 60,
  },
} as never;

describe('block-settings.writes selection', () => {
  it('default off: updateSettings stays Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDb(() => []);
    const s = new BlockSettingsService(prisma as never, database as never, makeFlags({}));
    await inTenant(() => s.updateSettings(dto));
    expect(prisma.blockSettings.upsert).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: one write tx SELECT-merge-upsert, defaults+stored+dto merge', async () => {
    const prisma = makePrisma();
    const stored = {
      phoneOrderRestriction: { maxOrders: 3, timeWindowMinutes: 60, blockDurationMinutes: 1440 },
      autoBlock: { failedLoginThreshold: 7 },
    };
    const { database, calls, options } = makeDb((text, params) =>
      text.startsWith('SELECT')
        ? [{ data: stored }]
        : [{ tenantId: TENANT_ID, id: 'singleton', data: JSON.parse(params?.[2] as string) }],
    );
    const s = new BlockSettingsService(prisma as never, database as never, writesOn());
    const result: any = await inTenant(() => s.updateSettings(dto));
    expect(options).toEqual([{ accessMode: 'read-write', operationClass: 'write' }]);
    expect(calls).toHaveLength(2);
    expect(calls[0].params).toEqual([TENANT_ID, 'singleton']);
    expect(calls[1].text).toContain('ON CONFLICT (tenant_id, id) DO UPDATE');
    expect(calls[1].params?.[0]).toBe(TENANT_ID);
    // dto wins, stored non-dto keys survive, defaults fill the rest
    expect(result.phoneOrderRestriction.maxOrders).toBe(9);
    expect(result.autoBlock.failedLoginThreshold).toBe(7);
    expect(result.ipOrderRestriction.maxOrders).toBe(10);
    expect(prisma.blockSettings.upsert).not.toHaveBeenCalled();
    expect(prisma.blockSettings.findFirst).not.toHaveBeenCalled();
  });

  it('enabled, missing row: update merges over defaults, single upsert', async () => {
    const { database, calls } = makeDb((text, params) =>
      text.startsWith('SELECT')
        ? []
        : [{ tenantId: TENANT_ID, id: 'singleton', data: JSON.parse(params?.[2] as string) }],
    );
    const s = new BlockSettingsService(makePrisma() as never, database as never, writesOn());
    const result: any = await inTenant(() => s.updateSettings(dto));
    expect(result.phoneOrderRestriction.maxOrders).toBe(9);
    expect(result.wordpressCompanion.orderRestriction.mode).toBe('global');
    expect(calls.filter((c) => c.text.startsWith('INSERT'))).toHaveLength(1);
  });

  it('enabled: getSettings creates defaults via Drizzle, no Prisma create', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDb((text, params) => [
      { tenantId: TENANT_ID, id: 'singleton', data: JSON.parse(params?.[2] as string) },
    ]);
    const s = new BlockSettingsService(prisma as never, database as never, writesOn());
    const result: any = await inTenant(() => s.getSettings());
    expect(result.phoneOrderRestriction.maxOrders).toBe(3);
    expect(calls[0].text).toContain('ON CONFLICT (tenant_id, id) DO NOTHING');
    expect(prisma.blockSettings.create).not.toHaveBeenCalled();
    expect(prisma.blockSettings.findFirst).not.toHaveBeenCalled();
  });

  it('enabled but unwired: throws, no Prisma fallback', async () => {
    const prisma = makePrisma();
    const s = new BlockSettingsService(prisma as never, undefined, writesOn());
    await expect(inTenant(() => s.updateSettings(dto))).rejects.toThrow(
      'block-settings.writes',
    );
    expect(prisma.blockSettings.upsert).not.toHaveBeenCalled();
  });
});
