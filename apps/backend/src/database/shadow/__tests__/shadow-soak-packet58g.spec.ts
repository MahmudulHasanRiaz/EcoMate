import { attachSqlFake } from '../../../testing/sql-fake';
import { installTenantContext } from '../../../testing/sql-fake';
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { HrScheduleService } from '../../../hr-schedule/hr-schedule.service';
import { GatewayConfigController } from '../../../gateways/gateway-config.controller';
import { ShiftService } from '../../../hr-shifts/hr-shifts.service';
import { InboxChannelsService } from '../../../inbox/inbox-channels.service';
import { AttendanceDevicesService } from '../../../attendance-devices/attendance-devices.service';
import { HrAttendanceService } from '../../../hr-attendance/hr-attendance.service';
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
 * Packet58-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * presence/gate/report pure reads hr-schedule.employee-
 * existence/gateways.bank-gateway-presence/hr-shifts.rotation-
 * resolution/inbox.disconnect-presence/attendance-devices.
 * device-existence-presence/hr-attendance.report get
 * companions (134 total / 402 env names) and shadowReadOrNull
 * wiring at primary read sites only, comparing secret-free
 * projections (id-only, hasCredentials/hasAccessToken/
 * hasRefreshToken presence booleans, rotation rows, report
 * rollup; Prisma legs projected/redacted before compare so
 * stored credential/token values are never compared).
 * Write/secret legs are never shadowed/dual-executed:
 * schedule/history writes, bank-account/credential writes,
 * rotation/assignment writes, disconnect token-nulling/
 * release/audit, device mapping/ingest writes, attendance
 * punches/adjust. Money/stock writes stay readback-only,
 * never dual-executed. settings.reads stays deferred
 * (write-in-read). The +18 env names are appended empty/OFF
 * to all 4 surfaces in this batch (402 each). Diffs hashed,
 * raw values never logged; kill-switch wins; no tenant never
 * shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
installTenantContext(TENANT);
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'hr-schedule.employee-existence',
  'gateways.bank-gateway-presence',
  'hr-shifts.rotation-resolution',
  'inbox.disconnect-presence',
  'attendance-devices.device-existence-presence',
  'hr-attendance.report',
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

describe('packet58-G companions (OFF, +18 appended all surfaces)', () => {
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
    // Write/secret/money/stock legs of this tranche + deferred.
    for (const key of [
      'hr-schedule.writes',
      'gateways.writes',
      'hr-shifts.writes',
      'inbox.writes',
      'attendance-devices.crud',
      'hr-attendance.writes',
      'orders.create',
      'stock.managed-operate',
      'settings.reads',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
    expect(shadowCompanionFor('settings.reads')).toBeUndefined();
  });

  it('tranche +18 exact names; surfaces 456 appended OFF', () => {
    const tranche = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(tranche).toEqual([
      'DRIZZLE_SHADOW_CLOSURE_HR_SCHEDULE_EMPLOYEE_EXISTENCE',
      'DRIZZLE_SHADOW_CLOSURE_HR_SCHEDULE_EMPLOYEE_EXISTENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_HR_SCHEDULE_EMPLOYEE_EXISTENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_GATEWAYS_BANK_GATEWAY_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_GATEWAYS_BANK_GATEWAY_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_GATEWAYS_BANK_GATEWAY_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_HR_SHIFTS_ROTATION_RESOLUTION',
      'DRIZZLE_SHADOW_CLOSURE_HR_SHIFTS_ROTATION_RESOLUTION_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_HR_SHIFTS_ROTATION_RESOLUTION_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_INBOX_DISCONNECT_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_INBOX_DISCONNECT_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_INBOX_DISCONNECT_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_ATTENDANCE_DEVICES_DEVICE_EXISTENCE_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_ATTENDANCE_DEVICES_DEVICE_EXISTENCE_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_ATTENDANCE_DEVICES_DEVICE_EXISTENCE_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_HR_ATTENDANCE_REPORT',
      'DRIZZLE_SHADOW_CLOSURE_HR_ATTENDANCE_REPORT_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_HR_ATTENDANCE_REPORT_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(384, 402)).toEqual(tranche);
    for (const entry of renderPortainerCompanions().slice(384, 402)) {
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
