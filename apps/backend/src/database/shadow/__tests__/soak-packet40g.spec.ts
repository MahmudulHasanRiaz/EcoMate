import * as fs from 'fs';
import * as path from 'path';
import { BrandsService } from '../../../brands/brands.service';
import { runWithTenant } from '../../../tenancy/tenant-context';
import {
  CLOSURE_REGISTRY,
  type ClosureKey,
} from '../../flags/closure-flags.registry';
import { ClosureFlagsService } from '../../flags/closure-flags.service';
import type { ClosureShadowSnapshot } from '../shadow-metrics';
import { ShadowCompareService } from '../shadow.service';
import {
  PUBLIC_ROUTE_CLOSURES,
  WIRED_DUAL_READ_KEYS,
  buildAllSoakChecklists,
  buildSoakChecklist,
  renderSoakChecklistMarkdown,
} from '../soak-checklist';
import {
  DEC27_SOAK_THRESHOLDS,
  evaluateSoakVerdict,
  resolveSoakThresholds,
} from '../soak-verdict';

/**
 * Packet40-G DEC-27 soak executable prep: verdict harness gates
 * (p95/error/truncation/kill/dropped), per-closure checklist
 * generation for the whole registry, and public-route
 * tenant-context proof prep. All flags OFF in shipped surfaces;
 * enabled env objects below exist only inside these tests.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const TENANT = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-8888-4777-a666-555555555555';

function snapshot(
  overrides: Partial<ClosureShadowSnapshot> = {},
): ClosureShadowSnapshot {
  const latency = (p95Ms: number, count = 1000) => ({
    count,
    meanMs: p95Ms / 2,
    p50Ms: p95Ms / 2,
    p95Ms,
    p99Ms: p95Ms * 1.2,
    maxMs: p95Ms * 2,
  });
  return {
    key: 'departments.reads',
    runs: 1000,
    shadowRuns: 1000,
    sampledOut: 0,
    skippedFlipped: 0,
    droppedConcurrency: 0,
    diffRuns: 0,
    diffEntries: 0,
    truncatedCompares: 0,
    prismaErrors: 0,
    shadowErrors: 0,
    shadowTimeouts: 0,
    errorClasses: {},
    prismaLatency: latency(10),
    shadowLatency: latency(9),
    ...overrides,
  };
}

describe('DEC-27 soak verdict harness', () => {
  it('defaults are DEC-27 zero-tolerance and frozen', () => {
    expect(DEC27_SOAK_THRESHOLDS).toEqual({
      minShadowRuns: 1000,
      maxErrorRateExcess: 0,
      maxP95ExcessRatio: 0,
      maxP95ExcessMs: 0,
      maxTruncatedCompares: 0,
      maxDroppedRatio: 0.05,
    });
    expect(Object.isFrozen(DEC27_SOAK_THRESHOLDS)).toBe(true);
  });

  it('clean soak at minimum sample passes every gate', () => {
    const report = evaluateSoakVerdict(snapshot());
    expect(report.verdict).toBe('pass');
    expect(report.gates.every((g) => g.status === 'pass')).toBe(true);
    expect(report.p95BoundMs).toBe(10);
  });

  it('diff on run 3 FAILS (DEC-25), never insufficient-data', () => {
    const report = evaluateSoakVerdict(
      snapshot({ runs: 3, shadowRuns: 3, diffRuns: 1, diffEntries: 2 }),
    );
    expect(report.verdict).toBe('fail');
    expect(report.gates.find((g) => g.id === 'zero-diff')?.status).toBe('fail');
    expect(report.gates.find((g) => g.id === 'sample-size')?.status).toBe(
      'insufficient-data',
    );
  });

  it('truncated compare and tripped kill-switch fail independently', () => {
    expect(
      evaluateSoakVerdict(snapshot({ truncatedCompares: 1 })).verdict,
    ).toBe('fail');
    expect(
      evaluateSoakVerdict(snapshot(), { killSwitchTripped: true }).verdict,
    ).toBe('fail');
  });

  it('no baseline / too few runs is insufficient, not a vacuous pass', () => {
    const empty = evaluateSoakVerdict(
      snapshot({
        runs: 0,
        shadowRuns: 0,
        prismaLatency: {
          count: 0,
          meanMs: 0,
          p50Ms: 0,
          p95Ms: 0,
          p99Ms: 0,
          maxMs: 0,
        },
        shadowLatency: {
          count: 0,
          meanMs: 0,
          p50Ms: 0,
          p95Ms: 0,
          p99Ms: 0,
          maxMs: 0,
        },
      }),
    );
    expect(empty.verdict).toBe('insufficient-data');
    expect(evaluateSoakVerdict(snapshot({ shadowRuns: 999 })).verdict).toBe(
      'insufficient-data',
    );
  });

  it('error-rate excess over Prisma baseline fails; equal passes', () => {
    expect(
      evaluateSoakVerdict(snapshot({ prismaErrors: 10, shadowErrors: 11 }))
        .verdict,
    ).toBe('fail');
    expect(
      evaluateSoakVerdict(snapshot({ prismaErrors: 10, shadowErrors: 10 }))
        .verdict,
    ).toBe('pass');
    // Pre-soak amendment is expressible and recorded in the report.
    const amended = evaluateSoakVerdict(
      snapshot({ prismaErrors: 10, shadowErrors: 11 }),
      { thresholds: { maxErrorRateExcess: 0.002 } },
    );
    expect(amended.verdict).toBe('pass');
    expect(amended.thresholds.maxErrorRateExcess).toBe(0.002);
  });

  it('p95 worse than Prisma fails; ratio+abs slack bound is exact', () => {
    const worse = evaluateSoakVerdict(
      snapshot({
        shadowLatency: {
          count: 1000,
          meanMs: 6,
          p50Ms: 6,
          p95Ms: 10.5,
          p99Ms: 12,
          maxMs: 20,
        },
      }),
    );
    expect(worse.verdict).toBe('fail');
    expect(worse.gates.find((g) => g.id === 'p95')?.bound).toBe(10);

    const amended = evaluateSoakVerdict(
      snapshot({
        shadowLatency: {
          count: 1000,
          meanMs: 6,
          p50Ms: 6,
          p95Ms: 11,
          p99Ms: 12,
          maxMs: 20,
        },
      }),
      { thresholds: { maxP95ExcessRatio: 0.05, maxP95ExcessMs: 0.5 } },
    );
    expect(amended.p95BoundMs).toBe(11);
    expect(amended.verdict).toBe('pass');
  });

  it('excess concurrency drops fail the proposed evidence-bias gate', () => {
    const report = evaluateSoakVerdict(snapshot({ droppedConcurrency: 100 }));
    expect(report.droppedRatio).toBeCloseTo(100 / 1100);
    expect(report.verdict).toBe('fail');
    expect(report.gates.find((g) => g.id === 'dropped-ratio')?.status).toBe(
      'fail',
    );
  });

  it('garbled thresholds throw instead of loosening a gate', () => {
    expect(() => resolveSoakThresholds({ maxP95ExcessRatio: -1 })).toThrow(
      /invalid/,
    );
    expect(() => resolveSoakThresholds({ minShadowRuns: 0 })).toThrow(
      /minShadowRuns/,
    );
    expect(() =>
      resolveSoakThresholds({ maxErrorRateExcess: Number.NaN }),
    ).toThrow(/invalid/);
    expect(() => resolveSoakThresholds({ maxDroppedRatio: 2 })).toThrow(
      /maxDroppedRatio/,
    );
  });

  it('service wiring: OFF report is insufficient; dual-read feeds report', async () => {
    const off = new ShadowCompareService({ env: {} });
    expect(off.anyEnabled).toBe(false);
    expect(off.soakReport('departments.reads').verdict).toBe(
      'insufficient-data',
    );

    const service = new ShadowCompareService({
      env: {
        DRIZZLE_SHADOW_ENABLED: 'true',
        DRIZZLE_SHADOW_CLOSURES: 'departments.reads',
      } as NodeJS.ProcessEnv,
      rng: () => 0,
      auditLog: () => {},
    });
    const result = await service.runRead({
      key: 'departments.reads',
      tenantId: TENANT,
      prisma: async () => [{ id: 'a' }],
      drizzle: async () => [{ id: 'a' }],
      awaitShadow: true,
    });
    expect(result).toEqual([{ id: 'a' }]);
    const report = service.soakReport('departments.reads', {
      minShadowRuns: 1,
    });
    expect(report.shadowRuns).toBe(1);
    expect(report.diffRuns).toBe(0);
    expect(service.soakReportAll({ minShadowRuns: 1 })).toHaveLength(1);

    service.tripKillSwitch('test DEC-25 pause');
    expect(
      service.soakReport('departments.reads', { minShadowRuns: 1 }).verdict,
    ).toBe('fail');
  });
});

describe('per-closure soak checklist generation', () => {
  it('covers every registered closure exactly once, deterministically', () => {
    const all = buildAllSoakChecklists();
    expect(all).toHaveLength(Object.keys(CLOSURE_REGISTRY).length);
    expect(new Set(all.map((c) => c.key)).size).toBe(all.length);
    expect(buildAllSoakChecklists()).toEqual(all);
    const byMode = (mode: string) => all.filter((c) => c.mode === mode);
    expect(byMode('dual-read')).toHaveLength(155) // +6 packet61-G; // +6 packet59-G; // +6 packet57-G; // +6 packet56-G // +6 packet55-G // +6 packet54-G // +6 packet53-G // +6 packet51-G // +6 packet49-G
    expect(byMode('readback-only')).toHaveLength(21); // +pos-write packet41-G
    expect(byMode('cohort-flip-sampled').length).toBe(all.length - 176); // packet49-G
  });

  it('departments.reads: wired dual-read, exact env names, golden render', () => {
    const checklist = buildSoakChecklist('departments.reads');
    expect(checklist.mode).toBe('dual-read');
    expect(checklist.shadowWired).toBe(true);
    expect(checklist.env).toEqual({
      closureOverride: 'DRIZZLE_CLOSURE_DEPARTMENTS_READS',
      closureCohort: 'DRIZZLE_CLOSURE_DEPARTMENTS_READS_TENANTS',
      shadowCompanions: [
        'DRIZZLE_SHADOW_CLOSURE_DEPARTMENTS_READS',
        'DRIZZLE_SHADOW_CLOSURE_DEPARTMENTS_READS_TENANTS',
        'DRIZZLE_SHADOW_CLOSURE_DEPARTMENTS_READS_SAMPLE_RATE',
      ],
    });
    const md = renderSoakChecklistMarkdown(checklist, {
      headSha: '90d9bdae',
      environment: 'staging',
    });
    expect(md).toContain('# DEC-27 soak checklist — departments.reads');
    expect(md).toContain('Flag state today: OFF');
    expect(md).toContain('minShadowRuns: 1000');
    expect(md).toContain('Gate:            C-G6 departments.reads');
    expect(md).toContain('Head SHA:        90d9bdae');
    expect(
      renderSoakChecklistMarkdown(checklist, {
        headSha: '90d9bdae',
        environment: 'staging',
      }),
    ).toBe(md);
  });

  it('wired dual-read (packet40-B/41-G) and money write blockers', () => {
    const products = buildSoakChecklist('products.reads');
    expect(products.shadowWired).toBe(true);
    expect(products.preconditions.some((g) => g.id === 'C-P8-wiring')).toBe(
      false,
    );
    expect(products.blockers.join(' ')).not.toMatch(/not wired/);

    const orders = buildSoakChecklist('orders.create');
    expect(orders.mode).toBe('readback-only');
    expect(
      orders.preconditions.some(
        (g) => g.id === 'C-P5' && /DEC-29/.test(g.text),
      ),
    ).toBe(true);
    expect(orders.soakSteps[0].text).toMatch(/exactly once/);
    expect(orders.soakSteps[0].text).toMatch(/runReadback/);
  });

  it('unknown closure throws; thresholds recorded per checklist', () => {
    expect(() => buildSoakChecklist('nope.reads' as ClosureKey)).toThrow(
      /Unknown closure/,
    );
    expect(
      buildSoakChecklist('brands.reads', {
        thresholds: { minShadowRuns: 250 },
      }).thresholds.minShadowRuns,
    ).toBe(250);
  });

  it('WIRED_DUAL_READ_KEYS matches shadow call-site keys in source', () => {
    // packet41-G: packet40-B wired via shadowReadOrNull(), which the
    // old /.runRead\(|shadowRead\(/ census missed (stale pin).
    const src = path.join(ROOT, 'apps/backend/src');
    const wired = new Set<string>();
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__' && entry.name !== 'shadow') walk(full);
        } else if (
          entry.name.endsWith('.service.ts') ||
          entry.name.endsWith('.controller.ts') ||
          // packet62-G: wired sites outside service/controller naming.
          entry.name === 'sync.processors.ts' ||
          entry.name === 'tracking-eligibility-gate.ts' ||
          // packet63-G: wired sites outside service/controller naming.
          entry.name === 'linked-return-candidates.ts' ||
          entry.name === 'media-queue.processor.ts'
        ) {
          const text = fs.readFileSync(full, 'utf8');
          for (const m of text.matchAll(
            /(?:shadowReadOrNull|shadowRead)\([\s\S]{0,200}?['"]([a-z][a-z0-9.-]+)['"]|key:\s*['"]([a-z][a-z0-9.-]+)['"]/g,
          )) {
            const k = m[1] ?? m[2];
            if (k && WIRED_DUAL_READ_KEYS.includes(k as ClosureKey))
              wired.add(k);
          }
        }
      }
    };
    walk(src);
    expect([...wired].sort()).toEqual([...WIRED_DUAL_READ_KEYS].sort());
    expect(WIRED_DUAL_READ_KEYS).toHaveLength(155) // +6 packet61-G; // +6 packet59-G; // +6 packet57-G; // +6 packet56-G // +6 packet55-G // +6 packet54-G // +6 packet53-G // +6 packet51-G // +6 packet49-G
  });
});

describe('public-route tenant-context proof prep (C-P2)', () => {
  it('manifest routes exist as @Public in their controllers', () => {
    expect(PUBLIC_ROUTE_CLOSURES.map((p) => p.key)).toEqual([
      'brands.reads',
      'cms-pages.reads',
      'store-locations.reads',
      'job-postings.reads',
      'landing-pages.reads',
    ]);
    for (const entry of PUBLIC_ROUTE_CLOSURES) {
      const controller = fs.readFileSync(
        path.join(ROOT, entry.controllerFile),
        'utf8',
      );
      const service = fs.readFileSync(
        path.join(ROOT, entry.serviceFile),
        'utf8',
      );
      expect(controller).toContain('@Public()');
      // Same selection shape in all five: cohort check on context
      // tenant, requireTenantId only once Drizzle is selected.
      expect(service).toContain(`isClosureEnabled('${entry.key}'`);
      expect(service).toContain('getTenantContext()?.tenantId');
      expect(service).toContain('requireTenantId()');
      const checklist = buildSoakChecklist(entry.key);
      expect(checklist.publicRoute?.publicRoutes).toEqual(entry.publicRoutes);
      expect(checklist.blockers.join(' ')).toMatch(/cohort-only/);
      expect(
        checklist.preconditions.find((g) => g.id === 'C-P2')?.text,
      ).toMatch(/tenant-context proof/);
    }
  });

  function brandsWith(env: Record<string, string>) {
    const prisma = {
      brand: {
        findMany: jest.fn().mockResolvedValue([{ id: 'prisma-row' }]),
        findFirst: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      },
    };
    const query = jest.fn(async () => [
      {
        tenantId: TENANT,
        id: 'brand-1',
        name: 'Acme',
        slug: 'acme',
        logo: null,
        isActive: true,
        createdAt: new Date('2026-12-01T10:00:00.000Z'),
        updatedAt: new Date('2026-12-02T11:30:00.000Z'),
        productsCount: '0',
      },
    ]);
    const withTenant = jest.fn(
      async (_t: string, fn: (tx: { query: typeof query }) => unknown) =>
        fn({ query }),
    );
    const flags = new ClosureFlagsService({
      env: env as NodeJS.ProcessEnv,
      auditLog: () => {},
      warnLog: () => {},
    });
    const service = new BrandsService(
      prisma as never,
      { withTenant } as never,
      flags,
    );
    return { service, prisma, withTenant };
  }

  it('OFF: public read stays Prisma with or without tenant context', async () => {
    const { service, prisma, withTenant } = brandsWith({});
    await expect(service.findAll()).resolves.toEqual([{ id: 'prisma-row' }]);
    await runWithTenant({ tenantId: TENANT, slug: 't' }, async () => {
      await expect(service.findAll()).resolves.toEqual([{ id: 'prisma-row' }]);
    });
    expect(prisma.brand.findMany).toHaveBeenCalledTimes(2);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort ON: context tenant uses Drizzle; no/other context stays Prisma', async () => {
    const { service, prisma, withTenant } = brandsWith({
      DRIZZLE_DATABASE_ENABLED: 'true',
      DRIZZLE_CLOSURE_BRANDS_READS: 'true',
      DRIZZLE_CLOSURE_BRANDS_READS_TENANTS: TENANT,
    });
    // Context-less public caller: cohort unproven -> Prisma (safe).
    await expect(service.findAll()).resolves.toEqual([{ id: 'prisma-row' }]);
    await runWithTenant({ tenantId: OTHER, slug: 'o' }, async () => {
      await expect(service.findAll()).resolves.toEqual([{ id: 'prisma-row' }]);
    });
    await runWithTenant({ tenantId: TENANT, slug: 't' }, async () => {
      const rows = await service.findAll();
      expect(rows).toHaveLength(1);
      expect((rows[0] as { id: string }).id).toBe('brand-1');
    });
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant.mock.calls[0][0]).toBe(TENANT);
    expect(prisma.brand.findMany).toHaveBeenCalledTimes(2);
  });

  it('BLOCKER pinned: global ON + no tenant context throws, not Prisma', async () => {
    const { service, prisma, withTenant } = brandsWith({
      DRIZZLE_DATABASE_ENABLED: 'true',
      DRIZZLE_CLOSURE_BRANDS_READS: 'true',
      // no cohort = global widening
    });
    await expect(service.findAll()).rejects.toThrow(
      /Tenant context is required/,
    );
    expect(prisma.brand.findMany).not.toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });
});
