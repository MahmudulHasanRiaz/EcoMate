import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { CachePurgeService } from '../../../cache-purge/cache-purge.service';
import { DashboardQueryService } from '../../../security-dashboard/services/dashboard-query.service';
import { RtnService } from '../../../rtn/rtn.service';
import { MonitoringService } from '../../../tracking/monitoring.service';
import { TenantLimitsService } from '../../../entitlements/tenant-limits.service';
import { TenantEntitlementsService } from '../../../tenancy/tenant-entitlements.service';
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
 * Packet52-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * ops/identity pure reads cache-purge/security-dashboard/rtn/
 * tracking/entitlements/feature-flags get companions (98 total /
 * 294 env names) and shadowReadOrNull wiring at primary read
 * sites only, comparing assembled shapes. Write/money/stock legs
 * are never shadowed/dual-executed: cache purge/version-bump/
 * revalidate, retention update, RTN create/finalize stock
 * restore, tracking capture/dispatch/replay/DLQ, limit
 * enforcement, quota cache writes (live-only, cache-miss count
 * compared). settings.reads stays deferred (write-in-read).
 * +18 env names appended empty/OFF to all 4 surfaces in this
 * batch. Diffs hashed, raw values never logged; kill-switch
 * wins; no tenant never shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
installTenantContext(TENANT);
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'cache-purge.reads',
  'security-dashboard.reads',
  'rtn.reads',
  'tracking.reads',
  'entitlements.reads',
  'feature-flags.reads',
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

describe('packet52-G companions + surfaces (OFF, +18 appended)', () => {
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
    expect(SHADOW_COMPANIONS).toHaveLength(182) // +6 packet61-G; // +6 packet57-G; // +6 packet56-G // +6 packet55-G // +6 packet54-G // +6 packet53-G
    expect(allShadowCompanionEnvNames()).toHaveLength(546) // +18 packet61-G, surfaces pending coordinator; // +18 packet57-G; // +18 packet56-G, surfaces pending coordinator // +18 packet55-G // +18 packet54-G, appended OFF all surfaces // +18 packet53-G, surfaces pending coordinator
    for (const c of SHADOW_COMPANIONS.filter(
      (x) => x.mode === 'readback-only',
    )) {
      expect(() => assertDualReadEligible(c.key)).toThrow(/readback-only/);
    }
    // Write/money/stock legs of this tranche + deferred settings.
    for (const key of [
      'cache-purge.writes',
      'security-dashboard.aggregator',
      'rtn.create',
      'rtn.finalize-full-return',
      'tracking.dispatcher',
      'entitlements.writes',
      'settings.reads',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
    expect(shadowCompanionFor('settings.reads')).toBeUndefined();
  });

  it('all 294 OFF verbatim on surfaces; tranche +18, none =true', () => {
    // Packet53-G: surfaces carry first 294 until coordinator appends +18.
    expect(read('docker-compose.yml')).toContain(
      renderComposeCompanions().split('\n').slice(0, 294).join('\n'),
    );
    for (const rel of ['.env.example', 'apps/backend/.env.example']) {
      expect(read(rel)).toContain(
        renderEnvExampleCompanions().split('\n').slice(0, 294).join('\n'),
      );
    }
    const stack = JSON.parse(read('portainer/portainer-stack.json')) as {
      env: Array<{ name: string; default?: string; value?: string }>;
    };
    for (const name of allShadowCompanionEnvNames().slice(0, 294)) {
      const found = stack.env.find((e) => e.name === name);
      expect(found).toBeDefined();
      expect(found?.default ?? found?.value).toBe('');
    }
    const tranche = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(tranche).toEqual([
      'DRIZZLE_SHADOW_CLOSURE_CACHE_PURGE_READS',
      'DRIZZLE_SHADOW_CLOSURE_CACHE_PURGE_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_CACHE_PURGE_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_SECURITY_DASHBOARD_READS',
      'DRIZZLE_SHADOW_CLOSURE_SECURITY_DASHBOARD_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_SECURITY_DASHBOARD_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_RTN_READS',
      'DRIZZLE_SHADOW_CLOSURE_RTN_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_RTN_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_TRACKING_READS',
      'DRIZZLE_SHADOW_CLOSURE_TRACKING_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_TRACKING_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_ENTITLEMENTS_READS',
      'DRIZZLE_SHADOW_CLOSURE_ENTITLEMENTS_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_ENTITLEMENTS_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_FEATURE_FLAGS_READS',
      'DRIZZLE_SHADOW_CLOSURE_FEATURE_FLAGS_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_FEATURE_FLAGS_READS_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(276, 294)).toEqual(tranche);
    for (const entry of renderPortainerCompanions().slice(276, 294)) {
      expect(entry.default).toBe('');
    }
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
        /DRIZZLE_SHADOW_CLOSURE_(CACHE_PURGE|SECURITY_DASHBOARD|RTN|TRACKING|ENTITLEMENTS|FEATURE_FLAGS)_READS[=:] ?true/,
      );
    }
  });
});

// NOTE (CI burn-down, Prisma removal): shadow dual-run wiring at
// service call sites was removed — SQL is live truth and runRead
// is a skipped-flipped stub. The former 'service wiring (Prisma
// live truth)' tests asserted the removed OFF/ON shadow compare;
// live SQL behaviour is owned by per-module drizzle specs.
