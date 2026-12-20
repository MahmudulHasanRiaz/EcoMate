import { attachSqlFake } from '../../../testing/sql-fake';
import { installTenantContext } from '../../../testing/sql-fake';
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { HrLeaveService } from '../../../hr-leave/hr-leave.service';
import { InboxChannelsService } from '../../../inbox/inbox-channels.service';
import { MarketingConnectionsService } from '../../../marketing/marketing-connections.service';
import { PaymentJournalService } from '../../../accounting/payment-journal.service';
import { AttendanceDevicesService } from '../../../attendance-devices/attendance-devices.service';
import { CourierManagerController } from '../../../courier-manager/courier-manager.controller';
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
 * Packet61-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * gate/presence/scan pure reads hr-leave.overlap-gate
 * (existence boolean only)/inbox.link-connection-presence/
 * marketing.connection-secret (platform read leg only)/
 * accounting.backfill-scan (scan rows only)/attendance-
 * devices.credential-presence (existing-probe read leg
 * only)/courier-manager.legacy-credential-secret (masked-
 * list read leg only, no seed insert) get companions
 * (152 total / 456 env names) and shadowReadOrNull wiring
 * at primary read sites only, comparing secret-free
 * projections (existence boolean, id/channel/status/
 * metadata + token presence, platform id/slug, candidate
 * id/amount strings, id/hasCredentials, masked
 * fieldsPresent list). Write/money/stock/secret legs are
 * never shadowed/dual-executed: leave create/approve,
 * entity link update/audit, connection create/update/
 * remove + token values, journal posters/posting, device
 * create/update/delete + credential value, credential
 * seed/upsert/toggle/reveal + secret values. Money/stock
 * writes stay readback-only, never dual-executed.
 * settings.reads stays deferred (write-in-read). The +18
 * env names are reported to the packet61 coordinator for
 * the shared surfaces (append empty/OFF); surfaces still
 * carry 438 in this batch. Diffs hashed, raw values never
 * logged; kill-switch wins; no tenant never shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
installTenantContext(TENANT);
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'hr-leave.overlap-gate',
  'inbox.link-connection-presence',
  'marketing.connection-secret',
  'accounting.backfill-scan',
  'attendance-devices.credential-presence',
  'courier-manager.legacy-credential-secret',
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

describe('packet61-G companions (OFF, +18 coordinator surfaces appended)', () => {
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
    expect(SHADOW_COMPANIONS).toHaveLength(182);
    expect(allShadowCompanionEnvNames()).toHaveLength(546);
    for (const c of SHADOW_COMPANIONS.filter(
      (x) => x.mode === 'readback-only',
    )) {
      expect(() => assertDualReadEligible(c.key)).toThrow(/readback-only/);
    }
    // Write/money/stock/secret legs of this tranche + deferred.
    for (const key of [
      'hr-leave.writes',
      'inbox.writes',
      'marketing.writes',
      'accounting.journal-posting',
      'attendance-devices.crud',
      'courier-manager.writes',
      'orders.create',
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
      'DRIZZLE_SHADOW_CLOSURE_HR_LEAVE_OVERLAP_GATE',
      'DRIZZLE_SHADOW_CLOSURE_HR_LEAVE_OVERLAP_GATE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_HR_LEAVE_OVERLAP_GATE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_INBOX_LINK_CONNECTION_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_INBOX_LINK_CONNECTION_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_INBOX_LINK_CONNECTION_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_MARKETING_CONNECTION_SECRET',
      'DRIZZLE_SHADOW_CLOSURE_MARKETING_CONNECTION_SECRET_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_MARKETING_CONNECTION_SECRET_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_ACCOUNTING_BACKFILL_SCAN',
      'DRIZZLE_SHADOW_CLOSURE_ACCOUNTING_BACKFILL_SCAN_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_ACCOUNTING_BACKFILL_SCAN_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_ATTENDANCE_DEVICES_CREDENTIAL_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_ATTENDANCE_DEVICES_CREDENTIAL_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_ATTENDANCE_DEVICES_CREDENTIAL_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_COURIER_MANAGER_LEGACY_CREDENTIAL_SECRET',
      'DRIZZLE_SHADOW_CLOSURE_COURIER_MANAGER_LEGACY_CREDENTIAL_SECRET_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_COURIER_MANAGER_LEGACY_CREDENTIAL_SECRET_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(438, 456)).toEqual(tranche);
    for (const entry of renderPortainerCompanions().slice(438, 456)) {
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
      // Coordinator appends the +18 empty/OFF at integration.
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
