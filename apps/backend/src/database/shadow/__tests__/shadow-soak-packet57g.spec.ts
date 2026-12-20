import { attachSqlFake } from '../../../testing/sql-fake';
import { installTenantContext } from '../../../testing/sql-fake';
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { ShiftService } from '../../../hr-shifts/hr-shifts.service';
import { FeedService } from '../../../feed/feed.service';
import { CourierManagerController } from '../../../courier-manager/courier-manager.controller';
import { HrLeaveService } from '../../../hr-leave/hr-leave.service';
import { HrAttendanceService } from '../../../hr-attendance/hr-attendance.service';
import { SystemSettingsController } from '../../../system-settings/system-settings.controller';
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
 * Packet57-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * presence/gate/balances pure reads hr-shifts.preset-assignment-
 * gate/feed.create-config-presence/courier-manager.webhook-
 * status-presence/hr-leave.balances-calendar/hr-attendance.
 * day-state/system-settings.secret-presence get companions
 * (128 total / 384 env names) and shadowReadOrNull wiring at
 * primary read sites only, comparing secret-free projections
 * (name+isActive, hasSecureToken/hasSecret presence booleans,
 * balances rows, day+sessions row, masked SMTP map; Prisma legs
 * projected/redacted before compare so stored token/secret
 * values are never compared). Write/secret legs are never
 * shadowed/dual-executed: rotation/assignment writes, feed
 * config create + token write, courier credential writes/
 * reveal/generate-secret, leave decisions, attendance punches/
 * adjust, secret setting values + writes. settings.reads stays
 * deferred (write-in-read). The +18 env names are appended
 * empty/OFF to all 4 surfaces in this batch (384 each). Diffs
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
  'hr-shifts.preset-assignment-gate',
  'feed.create-config-presence',
  'courier-manager.webhook-status-presence',
  'hr-leave.balances-calendar',
  'hr-attendance.day-state',
  'system-settings.secret-presence',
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

describe('packet57-G companions (OFF, +18 appended all surfaces)', () => {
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
    expect(SHADOW_COMPANIONS).toHaveLength(182) // +6 packet61-G;;
    expect(allShadowCompanionEnvNames()).toHaveLength(546) // +18 packet61-G, surfaces pending coordinator;;
    for (const c of SHADOW_COMPANIONS.filter(
      (x) => x.mode === 'readback-only',
    )) {
      expect(() => assertDualReadEligible(c.key)).toThrow(/readback-only/);
    }
    // Write/secret legs of this tranche + deferred settings.
    for (const key of [
      'hr-shifts.writes',
      'feed.writes',
      'courier-manager.writes',
      'hr-leave.writes',
      'hr-attendance.writes',
      'system-settings.writes',
      'system-settings.secret-write',
      'settings.reads',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
    expect(shadowCompanionFor('settings.reads')).toBeUndefined();
  });

  it('tranche +18 exact names; surfaces 384 appended OFF', () => {
    const tranche = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(tranche).toEqual([
      'DRIZZLE_SHADOW_CLOSURE_HR_SHIFTS_PRESET_ASSIGNMENT_GATE',
      'DRIZZLE_SHADOW_CLOSURE_HR_SHIFTS_PRESET_ASSIGNMENT_GATE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_HR_SHIFTS_PRESET_ASSIGNMENT_GATE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_FEED_CREATE_CONFIG_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_FEED_CREATE_CONFIG_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_FEED_CREATE_CONFIG_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_COURIER_MANAGER_WEBHOOK_STATUS_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_COURIER_MANAGER_WEBHOOK_STATUS_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_COURIER_MANAGER_WEBHOOK_STATUS_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_HR_LEAVE_BALANCES_CALENDAR',
      'DRIZZLE_SHADOW_CLOSURE_HR_LEAVE_BALANCES_CALENDAR_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_HR_LEAVE_BALANCES_CALENDAR_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_HR_ATTENDANCE_DAY_STATE',
      'DRIZZLE_SHADOW_CLOSURE_HR_ATTENDANCE_DAY_STATE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_HR_ATTENDANCE_DAY_STATE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_SYSTEM_SETTINGS_SECRET_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_SYSTEM_SETTINGS_SECRET_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_SYSTEM_SETTINGS_SECRET_PRESENCE_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(366, 384)).toEqual(tranche);
    for (const entry of renderPortainerCompanions().slice(366, 384)) {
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
