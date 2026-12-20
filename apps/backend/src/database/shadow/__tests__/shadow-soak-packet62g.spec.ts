import { attachSqlFake } from '../../../testing/sql-fake';
import { installTenantContext } from '../../../testing/sql-fake';
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { EmployeesService } from '../../../employees/employees.service';
import { InboxChannelsService } from '../../../inbox/inbox-channels.service';
import { TrackingEligibilityGate } from '../../../tracking/tracking-eligibility-gate';
import { AnalyticsDailyRollupRefreshService } from '../../../business-analytics/rollups/rollup-refresh.service';
import { StoreProductSyncProcessor } from '../../../stores/sync/sync.processors';
import { MediaQueueService } from '../../../media/media-queue/media-queue.service';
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
 * Packet62-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * resolution/presence/gate/coverage/processor/scan pure
 * reads employees.default-preset-resolution (id-only)/
 * inbox.connect-intent-presence/tracking.eligibility-gate
 * (idempotency prefix only)/business-analytics.rollup-
 * coverage (coverage-report leg only)/stores.sync-
 * processor-reads (fanOut id/kind leg only)/media.queue-
 * scans (backfill page leg only) get companions (158
 * total / 474 env names) and shadowReadOrNull wiring at
 * primary read sites only, comparing secret-free
 * projections (resolved id, channelView fields + token
 * presence, source fields + idempotency prefix, coverage
 * dates/count, store id/kind, media id page). Write/
 * money/stock/secret/send legs are never shadowed/dual-
 * executed: employee create, channel asserts/apps/OAuth,
 * tracking capture/dispatch, rollup refresh/backfill +
 * earliest-order leg, sweep/gate reads + sync enqueue/run
 * writes, media enqueue + other scan legs. Money/stock
 * writes stay readback-only, never dual-executed.
 * settings.reads stays deferred (write-in-read). The +18
 * env names are reported to the packet62 coordinator for
 * the shared surfaces (append empty/OFF); surfaces still
 * carry 456 in this batch. Diffs hashed, raw values never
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
  'employees.default-preset-resolution',
  'inbox.connect-intent-presence',
  'tracking.eligibility-gate',
  'business-analytics.rollup-coverage',
  'stores.sync-processor-reads',
  'media.queue-scans',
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

describe('packet62-G companions (OFF, +18 coordinator surfaces pending)', () => {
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
    // Write/money/stock/secret/send legs of this tranche + deferred.
    for (const key of [
      'employees.writes',
      'inbox.writes',
      'tracking.dispatcher',
      'business-analytics.writes',
      'stores.writes',
      'media.writes',
      'orders.create',
      'settings.reads',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
    expect(shadowCompanionFor('settings.reads')).toBeUndefined();
  });

  it('tranche +18 exact names; surfaces 474 appended OFF', () => {
    const tranche = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(tranche).toEqual([
      'DRIZZLE_SHADOW_CLOSURE_EMPLOYEES_DEFAULT_PRESET_RESOLUTION',
      'DRIZZLE_SHADOW_CLOSURE_EMPLOYEES_DEFAULT_PRESET_RESOLUTION_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_EMPLOYEES_DEFAULT_PRESET_RESOLUTION_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_INBOX_CONNECT_INTENT_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_INBOX_CONNECT_INTENT_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_INBOX_CONNECT_INTENT_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_TRACKING_ELIGIBILITY_GATE',
      'DRIZZLE_SHADOW_CLOSURE_TRACKING_ELIGIBILITY_GATE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_TRACKING_ELIGIBILITY_GATE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_BUSINESS_ANALYTICS_ROLLUP_COVERAGE',
      'DRIZZLE_SHADOW_CLOSURE_BUSINESS_ANALYTICS_ROLLUP_COVERAGE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_BUSINESS_ANALYTICS_ROLLUP_COVERAGE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_STORES_SYNC_PROCESSOR_READS',
      'DRIZZLE_SHADOW_CLOSURE_STORES_SYNC_PROCESSOR_READS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_STORES_SYNC_PROCESSOR_READS_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_MEDIA_QUEUE_SCANS',
      'DRIZZLE_SHADOW_CLOSURE_MEDIA_QUEUE_SCANS_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_MEDIA_QUEUE_SCANS_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(456, 474)).toEqual(tranche); // packet63-G appended after
    for (const entry of renderPortainerCompanions().slice(456, 474)) {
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
      // Coordinator appended the +18 empty/OFF at integration.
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
