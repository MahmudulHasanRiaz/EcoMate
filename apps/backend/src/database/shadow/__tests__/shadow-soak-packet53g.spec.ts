import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { HrService } from '../../../hr/hr.service';
import { HrSelfServiceService } from '../../../hr-self-service/hr-self-service.service';
import { PosAnalyticsService } from '../../../pos-analytics/pos-analytics.service';
import { GatewayConfigController } from '../../../gateways/gateway-config.controller';
import { SystemSettingsController } from '../../../system-settings/system-settings.controller';
import { CommissionRulesService } from '../../../commissions/commission-rules.service';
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
 * Packet53-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * HR/config pure reads hr/hr-self-service/pos-analytics/gateways/
 * system-settings/commissions get companions (104 total / 312 env
 * names) and shadowReadOrNull wiring at primary read sites only,
 * comparing assembled shapes. Write/money/secret legs are never
 * shadowed/dual-executed: payroll/staff-performance/identity
 * assembly, salary/bank resolve + performance inputs, POS
 * order-chunk scan, gateway credential values + writes + options
 * self-heal (masked credentialKeys shape only), secret setting
 * values + writes (allowlisted non-secret keys only), commission
 * engine/rule writes. settings.reads stays deferred
 * (write-in-read). +18 env names reported to the packet53
 * coordinator for the shared surfaces (append empty/OFF);
 * surfaces carry 294 until that append lands. Diffs hashed, raw
 * values never logged; kill-switch wins; no tenant never shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
installTenantContext(TENANT);
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'hr.reads',
  'hr-self-service.reads',
  'pos-analytics.reads',
  'gateways.reads',
  'system-settings.reads',
  'commissions.reads',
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

describe('packet53-G companions + surfaces (OFF, +18 pending coordinator)', () => {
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
    expect(SHADOW_COMPANIONS).toHaveLength(182) // +6 packet61-G; // +6 packet57-G; // +6 packet56-G // +6 packet55-G // +6 packet54-G
    expect(allShadowCompanionEnvNames()).toHaveLength(546) // +18 packet61-G, surfaces pending coordinator; // +18 packet57-G; // +18 packet56-G, surfaces pending coordinator // +18 packet55-G // +18 packet54-G, appended OFF all surfaces
    for (const c of SHADOW_COMPANIONS.filter(
      (x) => x.mode === 'readback-only',
    )) {
      expect(() => assertDualReadEligible(c.key)).toThrow(/readback-only/);
    }
    // Write/money/secret legs of this tranche + deferred settings.
    for (const key of [
      'commissions.engine',
      'commissions.writes',
      'gateways.writes',
      'gateways.credential-merge',
      'system-settings.writes',
      'pos.session-open',
      'settings.reads',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
    expect(shadowCompanionFor('settings.reads')).toBeUndefined();
  });

  it('first 294 OFF verbatim on surfaces; tranche +18 pending, none =true', () => {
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
      'DRIZZLE_SHADOW_CLOSURE_HR_READS',
      'DRIZZLE_SHADOW_CLOSURE_HR_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_HR_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_HR_SELF_SERVICE_READS',
      'DRIZZLE_SHADOW_CLOSURE_HR_SELF_SERVICE_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_HR_SELF_SERVICE_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_POS_ANALYTICS_READS',
      'DRIZZLE_SHADOW_CLOSURE_POS_ANALYTICS_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_POS_ANALYTICS_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_GATEWAYS_READS',
      'DRIZZLE_SHADOW_CLOSURE_GATEWAYS_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_GATEWAYS_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_SYSTEM_SETTINGS_READS',
      'DRIZZLE_SHADOW_CLOSURE_SYSTEM_SETTINGS_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_SYSTEM_SETTINGS_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_COMMISSIONS_READS',
      'DRIZZLE_SHADOW_CLOSURE_COMMISSIONS_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_COMMISSIONS_READS_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(294, 312)).toEqual(tranche);
    for (const entry of renderPortainerCompanions().slice(294, 312)) {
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
      // Coordinator appends the packet53 +18 empty/OFF to all 4.
      // docker-compose also carries shadow trios for 18 .writes
      // closures outside the companion manifest (546 + 54).
      expect(distinct.size).toBe(rel === 'docker-compose.yml' ? 600 : 546);
      expect(read(rel)).not.toMatch(
        /DRIZZLE_SHADOW_CLOSURE_(HR|HR_SELF_SERVICE|POS_ANALYTICS|GATEWAYS|SYSTEM_SETTINGS|COMMISSIONS)_READS[=:] ?true/,
      );
    }
  });
});

// NOTE (CI burn-down, Prisma removal): shadow dual-run wiring at
// service call sites was removed — SQL is live truth and runRead
// is a skipped-flipped stub. The former 'service wiring (Prisma
// live truth)' tests asserted the removed OFF/ON shadow compare;
// live SQL behaviour is owned by per-module drizzle specs.
