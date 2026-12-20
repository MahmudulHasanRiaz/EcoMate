import { installTenantContext } from '../../../testing/sql-fake';
import { ClosureFlagsService } from '../../flags/closure-flags.service';
import { parseShadowConfig } from '../shadow-config';
import { soakVerdict, ShadowMetrics } from '../shadow-metrics';
import { ShadowCompareService, type ShadowDiffEvent } from '../shadow.service';

const TENANT = '11111111-2222-4333-8444-555555555555';
installTenantContext(TENANT);
const OTHER = '99999999-8888-4777-a666-555555555555';
const SENTINEL = 'SENTINEL-SECRET-DO-NOT-LEAK';

function makeService(
  env: Record<string, string>,
  extra: ConstructorParameters<typeof ShadowCompareService>[0] = {},
) {
  const diffs: ShadowDiffEvent[] = [];
  const audits: string[] = [];
  const service = new ShadowCompareService({
    env: env as NodeJS.ProcessEnv,
    auditLog: (line) => audits.push(line),
    warnLog: () => {},
    diffSink: (event) => diffs.push(event),
    rng: () => 0, // always sampled in unless a test overrides
    ...extra,
  });
  return { service, diffs, audits };
}

const ENABLED = {
  DRIZZLE_SHADOW_ENABLED: 'true',
  DRIZZLE_SHADOW_CLOSURES: 'departments.reads',
};

describe('OFF path (shipped state)', () => {
  it('no env: prisma only, drizzle never called, silent boot', async () => {
    const { service, audits } = makeService({});
    const drizzle = jest.fn(async () => ({ id: 'drizzle' }));
    const result = await service.runRead({
      key: 'departments.reads',
      tenantId: TENANT,
      prisma: async () => ({ id: 'prisma' }),
      drizzle,
    });
    expect(result).toEqual({ id: 'prisma' });
    expect(drizzle).not.toHaveBeenCalled();
    expect(service.anyEnabled).toBe(false);
    expect(audits).toHaveLength(0);
    expect(service.metrics('departments.reads').runs).toBe(0);
  });

  it('master on but closure not listed: still prisma only', async () => {
    const { service } = makeService({ DRIZZLE_SHADOW_ENABLED: 'true' });
    const drizzle = jest.fn(async () => 2);
    await expect(
      service.runRead({
        key: 'departments.reads',
        prisma: async () => 1,
        drizzle,
      }),
    ).resolves.toBe(1);
    expect(drizzle).not.toHaveBeenCalled();
  });

  it('garbled master/override/sample-rate all fail OFF', async () => {
    for (const env of [
      {
        DRIZZLE_SHADOW_ENABLED: 'yes',
        DRIZZLE_SHADOW_CLOSURES: 'departments.reads',
      },
      { ...ENABLED, DRIZZLE_SHADOW_CLOSURE_DEPARTMENTS_READS: 'yes' },
      { ...ENABLED, DRIZZLE_SHADOW_SAMPLE_RATE: '2' },
      { ...ENABLED, DRIZZLE_SHADOW_SAMPLE_RATE: 'abc' },
    ]) {
      const { service } = makeService(env);
      const drizzle = jest.fn(async () => 2);
      await service.runRead({
        key: 'departments.reads',
        tenantId: TENANT,
        prisma: async () => 1,
        drizzle,
        awaitShadow: true,
      });
      expect(drizzle).not.toHaveBeenCalled();
    }
  });

  it('unknown closure in env throws in dev, warns+off in production', () => {
    expect(() =>
      parseShadowConfig({
        env: { DRIZZLE_SHADOW_CLOSURES: 'nope.reads' } as NodeJS.ProcessEnv,
      }),
    ).toThrow(/Unknown Drizzle closure/);
    const warnings: string[] = [];
    const config = parseShadowConfig({
      env: {
        NODE_ENV: 'production',
        DRIZZLE_SHADOW_ENABLED: 'true',
        DRIZZLE_SHADOW_CLOSURES: 'nope.reads',
      } as NodeJS.ProcessEnv,
      warnLog: (line) => warnings.push(line),
    });
    expect(config.anyEnabled).toBe(false);
    expect(warnings.length).toBeGreaterThan(0);
  });
});





describe('runRead after Prisma removal (skipped-flipped stub)', () => {
  it('returns live thunk, never runs shadow, counts skippedFlipped', async () => {
    const { service, diffs } = makeService(ENABLED);
    const drizzle = jest.fn(async () => ({ id: 'drizzle' }));
    const result = await service.runRead({
      key: 'departments.reads',
      tenantId: TENANT,
      prisma: async () => ({ id: 'live' }),
      drizzle,
      awaitShadow: true,
    });
    expect(result).toEqual({ id: 'live' });
    expect(drizzle).not.toHaveBeenCalled();
    expect(diffs).toHaveLength(0);
    const m = service.metrics('departments.reads');
    expect(m.shadowRuns).toBe(0);
    expect(m.skippedFlipped).toBe(1);
  });
});

describe('kill-switch', () => {
  it('boot kill-switch wins over enabled config; garbled fails killed', async () => {
    for (const kill of ['true', 'garbled']) {
      const { service } = makeService({
        ...ENABLED,
        DRIZZLE_SHADOW_KILL_SWITCH: kill,
      });
      expect(service.anyEnabled).toBe(false);
      expect(service.killSwitchState().tripped).toBe(true);
      const drizzle = jest.fn(async () => 2);
      await service.runRead({
        key: 'departments.reads',
        tenantId: TENANT,
        prisma: async () => 1,
        drizzle,
        awaitShadow: true,
      });
      expect(drizzle).not.toHaveBeenCalled();
    }
  });

  it('runtime trip stops new shadow runs immediately', async () => {
    const { service } = makeService(ENABLED);
    service.tripKillSwitch('operator pause');
    const drizzle = jest.fn(async () => 2);
    await service.runRead({
      key: 'departments.reads',
      tenantId: TENANT,
      prisma: async () => 1,
      drizzle,
      awaitShadow: true,
    });
    expect(drizzle).not.toHaveBeenCalled();
    expect(service.killSwitchState().reason).toBe('operator pause');
  });




});

describe('metrics + DEC-27 soak verdict', () => {
  it('p95 from bounded ring', () => {
    const metrics = new ShadowMetrics(100);
    for (let i = 1; i <= 100; i += 1) {
      metrics.recordPrismaLatency('departments.reads', i);
    }
    const snap = metrics.snapshot('departments.reads');
    expect(snap.prismaLatency.p95Ms).toBe(95);
    expect(snap.prismaLatency.p50Ms).toBe(50);
    expect(snap.prismaLatency.maxMs).toBe(100);
  });

  function verdictFor(
    overrides: Partial<ReturnType<ShadowMetrics['snapshot']>>,
  ) {
    const metrics = new ShadowMetrics();
    const snap = { ...metrics.snapshot('departments.reads'), ...overrides };
    return soakVerdict(snap, { minShadowRuns: 100 });
  }
  const latency = (p95Ms: number) => ({
    count: 100,
    meanMs: p95Ms,
    p50Ms: p95Ms,
    p95Ms,
    p99Ms: p95Ms,
    maxMs: p95Ms,
  });

  it('pass: zero diff, no error increase, p95 not worse', () => {
    const verdict = verdictFor({
      runs: 100,
      shadowRuns: 100,
      diffRuns: 0,
      prismaErrors: 1,
      shadowErrors: 1,
      prismaLatency: latency(10),
      shadowLatency: latency(10),
    });
    expect(verdict.verdict).toBe('pass');
  });

  it('fail on any single DEC-27 leg', () => {
    const base = {
      runs: 100,
      shadowRuns: 100,
      diffRuns: 0,
      prismaErrors: 0,
      shadowErrors: 0,
      prismaLatency: latency(10),
      shadowLatency: latency(10),
    };
    expect(verdictFor({ ...base, diffRuns: 1 }).verdict).toBe('fail');
    expect(verdictFor({ ...base, shadowErrors: 1 }).noErrorIncrease).toBe(
      false,
    );
    expect(
      verdictFor({ ...base, shadowLatency: latency(11) }).p95NotWorse,
    ).toBe(false);
  });

  it('insufficient-data below min shadow runs, even when clean', () => {
    const verdict = verdictFor({
      runs: 50,
      shadowRuns: 50,
      diffRuns: 0,
      prismaLatency: latency(10),
      shadowLatency: latency(5),
    });
    expect(verdict.verdict).toBe('insufficient-data');
  });
});
