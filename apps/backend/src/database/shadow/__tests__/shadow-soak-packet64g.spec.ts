import { attachSqlFake } from '../../../testing/sql-fake';
import { installTenantContext } from '../../../testing/sql-fake';
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { JobPostingsService } from '../../../job-postings/job-postings.service';
import { InboxInternalController } from '../../../inbox/inbox-internal.controller';
import { AttributesService } from '../../../attributes/attributes.service';
import { MarketingConnectionsService } from '../../../marketing/marketing-connections.service';
import { BridgeConfigPushService } from '../../../stores/bridge-config-push.service';
import { DistributionService } from '../../../stores/distribution/distribution.service';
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
 * Packet64-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * probe/presence/payload/pre-read pure reads
 * job-postings.unique-slug-probe (candidate id probe only)/
 * inbox.internal-start-connection-presence (CONNECTED
 * WhatsApp probe only)/attributes.add-value-existence
 * (404+409 id gates only)/marketing.disconnect-connection-
 * presence (disconnect probe only)/stores.bridge-config-
 * push (config payload sources only)/stores.distribution-
 * bulk (bulkSet pre-reads only) get companions (170 total /
 * 510 env names) and shadowReadOrNull wiring at primary
 * read sites only. Write/money/stock/secret/send legs are
 * never shadowed/dual-executed: posting create/salary,
 * operator profile + conversation create/reopen, attribute
 * value create, provider revocation + token wipe/
 * deactivate/audit, bridge provider push + store secrets,
 * per-row assignment upserts. Money/stock writes stay
 * readback-only, never dual-executed. settings.reads
 * stays deferred (write-in-read). The +18 env names are
 * appended empty/OFF to all 4 surfaces in this batch.
 * Diffs hashed, raw values never logged; kill-switch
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
  'job-postings.unique-slug-probe',
  'inbox.internal-start-connection-presence',
  'attributes.add-value-existence',
  'marketing.disconnect-connection-presence',
  'stores.bridge-config-push',
  'stores.distribution-bulk',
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

describe('packet64-G companions (OFF, +18 surfaces appended)', () => {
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
      'job-postings.writes',
      'inbox.writes',
      'attributes.writes',
      'marketing.writes',
      'stores.writes',
      'orders.create',
      'settings.reads',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
    expect(shadowCompanionFor('settings.reads')).toBeUndefined();
  });

  it('tranche +18 exact names; surfaces 528 appended OFF', () => {
    const tranche = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(tranche).toEqual([
      'DRIZZLE_SHADOW_CLOSURE_JOB_POSTINGS_UNIQUE_SLUG_PROBE',
      'DRIZZLE_SHADOW_CLOSURE_JOB_POSTINGS_UNIQUE_SLUG_PROBE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_JOB_POSTINGS_UNIQUE_SLUG_PROBE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_INBOX_INTERNAL_START_CONNECTION_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_INBOX_INTERNAL_START_CONNECTION_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_INBOX_INTERNAL_START_CONNECTION_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_ATTRIBUTES_ADD_VALUE_EXISTENCE',
      'DRIZZLE_SHADOW_CLOSURE_ATTRIBUTES_ADD_VALUE_EXISTENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_ATTRIBUTES_ADD_VALUE_EXISTENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_MARKETING_DISCONNECT_CONNECTION_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_MARKETING_DISCONNECT_CONNECTION_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_MARKETING_DISCONNECT_CONNECTION_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_STORES_BRIDGE_CONFIG_PUSH',
      'DRIZZLE_SHADOW_CLOSURE_STORES_BRIDGE_CONFIG_PUSH_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_STORES_BRIDGE_CONFIG_PUSH_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_STORES_DISTRIBUTION_BULK',
      'DRIZZLE_SHADOW_CLOSURE_STORES_DISTRIBUTION_BULK_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_STORES_DISTRIBUTION_BULK_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(492, 510)).toEqual(tranche);
    for (const entry of renderPortainerCompanions().slice(492, 510)) {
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
