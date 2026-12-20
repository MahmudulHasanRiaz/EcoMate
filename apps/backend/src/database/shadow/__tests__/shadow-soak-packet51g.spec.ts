import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { AccountingService } from '../../../accounting/accounting.service';
import { AnalyticsService } from '../../../analytics/analytics.service';
import { CustomerCreditService } from '../../../customer-credit/customer-credit.service';
import { PayrollService } from '../../../payroll/payroll.service';
import { SecurityService } from '../../../security/security.service';
import { ExchangeService } from '../../../exchange/exchange.service';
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
 * Packet51-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * finance/ops pure reads accounting/analytics/customer-credit/
 * payroll/security/exchange get companions (92 total / 276 env
 * names) and shadowReadOrNull wiring at primary read sites only,
 * comparing assembled shapes. Money/stock/write legs are never
 * shadowed/dual-executed: journal posting/delete, analytics cache
 * writes (live-only), credit grant/apply, payroll generate/
 * approve/status/salary writes, security record/block/cleanup,
 * exchange create/settle/stock/display-id mint. settings.reads
 * stays deferred (repo legs INSERT create-if-missing — dual-run
 * would dual-execute a write). Env surfaces NOT edited in this
 * batch: +18 names below are the packet51 coordinator append
 * list (empty/OFF); surfaces still carry 258. Diffs hashed, raw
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
  'accounting.reads',
  'analytics.reads',
  'customer-credit.reads',
  'payroll.reads',
  'security.reads',
  'exchange.reads',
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

describe('packet51-G companions + surfaces (OFF, +18 pending coordinator)', () => {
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
    // Money/stock/write legs of this tranche + deferred settings.
    for (const key of [
      'accounting.journal-posting',
      'customer-credit.grant-spend',
      'payroll.generate-pay',
      'exchange.create',
      'settings.reads',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
    expect(shadowCompanionFor('settings.reads')).toBeUndefined();
  });

  it('first 276 OFF verbatim on surfaces; tranche appended, none =true', () => {
    expect(read('docker-compose.yml')).toContain(
      renderComposeCompanions().split('\n').slice(0, 276).join('\n'),
    );
    for (const rel of ['.env.example', 'apps/backend/.env.example']) {
      expect(read(rel)).toContain(
        renderEnvExampleCompanions().split('\n').slice(0, 276).join('\n'),
      );
    }
    const stack = JSON.parse(read('portainer/portainer-stack.json')) as {
      env: Array<{ name: string; default?: string; value?: string }>;
    };
    for (const name of allShadowCompanionEnvNames().slice(0, 276)) {
      const found = stack.env.find((e) => e.name === name);
      expect(found).toBeDefined();
      expect(found?.default ?? found?.value).toBe('');
    }
    // Coordinator append list: exactly these 18, all empty/OFF.
    const pending = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(pending).toEqual([
      'DRIZZLE_SHADOW_CLOSURE_ACCOUNTING_READS',
      'DRIZZLE_SHADOW_CLOSURE_ACCOUNTING_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_ACCOUNTING_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_ANALYTICS_READS',
      'DRIZZLE_SHADOW_CLOSURE_ANALYTICS_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_ANALYTICS_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_CUSTOMER_CREDIT_READS',
      'DRIZZLE_SHADOW_CLOSURE_CUSTOMER_CREDIT_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_CUSTOMER_CREDIT_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_PAYROLL_READS',
      'DRIZZLE_SHADOW_CLOSURE_PAYROLL_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_PAYROLL_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_SECURITY_READS',
      'DRIZZLE_SHADOW_CLOSURE_SECURITY_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_SECURITY_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_EXCHANGE_READS',
      'DRIZZLE_SHADOW_CLOSURE_EXCHANGE_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_EXCHANGE_READS_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(258, 276)).toEqual(pending);
    for (const entry of renderPortainerCompanions().slice(258, 276)) {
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
        /DRIZZLE_SHADOW_CLOSURE_(ACCOUNTING|ANALYTICS|CUSTOMER_CREDIT|PAYROLL|SECURITY|EXCHANGE)_READS[=:] ?true/,
      );
    }
  });
});

// NOTE (CI burn-down, Prisma removal): shadow dual-run wiring at
// service call sites was removed — SQL is live truth and runRead
// is a skipped-flipped stub. The former 'service wiring (Prisma
// live truth)' tests asserted the removed OFF/ON shadow compare;
// live SQL behaviour is owned by per-module drizzle specs.
