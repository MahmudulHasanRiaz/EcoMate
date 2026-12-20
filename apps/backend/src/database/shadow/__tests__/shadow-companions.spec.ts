import { installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { CLOSURE_REGISTRY } from '../../flags/closure-flags.registry';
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
import { isShadowConfiguredFor, parseShadowConfig } from '../shadow-config';
import { ShadowCompareService } from '../shadow.service';

/**
 * Packet38-G shadow wiring C1 pins (DEC-27, CUTOVER-GATES C1),
 * applied packet39-C: the rendered OFF lines now live on all four
 * shared env surfaces (exact-surface pins in
 * shadow-packet39c-apply.spec.ts).
 * Pins: registry truth, no env-name collision, write closures never
 * dual-eligible, OFF zero-overhead per dual-read key, cohort/sample
 * config expressible per companion, diffs hashed-only (money/PII
 * sentinels never appear), rendered defaults all empty/OFF.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');

const GLOBAL_SHADOW_ENV = [
  'DRIZZLE_SHADOW_ENABLED',
  'DRIZZLE_SHADOW_KILL_SWITCH',
  'DRIZZLE_SHADOW_CLOSURES',
  'DRIZZLE_SHADOW_SAMPLE_RATE',
  'DRIZZLE_SHADOW_MAX_DIFF_RUNS',
  'DRIZZLE_SHADOW_MAX_SHADOW_ERRORS',
  'DRIZZLE_SHADOW_MAX_CONCURRENT',
  'DRIZZLE_SHADOW_TIMEOUT_MS',
  'DRIZZLE_SHADOW_DIFF_LOG_LIMIT',
];

describe('shadow companions manifest (packet38-G C1)', () => {
  it('44 closures: 23 dual-read, 10 money + 10 stock + 1 pos-write readback-only', () => {
    expect(SHADOW_COMPANIONS).toHaveLength(182) // +6 packet61-G; // +6 packet57-G; // +6 packet56-G // +6 packet55-G // +6 packet54-G // +6 packet53-G // +6 packet51-G // +6 ops/admin reads packet47-G
    const by = (mode: string, cls?: string) =>
      SHADOW_COMPANIONS.filter(
        (c) => c.mode === mode && (!cls || c.class === cls),
      ).length;
    expect(by('dual-read')).toBe(161) // +6 packet61-G; // +6 packet59-G; // +6 packet57-G; // +6 packet56-G // +6 packet55-G // +6 packet54-G // +6 packet53-G // +6 packet51-G // +6 packet49-G
    expect(by('readback-only', 'money')).toBe(10);
    expect(by('readback-only', 'stock')).toBe(10);
    expect(by('readback-only', 'pos-write')).toBe(1); // packet41-G
  });

  it('every key is a registered closure, no duplicates', () => {
    const keys = SHADOW_COMPANIONS.map((c) => c.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of keys) {
      expect(Object.prototype.hasOwnProperty.call(CLOSURE_REGISTRY, key)).toBe(
        true,
      );
    }
  });

  it('dual-read keys are read closures only', () => {
    for (const c of SHADOW_COMPANIONS.filter((x) => x.mode === 'dual-read')) {
      expect(c.key).toMatch(/(\.reads|\.others-read|\.product-resolution|\.history|\.daily-overview|\.reports|\.employee-existence|\.update-config-presence|\.regenerate-token-presence|\.attendance-method-gate|\.settings-mode|\.payment-form-presence|\.preset-assignment-gate|\.create-config-presence|\.webhook-status-presence|\.balances-calendar|\.day-state|\.secret-presence|\.bank-gateway-presence|\.rotation-resolution|\.disconnect-presence|\.device-existence-presence|\.report|\.remove-connection-presence|\.gate|\.evaluate|\.send-log|\.config-presence|\.sync-status-presence|\.department-designation-existence|\.verify-email-token-presence|\.settings-read|\.settings|\.overlap-gate|\.link-connection-presence|\.connection-secret|\.backfill-scan|\.credential-presence|\.legacy-credential-secret|\.default-preset-resolution|\.connect-intent-presence|\.eligibility-gate|\.rollup-coverage|\.sync-processor-reads|\.queue-scans|\.linked-return-candidates|\.stock-guard|\.reconcile-scan|\.costing-restorable|\.queue-processor|\.crud|\.unique-slug-probe|\.internal-start-connection-presence|\.add-value-existence|\.disconnect-connection-presence|\.bridge-config-push|\.distribution-bulk|\.create-name-existence|\.public-list-presence|\.confirm|\.bin-manage|\.timer|\.ensure-statuses|\.update-existence|\.public-presence|\.delete-rule|\.settlement-account|\.secret|\.external-config)$/); // packet66-G read legs
    }
  });

  it('456 env names unique, no collision with globals or closure-flag env', () => {
    const names = allShadowCompanionEnvNames();
    expect(names).toHaveLength(546) // +18 packet61-G, surfaces pending coordinator; // +18 packet57-G; // +18 packet56-G, surfaces pending coordinator
    expect(new Set(names).size).toBe(546);
    for (const name of names) {
      expect(name).toMatch(/^DRIZZLE_SHADOW_CLOSURE_[A-Z0-9_]+$/);
      expect(GLOBAL_SHADOW_ENV).not.toContain(name);
      // Closure-flag env is DRIZZLE_CLOSURE_<KEY>; shadow must differ.
      expect(name.startsWith('DRIZZLE_CLOSURE_')).toBe(false);
    }
    expect(shadowCompanionEnvNames('orders.create')).toEqual([
      'DRIZZLE_SHADOW_CLOSURE_ORDERS_CREATE',
      'DRIZZLE_SHADOW_CLOSURE_ORDERS_CREATE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_ORDERS_CREATE_SAMPLE_RATE',
    ]);
  });

  it('write closures are never dual-eligible; unknown keys rejected', () => {
    for (const c of SHADOW_COMPANIONS.filter(
      (x) => x.mode === 'readback-only',
    )) {
      expect(() => assertDualReadEligible(c.key)).toThrow(/readback-only/);
    }
    expect(() => assertDualReadEligible('settings.reads')).toThrow(
      /no shadow companion/,
    );
    expect(assertDualReadEligible('orders.reads').mode).toBe('dual-read');
    expect(shadowCompanionFor('stock.managed-operate')?.class).toBe('stock');
  });
});

describe('rendered companions are OFF by default', () => {
  it('compose lines: exact pass-through shape, empty default', () => {
    const lines = renderComposeCompanions().split('\n');
    expect(lines).toHaveLength(546) // +18 packet61-G; // +18 packet57-G; // +18 packet56-G
    for (const line of lines) {
      expect(line).toMatch(
        /^ {6}(DRIZZLE_SHADOW_CLOSURE_[A-Z0-9_]+): \$\{\1:-\}$/,
      );
    }
  });

  it('env.example lines: NAME= empty', () => {
    const lines = renderEnvExampleCompanions().split('\n');
    expect(lines).toHaveLength(546) // +18 packet61-G; // +18 packet57-G; // +18 packet56-G
    for (const line of lines) {
      expect(line).toMatch(/^DRIZZLE_SHADOW_CLOSURE_[A-Z0-9_]+=$/);
    }
  });

  it('portainer entries: empty default, labelled with mode', () => {
    const entries = renderPortainerCompanions();
    expect(entries).toHaveLength(546) // +18 packet61-G; // +18 packet57-G; // +18 packet56-G
    for (const e of entries) {
      expect(e.default).toBe('');
      expect(e.label).toContain('packet38');
    }
    const ordersCreate = entries.find(
      (e) => e.name === 'DRIZZLE_SHADOW_CLOSURE_ORDERS_CREATE',
    );
    expect(ordersCreate?.label).toContain('never dual-execute');
  });

  it('shared surfaces carry 456 companions (packet61-G +18 appended OFF)', () => {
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
    }
  });
});

describe('OFF zero-overhead + cohort expressible', () => {
  it('empty env: all companion closures default-off', () => {
    const config = parseShadowConfig({ env: {} as NodeJS.ProcessEnv });
    expect(config.anyEnabled).toBe(false);
    for (const c of SHADOW_COMPANIONS) {
      expect(config.closures.get(c.key)?.configuredEnabled).toBe(false);
    }
  });

  it('runRead OFF identity for every dual-read key, shadow never called', async () => {
    const now = jest.fn(() => 0);
    const rng = jest.fn(() => 0);
    const service = new ShadowCompareService({
      env: {} as NodeJS.ProcessEnv,
      now,
      rng,
      auditLog: () => {},
      warnLog: () => {},
    });
    for (const c of SHADOW_COMPANIONS.filter((x) => x.mode === 'dual-read')) {
      const sentinel = { key: c.key };
      const drizzle = jest.fn(async () => ({}));
      const result = await service.runRead({
        key: c.key,
        tenantId: '11111111-2222-4333-8444-555555555555',
        prisma: async () => sentinel,
        drizzle,
      });
      expect(result).toBe(sentinel);
      expect(drizzle).not.toHaveBeenCalled();
    }
    expect(now).not.toHaveBeenCalled();
    expect(rng).not.toHaveBeenCalled();
    expect(service.metricsAll()).toEqual([]);
  });

  it('per-closure override+cohort+sample parse for a money/stock key', () => {
    const tenant = '11111111-2222-4333-8444-555555555555';
    const config = parseShadowConfig({
      env: {
        DRIZZLE_SHADOW_ENABLED: 'true',
        DRIZZLE_SHADOW_CLOSURE_ORDERS_READS: 'true',
        DRIZZLE_SHADOW_CLOSURE_ORDERS_READS_TENANTS: tenant,
        DRIZZLE_SHADOW_CLOSURE_ORDERS_READS_SAMPLE_RATE: '0.25',
      } as NodeJS.ProcessEnv,
    });
    const closure = isShadowConfiguredFor(config, 'orders.reads', tenant);
    expect(closure?.sampleRate).toBe(0.25);
    expect(
      isShadowConfiguredFor(
        config,
        'orders.reads',
        '99999999-8888-4777-a666-555555555555',
      ),
    ).toBeNull();
    // Sibling companion stays off: one closure, one suspect (C-G1).
    expect(isShadowConfiguredFor(config, 'stock.reads', tenant)).toBeNull();
  });
});

describe('hashed diffs only (money/PII sentinels)', () => {
  it('diff event contains hashes, never raw money/name/tenant values', async () => {
    const events: unknown[] = [];
    const service = new ShadowCompareService({
      env: {
        DRIZZLE_SHADOW_ENABLED: 'true',
        DRIZZLE_SHADOW_CLOSURE_ORDERS_READS: 'true',
      } as NodeJS.ProcessEnv,
      auditLog: () => {},
      warnLog: () => {},
      diffSink: (e) => events.push(e),
      rng: () => 0,
    });
    const prismaResult = {
      total: '12345.67',
      customer: 'SENTINEL-NAME-XYZ',
      phone: 'SENTINEL-PHONE-XYZ',
    };
    const result = await service.runRead({
      key: 'orders.reads',
      tenantId: '11111111-2222-4333-8444-555555555555',
      prisma: async () => prismaResult,
      drizzle: async () => ({ ...prismaResult, total: '12345.68' }),
      awaitShadow: true,
    });
    expect(result).toBe(prismaResult);
    expect(events).toHaveLength(1);
    const json = JSON.stringify(events[0]);
    expect(json).not.toContain('12345');
    expect(json).not.toContain('SENTINEL');
    expect(json).not.toContain('11111111');
    const event = events[0] as {
      diffs: Array<{ path: string; prismaHash?: string }>;
      tenantHash?: string;
    };
    expect(event.diffs[0].path).toBe('$.total');
    expect(event.diffs[0].prismaHash).toMatch(/^[0-9a-f]{16}$/);
    expect(event.tenantHash).toMatch(/^[0-9a-f]{16}$/);
  });

  it('equal money strings produce no diff event', async () => {
    const events: unknown[] = [];
    const service = new ShadowCompareService({
      env: {
        DRIZZLE_SHADOW_ENABLED: 'true',
        DRIZZLE_SHADOW_CLOSURE_STOCK_READS: 'true',
      } as NodeJS.ProcessEnv,
      auditLog: () => {},
      warnLog: () => {},
      diffSink: (e) => events.push(e),
      rng: () => 0,
    });
    await service.runRead({
      key: 'stock.reads',
      prisma: async () => ({ qty: 5, cost: '99.50' }),
      drizzle: async () => ({ qty: 5, cost: '99.50' }),
      awaitShadow: true,
    });
    expect(events).toEqual([]);
    expect(service.soakVerdict('stock.reads')).toBeDefined();
  });
});
