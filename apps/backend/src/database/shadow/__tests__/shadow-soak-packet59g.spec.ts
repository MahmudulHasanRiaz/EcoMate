import { attachSqlFake } from '../../../testing/sql-fake';
import { installTenantContext } from '../../../testing/sql-fake';
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { HrLedgersService } from '../../../hr-ledgers/hr-ledgers.service';
import { MarketingConnectionsService } from '../../../marketing/marketing-connections.service';
import { PaymentJournalService } from '../../../accounting/payment-journal.service';
import { StockRouterService } from '../../../stock/stock-router.service';
import { DispatchCancelService } from '../../../dispatch-cancel/dispatch-cancel.service';
import { NotificationsService } from '../../../notifications/notifications.service';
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
 * Packet59-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * presence/gate/evaluate pure reads hr-ledgers.employee-
 * existence/marketing.remove-connection-presence/accounting.
 * gate/stock.gate/dispatch-cancel.evaluate/notifications.
 * send-log (setting-enabled read leg only) get companions
 * (146 total / 438 env names) and shadowReadOrNull wiring at
 * primary read sites only, comparing secret-free projections
 * (id-only, hasAccessToken/hasRefreshToken presence booleans
 * + ad-account count, gate booleans, dispatch rows, setting
 * enabled boolean; Prisma legs projected/redacted before
 * compare so stored token/config values are never compared).
 * Write/money/stock/secret legs are never shadowed/dual-
 * executed: earning/deduction money creates, disconnect/
 * delete/audit, journal posting, stock operate, courier
 * cancel push/apply, notification log create + email
 * dispatch. Money/stock writes stay readback-only, never
 * dual-executed. settings.reads stays deferred (write-in-
 * read). The +18 env names are appended empty/OFF to all 4
 * surfaces in this batch (438 each). Diffs hashed, raw
 * values never logged; kill-switch wins; no tenant never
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
  'hr-ledgers.employee-existence',
  'marketing.remove-connection-presence',
  'accounting.gate',
  'stock.gate',
  'dispatch-cancel.evaluate',
  'notifications.send-log',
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

describe('packet59-G companions (OFF, +18 appended all surfaces)', () => {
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
    // Write/money/stock/secret legs of this tranche + deferred.
    for (const key of [
      'payroll.ledger',
      'marketing.writes',
      'accounting.journal-posting',
      'stock.managed-operate',
      'notifications.writes',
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
      'DRIZZLE_SHADOW_CLOSURE_HR_LEDGERS_EMPLOYEE_EXISTENCE',
      'DRIZZLE_SHADOW_CLOSURE_HR_LEDGERS_EMPLOYEE_EXISTENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_HR_LEDGERS_EMPLOYEE_EXISTENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_MARKETING_REMOVE_CONNECTION_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_MARKETING_REMOVE_CONNECTION_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_MARKETING_REMOVE_CONNECTION_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_ACCOUNTING_GATE',
      'DRIZZLE_SHADOW_CLOSURE_ACCOUNTING_GATE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_ACCOUNTING_GATE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_STOCK_GATE',
      'DRIZZLE_SHADOW_CLOSURE_STOCK_GATE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_STOCK_GATE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_DISPATCH_CANCEL_EVALUATE',
      'DRIZZLE_SHADOW_CLOSURE_DISPATCH_CANCEL_EVALUATE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_DISPATCH_CANCEL_EVALUATE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_NOTIFICATIONS_SEND_LOG',
      'DRIZZLE_SHADOW_CLOSURE_NOTIFICATIONS_SEND_LOG_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_NOTIFICATIONS_SEND_LOG_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(402, 420)).toEqual(tranche);
    for (const entry of renderPortainerCompanions().slice(402, 420)) {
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
