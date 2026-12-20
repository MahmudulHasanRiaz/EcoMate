import { attachSqlFake } from '../../../testing/sql-fake';
import { installTenantContext } from '../../../testing/sql-fake';
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { ShiftService } from '../../../hr-shifts/hr-shifts.service';
import { FeedService } from '../../../feed/feed.service';
import { EmployeesService } from '../../../employees/employees.service';
import { HrAttendanceService } from '../../../hr-attendance/hr-attendance.service';
import { GatewayConfigController } from '../../../gateways/gateway-config.controller';
import {
  SHADOW_COMPANIONS,
  allShadowCompanionEnvNames,
  assertDualReadEligible,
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
 * Packet56-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * presence/gate pure reads hr-shifts.employee-existence/
 * feed.update-config-presence/feed.regenerate-token-presence/
 * employees.attendance-method-gate/hr-attendance.settings-mode/
 * gateways.payment-form-presence get companions (122 total /
 * 366 env names) and shadowReadOrNull wiring at primary read
 * sites only, comparing secret-free projections (id-only,
 * hasSecureToken/pipraPayConfigured presence booleans,
 * mode-only; Prisma legs projected before compare so stored
 * token/credential values are never compared). Write/secret
 * legs are never shadowed/dual-executed: rotation writes,
 * feed config update + token regenerate writes, employee/
 * attendance writes, gateway writes + credential values.
 * settings.reads stays deferred (write-in-read). The +18 env
 * names are reported to the packet56 coordinator to append
 * empty/OFF to all 4 surfaces; surfaces still carry 348 in
 * this batch. Diffs hashed, raw values never logged;
 * kill-switch wins; no tenant never shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
installTenantContext(TENANT);
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'hr-shifts.employee-existence',
  'feed.update-config-presence',
  'feed.regenerate-token-presence',
  'employees.attendance-method-gate',
  'hr-attendance.settings-mode',
  'gateways.payment-form-presence',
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

describe('packet56-G companions (OFF, +18 pending coordinator surfaces)', () => {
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
    expect(SHADOW_COMPANIONS).toHaveLength(182) // +6 packet61-G; // +6 packet57-G;
    expect(allShadowCompanionEnvNames()).toHaveLength(546) // +18 packet61-G, surfaces pending coordinator; // +18 packet57-G;
    for (const c of SHADOW_COMPANIONS.filter(
      (x) => x.mode === 'readback-only',
    )) {
      expect(() => assertDualReadEligible(c.key)).toThrow(/readback-only/);
    }
    // Write/secret legs of this tranche + deferred settings.
    for (const key of [
      'hr-shifts.writes',
      'feed.writes',
      'employees.writes',
      'hr-attendance.writes',
      'gateways.writes',
      'gateways.credential-merge',
      'settings.reads',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
    expect(shadowCompanionFor('settings.reads')).toBeUndefined();
  });

  it('tranche +18 exact names; surfaces 384 after packet57-G append OFF', () => {
    const tranche = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(tranche).toEqual([
      'DRIZZLE_SHADOW_CLOSURE_HR_SHIFTS_EMPLOYEE_EXISTENCE',
      'DRIZZLE_SHADOW_CLOSURE_HR_SHIFTS_EMPLOYEE_EXISTENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_HR_SHIFTS_EMPLOYEE_EXISTENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_FEED_UPDATE_CONFIG_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_FEED_UPDATE_CONFIG_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_FEED_UPDATE_CONFIG_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_FEED_REGENERATE_TOKEN_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_FEED_REGENERATE_TOKEN_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_FEED_REGENERATE_TOKEN_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_EMPLOYEES_ATTENDANCE_METHOD_GATE',
      'DRIZZLE_SHADOW_CLOSURE_EMPLOYEES_ATTENDANCE_METHOD_GATE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_EMPLOYEES_ATTENDANCE_METHOD_GATE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_HR_ATTENDANCE_SETTINGS_MODE',
      'DRIZZLE_SHADOW_CLOSURE_HR_ATTENDANCE_SETTINGS_MODE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_HR_ATTENDANCE_SETTINGS_MODE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_GATEWAYS_PAYMENT_FORM_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_GATEWAYS_PAYMENT_FORM_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_GATEWAYS_PAYMENT_FORM_PRESENCE_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(348, 366)).toEqual(tranche);
    for (const entry of renderPortainerCompanions().slice(348, 366)) {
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
      // Coordinator appended the +18 empty/OFF at integration (packet56).
      // docker-compose also carries shadow trios for 18 .writes
      // closures outside the companion manifest (546 + 54).
      expect(distinct.size).toBe(rel === 'docker-compose.yml' ? 600 : 546);
      for (const name of tranche) {
        expect(distinct.has(name)).toBe(true);
      }
    }
  });
});

// NOTE (CI burn-down, Prisma removal): shadow dual-run wiring at
// service call sites was removed — SQL is live truth and runRead
// is a skipped-flipped stub. The former 'service wiring (Prisma
// live truth)' tests asserted the removed OFF/ON shadow compare;
// live SQL behaviour is owned by per-module drizzle specs.
