import { ClosureFlagsService } from '../../flags/closure-flags.service';
import { parseShadowConfig } from '../shadow-config';
import { soakVerdict, ShadowMetrics } from '../shadow-metrics';
import { ShadowCompareService, type ShadowDiffEvent } from '../shadow.service';

const TENANT = '11111111-2222-4333-8444-555555555555';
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

describe('dual-run', () => {
  it('equal results: prisma returned, counters clean, no diff event', async () => {
    const { service, diffs } = makeService(ENABLED);
    const result = await service.runRead({
      key: 'departments.reads',
      tenantId: TENANT,
      prisma: async () => ({ data: [{ id: '1', name: 'Ops' }] }),
      drizzle: async () => ({ data: [{ name: 'Ops', id: '1' }] }),
      awaitShadow: true,
    });
    expect(result).toEqual({ data: [{ id: '1', name: 'Ops' }] });
    const m = service.metrics('departments.reads');
    expect(m.runs).toBe(1);
    expect(m.shadowRuns).toBe(1);
    expect(m.diffRuns).toBe(0);
    expect(diffs).toHaveLength(0);
  });

  it('diff: prisma still returned, hashed event, no sentinel anywhere', async () => {
    const { service, diffs, audits } = makeService(ENABLED);
    const result = await service.runRead({
      key: 'departments.reads',
      tenantId: TENANT,
      prisma: async () => ({ email: SENTINEL }),
      drizzle: async () => ({ email: 'other@example.com' }),
      awaitShadow: true,
    });
    expect(result).toEqual({ email: SENTINEL });
    expect(diffs).toHaveLength(1);
    const serialised = JSON.stringify(diffs) + audits.join('\n');
    expect(serialised).not.toContain(SENTINEL);
    expect(serialised).not.toContain(TENANT);
    expect(diffs[0].tenantHash).toMatch(/^[0-9a-f]{16}$/);
    expect(service.metrics('departments.reads').diffRuns).toBe(1);
  });

  it('detached by default: caller does not wait for shadow', async () => {
    const { service } = makeService(ENABLED);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const result = await service.runRead({
      key: 'departments.reads',
      tenantId: TENANT,
      prisma: async () => 'prisma',
      drizzle: async () => {
        await gate;
        return 'prisma';
      },
    });
    expect(result).toBe('prisma'); // returned while shadow still gated
    release();
    await service.drain();
    expect(service.metrics('departments.reads').shadowRuns).toBe(1);
    expect(service.metrics('departments.reads').diffRuns).toBe(0);
  });

  it('shadow error never reaches caller; counted by class+code only', async () => {
    const { service } = makeService(ENABLED);
    const failure = Object.assign(new Error(`boom ${SENTINEL}`), {
      code: 'P2002',
    });
    const result = await service.runRead({
      key: 'departments.reads',
      tenantId: TENANT,
      prisma: async () => 'ok',
      drizzle: async () => {
        throw failure;
      },
      awaitShadow: true,
    });
    expect(result).toBe('ok');
    const m = service.metrics('departments.reads');
    expect(m.shadowErrors).toBe(1);
    expect(JSON.stringify(m)).not.toContain(SENTINEL);
    expect(Object.keys(m.errorClasses)[0]).toContain('P2002');
  });

  it('prisma error propagates untouched, shadow not run, baseline counted', async () => {
    const { service } = makeService(ENABLED);
    const drizzle = jest.fn(async () => 'drizzle');
    const failure = new Error('prisma down');
    await expect(
      service.runRead({
        key: 'departments.reads',
        tenantId: TENANT,
        prisma: async () => {
          throw failure;
        },
        drizzle,
        awaitShadow: true,
      }),
    ).rejects.toBe(failure);
    expect(drizzle).not.toHaveBeenCalled();
    expect(service.metrics('departments.reads').prismaErrors).toBe(1);
  });

  it('shadow timeout counted, caller unaffected', async () => {
    const { service } = makeService({
      ...ENABLED,
      DRIZZLE_SHADOW_TIMEOUT_MS: '10',
    });
    const result = await service.runRead({
      key: 'departments.reads',
      tenantId: TENANT,
      prisma: async () => 'ok',
      drizzle: () =>
        new Promise<string>((resolve) =>
          setTimeout(() => resolve('late'), 200),
        ),
      awaitShadow: true,
    });
    expect(result).toBe('ok');
    const m = service.metrics('departments.reads');
    expect(m.shadowTimeouts).toBe(1);
    expect(m.shadowErrors).toBe(1);
  });

  it('concurrency cap drops excess shadow runs, never queues', async () => {
    const { service } = makeService({
      ...ENABLED,
      DRIZZLE_SHADOW_MAX_CONCURRENT: '1',
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const run = () =>
      service.runRead({
        key: 'departments.reads',
        tenantId: TENANT,
        prisma: async () => 'ok',
        drizzle: async () => {
          await gate;
          return 'ok';
        },
      });
    await run();
    await run();
    await run();
    release();
    await service.drain();
    const m = service.metrics('departments.reads');
    expect(m.shadowRuns).toBe(1);
    expect(m.droppedConcurrency).toBe(2);
  });

  it('diff log sampled per closure, counters keep counting', async () => {
    const { service, diffs } = makeService({
      ...ENABLED,
      DRIZZLE_SHADOW_DIFF_LOG_LIMIT: '2',
    });
    for (let i = 0; i < 5; i += 1) {
      await service.runRead({
        key: 'departments.reads',
        tenantId: TENANT,
        prisma: async () => ({ n: 1 }),
        drizzle: async () => ({ n: 2 }),
        awaitShadow: true,
      });
    }
    expect(diffs).toHaveLength(2);
    expect(service.metrics('departments.reads').diffRuns).toBe(5);
  });
});

describe('cohort + closure-flag reuse', () => {
  it('cohort allowlist gates by tenant; no tenant = off', async () => {
    const { service } = makeService({
      ...ENABLED,
      DRIZZLE_SHADOW_CLOSURE_DEPARTMENTS_READS_TENANTS: TENANT,
    });
    const drizzle = jest.fn(async () => 'ok');
    const run = (tenantId?: string) =>
      service.runRead({
        key: 'departments.reads',
        tenantId,
        prisma: async () => 'ok',
        drizzle,
        awaitShadow: true,
      });
    await run(TENANT);
    await run(OTHER);
    await run(undefined);
    expect(drizzle).toHaveBeenCalledTimes(1);
  });

  it('per-closure override wins over list in both directions', async () => {
    const off = makeService({
      ...ENABLED,
      DRIZZLE_SHADOW_CLOSURE_DEPARTMENTS_READS: 'false',
    }).service;
    const drizzle = jest.fn(async () => 'ok');
    await off.runRead({
      key: 'departments.reads',
      tenantId: TENANT,
      prisma: async () => 'ok',
      drizzle,
      awaitShadow: true,
    });
    expect(drizzle).not.toHaveBeenCalled();

    const on = makeService({
      DRIZZLE_SHADOW_ENABLED: 'true',
      DRIZZLE_SHADOW_CLOSURE_DEPARTMENTS_READS: 'true',
    }).service;
    await on.runRead({
      key: 'departments.reads',
      tenantId: TENANT,
      prisma: async () => 'ok',
      drizzle,
      awaitShadow: true,
    });
    expect(drizzle).toHaveBeenCalledTimes(1);
  });

  it('closure already flipped ON for tenant: shadow skipped', async () => {
    const closureFlags = new ClosureFlagsService({
      env: {
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'departments.reads',
        DRIZZLE_CLOSURE_DEPARTMENTS_READS_TENANTS: TENANT,
      } as NodeJS.ProcessEnv,
      auditLog: () => {},
      warnLog: () => {},
    });
    const { service } = makeService(ENABLED, { closureFlags });
    const drizzle = jest.fn(async () => 'ok');
    const run = (tenantId: string) =>
      service.runRead({
        key: 'departments.reads',
        tenantId,
        prisma: async () => 'ok',
        drizzle,
        awaitShadow: true,
      });
    await run(TENANT); // flipped for this tenant: skip
    await run(OTHER); // not flipped: shadow
    expect(drizzle).toHaveBeenCalledTimes(1);
    expect(service.metrics('departments.reads').skippedFlipped).toBe(1);
  });

  it('sample rate draws gate shadow runs', async () => {
    const draws = [0.05, 0.5, 0.95];
    const { service } = makeService(
      { ...ENABLED, DRIZZLE_SHADOW_SAMPLE_RATE: '0.1' },
      { rng: () => draws.shift() ?? 1 },
    );
    const drizzle = jest.fn(async () => 'ok');
    for (let i = 0; i < 3; i += 1) {
      await service.runRead({
        key: 'departments.reads',
        tenantId: TENANT,
        prisma: async () => 'ok',
        drizzle,
        awaitShadow: true,
      });
    }
    expect(drizzle).toHaveBeenCalledTimes(1);
    expect(service.metrics('departments.reads').sampledOut).toBe(2);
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

  it('auto-kill after max diff runs (DEC-25 pause)', async () => {
    const { service } = makeService({
      ...ENABLED,
      DRIZZLE_SHADOW_MAX_DIFF_RUNS: '3',
    });
    const drizzle = jest.fn(async () => ({ n: 2 }));
    for (let i = 0; i < 5; i += 1) {
      await service.runRead({
        key: 'departments.reads',
        tenantId: TENANT,
        prisma: async () => ({ n: 1 }),
        drizzle,
        awaitShadow: true,
      });
    }
    expect(drizzle).toHaveBeenCalledTimes(3);
    expect(service.killSwitchState().tripped).toBe(true);
    expect(service.killSwitchState().reason).toContain('auto-kill');
  });

  it('auto-kill after max shadow errors', async () => {
    const { service } = makeService({
      ...ENABLED,
      DRIZZLE_SHADOW_MAX_SHADOW_ERRORS: '2',
    });
    for (let i = 0; i < 4; i += 1) {
      await service.runRead({
        key: 'departments.reads',
        tenantId: TENANT,
        prisma: async () => 'ok',
        drizzle: async () => {
          throw new Error('shadow down');
        },
        awaitShadow: true,
      });
    }
    expect(service.metrics('departments.reads').shadowErrors).toBe(2);
    expect(service.killSwitchState().tripped).toBe(true);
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
