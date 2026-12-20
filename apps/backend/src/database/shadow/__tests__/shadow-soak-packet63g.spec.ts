import { attachSqlFake } from '../../../testing/sql-fake';
import { installTenantContext } from '../../../testing/sql-fake';
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { loadLinkedReturnCandidates } from '../../../scanner/purposes/linked-return-candidates';
import { CombosService } from '../../../combos/combos.service';
import { StockReconciliationService } from '../../../stock/stock-reconciliation.service';
import { CostingLotService } from '../../../stock/costing-lot.service';
import { MediaQueueProcessor } from '../../../media/media-queue/media-queue.processor';
import { BlockedEntriesService } from '../../../blocked-entries/blocked-entries.service';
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
 * Packet63-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * candidates/guard/scan/processor/list pure reads
 * scanner.linked-return-candidates (loadLinked leg only)/
 * combos.stock-guard (ok projection)/stock.reconcile-scan
 * (dry-run scan bundle only)/stock.costing-restorable
 * (no-tx quantity only)/media.queue-processor (load leg
 * only)/blocked-entries.crud (findAll list leg only) get
 * companions (164 total / 492 env names) and
 * shadowReadOrNull wiring at primary read sites only.
 * Write/money/stock/secret/send legs are never shadowed/
 * dual-executed: return receive/finalize, combo writes +
 * stock movement, heal/repair writes, FIFO/restore +
 * caller-tx reads, media status writes + derivatives,
 * block create/unblock/expire. Money/stock writes stay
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
  'scanner.linked-return-candidates',
  'combos.stock-guard',
  'stock.reconcile-scan',
  'stock.costing-restorable',
  'media.queue-processor',
  'blocked-entries.crud',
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

describe('packet63-G companions (OFF, +18 surfaces appended)', () => {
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
      'returns.writes',
      'combos.writes',
      'stock.managed-operate',
      'stock.costing-fifo',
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

  it('tranche +18 exact names; surfaces 492 appended OFF', () => {
    const tranche = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(tranche).toEqual([
      'DRIZZLE_SHADOW_CLOSURE_SCANNER_LINKED_RETURN_CANDIDATES',
      'DRIZZLE_SHADOW_CLOSURE_SCANNER_LINKED_RETURN_CANDIDATES_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_SCANNER_LINKED_RETURN_CANDIDATES_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_COMBOS_STOCK_GUARD',
      'DRIZZLE_SHADOW_CLOSURE_COMBOS_STOCK_GUARD_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_COMBOS_STOCK_GUARD_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_STOCK_RECONCILE_SCAN',
      'DRIZZLE_SHADOW_CLOSURE_STOCK_RECONCILE_SCAN_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_STOCK_RECONCILE_SCAN_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_STOCK_COSTING_RESTORABLE',
      'DRIZZLE_SHADOW_CLOSURE_STOCK_COSTING_RESTORABLE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_STOCK_COSTING_RESTORABLE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_MEDIA_QUEUE_PROCESSOR',
      'DRIZZLE_SHADOW_CLOSURE_MEDIA_QUEUE_PROCESSOR_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_MEDIA_QUEUE_PROCESSOR_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_BLOCKED_ENTRIES_CRUD',
      'DRIZZLE_SHADOW_CLOSURE_BLOCKED_ENTRIES_CRUD_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_BLOCKED_ENTRIES_CRUD_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(474, 492)).toEqual(tranche);
    for (const entry of renderPortainerCompanions().slice(474, 492)) {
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
