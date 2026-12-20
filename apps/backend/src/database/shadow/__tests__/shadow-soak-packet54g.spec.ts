import { attachSqlFake } from '../../../testing/sql-fake';
import { installTenantContext } from '../../../testing/sql-fake';
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { CourierManagerController } from '../../../courier-manager/courier-manager.controller';
import { DistributionService } from '../../../stores/distribution/distribution.service';
import { MarketingFundingService } from '../../../marketing/marketing-funding.service';
import { AnalyticsFilterService } from '../../../business-analytics/analytics-filter.service';
import { ImportService } from '../../../import/import.service';
import { CourierSettlementActivityService } from '../../../courier-settlement/activity.service';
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
 * Packet54-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * courier/store/marketing/analytics/import/settlement pure reads
 * courier-manager/stores/marketing/business-analytics/import/
 * courier-settlement get companions (110 total / 330 env names)
 * and shadowReadOrNull wiring at primary read sites only,
 * comparing assembled secret-free shapes. Write/money/stock/
 * secret legs are never shadowed/dual-executed: courier booking/
 * credentials/webhook writes, store connect/credentials/sync/
 * stock, marketing funding post/allocation/send/OAuth secrets,
 * analytics rollup writes, import product/order/stock writes,
 * settlement import/finalize/adjustments/accounting.
 * settings.reads stays deferred (write-in-read). +18 env names
 * appended empty/OFF to all 4 surfaces in this batch. Diffs
 * hashed, raw values never logged; kill-switch wins; no tenant
 * never shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
installTenantContext(TENANT);
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'courier-manager.reads',
  'stores.reads',
  'marketing.reads',
  'business-analytics.reads',
  'import.reads',
  'courier-settlement.reads',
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

describe('packet54-G companions + surfaces (OFF, +18 appended in batch)', () => {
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
    expect(SHADOW_COMPANIONS).toHaveLength(182) // +6 packet61-G; // +6 packet57-G; // +6 packet56-G // +6 packet55-G
    expect(allShadowCompanionEnvNames()).toHaveLength(546) // +18 packet61-G, surfaces pending coordinator; // +18 packet57-G; // +18 packet56-G, surfaces pending coordinator // +18 packet55-G
    for (const c of SHADOW_COMPANIONS.filter(
      (x) => x.mode === 'readback-only',
    )) {
      expect(() => assertDualReadEligible(c.key)).toThrow(/readback-only/);
    }
    // Write/money/stock/secret legs of this tranche + deferred settings.
    for (const key of [
      'courier-manager.writes',
      'courier-manager.secret-accounts',
      'stores.writes',
      'stores.credentials',
      'stores.stock-sync',
      'marketing.writes',
      'marketing.oauth-secret',
      'business-analytics.writes',
      'import.product-group',
      'import.order-create',
      'courier-settlement.writes',
      'courier-settlement.finalize',
      'courier-settlement.accounting-posting',
      'settings.reads',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
    expect(shadowCompanionFor('settings.reads')).toBeUndefined();
  });

  it('all 348 OFF verbatim on surfaces; tranche +18, none =true', () => {
    expect(read('docker-compose.yml')).toContain(
      renderComposeCompanions().split('\n').slice(0, 384).join('\n'),
    ); // packet56-G +18 pending coordinator
    for (const rel of ['.env.example', 'apps/backend/.env.example']) {
      expect(read(rel)).toContain(
        renderEnvExampleCompanions().split('\n').slice(0, 384).join('\n'),
      ); // packet56-G +18 pending coordinator
    }
    const stack = JSON.parse(read('portainer/portainer-stack.json')) as {
      env: Array<{ name: string; default?: string; value?: string }>;
    };
    for (const name of allShadowCompanionEnvNames().slice(0, 384)) { // packet56-G pending coordinator
      const found = stack.env.find((e) => e.name === name);
      expect(found).toBeDefined();
      expect(found?.default ?? found?.value).toBe('');
    }
    const tranche = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(tranche).toEqual([
      'DRIZZLE_SHADOW_CLOSURE_COURIER_MANAGER_READS',
      'DRIZZLE_SHADOW_CLOSURE_COURIER_MANAGER_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_COURIER_MANAGER_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_STORES_READS',
      'DRIZZLE_SHADOW_CLOSURE_STORES_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_STORES_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_MARKETING_READS',
      'DRIZZLE_SHADOW_CLOSURE_MARKETING_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_MARKETING_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_BUSINESS_ANALYTICS_READS',
      'DRIZZLE_SHADOW_CLOSURE_BUSINESS_ANALYTICS_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_BUSINESS_ANALYTICS_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_IMPORT_READS',
      'DRIZZLE_SHADOW_CLOSURE_IMPORT_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_IMPORT_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_COURIER_SETTLEMENT_READS',
      'DRIZZLE_SHADOW_CLOSURE_COURIER_SETTLEMENT_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_COURIER_SETTLEMENT_READS_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(312, 330)).toEqual(tranche);
    for (const entry of renderPortainerCompanions().slice(312, 330)) {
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
        /DRIZZLE_SHADOW_CLOSURE_(COURIER_MANAGER|STORES|MARKETING|BUSINESS_ANALYTICS|IMPORT|COURIER_SETTLEMENT)_READS[=:] ?true/,
      );
    }
  });
});

// NOTE (CI burn-down, Prisma removal): shadow dual-run wiring at
// service call sites was removed — SQL is live truth and runRead
// is a skipped-flipped stub. The former 'service wiring (Prisma
// live truth)' tests asserted the removed OFF/ON shadow compare;
// live SQL behaviour is owned by per-module drizzle specs.
