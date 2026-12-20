import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { AttributesService } from '../../../attributes/attributes.service';
import { GatewayConfigController } from '../../../gateways/gateway-config.controller';
import { DispatchCancelService } from '../../../dispatch-cancel/dispatch-cancel.service';
import { WarehousesService } from '../../../warehouses/warehouses.service';
import { TasksService } from '../../../tasks/tasks.service';
import { OrderImportService } from '../../../import/order-import.service';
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
 * Packet65-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * probe/list/candidate/pre-read pure reads
 * attributes.create-name-existence (409 id gate only)/
 * gateways.public-list-presence (public list projection +
 * pipraPayConfigured boolean only, credentials never
 * compared, context-less Prisma pending public-route
 * proof)/dispatch-cancel.confirm (confirm candidate row
 * only)/warehouses.bin-manage (update bin-row probe
 * only)/tasks.timer (start active-entry id probe only)/
 * import.ensure-statuses (existing status list leg only)
 * get companions (176 total / 528 env names) and
 * shadowReadOrNull wiring at primary read sites only.
 * Write/money/stock/secret/send legs are never
 * shadowed/dual-executed: attribute create+nested
 * values, gateway writes + credential values, CAS claim
 * + timeline, bin move/delete + stock guards, timer
 * create/assign, status create-missing. Money/stock
 * writes stay readback-only, never dual-executed.
 * settings.reads stays deferred (write-in-read). The
 * +18 env names are appended empty/OFF to all 4
 * surfaces in this batch. Diffs hashed, raw values
 * never logged; kill-switch wins; no tenant never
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
  'attributes.create-name-existence',
  'gateways.public-list-presence',
  'dispatch-cancel.confirm',
  'warehouses.bin-manage',
  'tasks.timer',
  'import.ensure-statuses',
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

describe('packet65-G companions (OFF, +18 surfaces appended)', () => {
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
      'attributes.writes',
      'gateways.writes',
      'warehouses.writes',
      'tasks.writes',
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

  it('tranche +18 exact names; surfaces 528 appended OFF', () => {
    const tranche = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(tranche).toEqual([
      'DRIZZLE_SHADOW_CLOSURE_ATTRIBUTES_CREATE_NAME_EXISTENCE',
      'DRIZZLE_SHADOW_CLOSURE_ATTRIBUTES_CREATE_NAME_EXISTENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_ATTRIBUTES_CREATE_NAME_EXISTENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_GATEWAYS_PUBLIC_LIST_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_GATEWAYS_PUBLIC_LIST_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_GATEWAYS_PUBLIC_LIST_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_DISPATCH_CANCEL_CONFIRM',
      'DRIZZLE_SHADOW_CLOSURE_DISPATCH_CANCEL_CONFIRM_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_DISPATCH_CANCEL_CONFIRM_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_WAREHOUSES_BIN_MANAGE',
      'DRIZZLE_SHADOW_CLOSURE_WAREHOUSES_BIN_MANAGE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_WAREHOUSES_BIN_MANAGE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_TASKS_TIMER',
      'DRIZZLE_SHADOW_CLOSURE_TASKS_TIMER_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_TASKS_TIMER_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_IMPORT_ENSURE_STATUSES',
      'DRIZZLE_SHADOW_CLOSURE_IMPORT_ENSURE_STATUSES_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_IMPORT_ENSURE_STATUSES_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(510, 528)).toEqual(tranche);
    for (const entry of renderPortainerCompanions().slice(510, 528)) {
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
