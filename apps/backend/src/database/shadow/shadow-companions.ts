import type { ClosureKey } from '../flags/closure-flags.registry';
import {
  shadowCohortEnvName,
  shadowOverrideEnvName,
  shadowSampleRateEnvName,
} from './shadow-config';

/**
 * Per-closure shadow companions (packet38-G, CUTOVER-GATES C1 prep).
 *
 * Packet37-I pinned the gap: the 9 global DRIZZLE_SHADOW_* companions
 * exist OFF in every env surface, but no per-closure
 * DRIZZLE_SHADOW_CLOSURE_<KEY>(+_TENANTS+_SAMPLE_RATE) pass-through
 * does — so cohort-scoped shadow (C-G1: ONE closure, ONE staging test
 * tenant) is not expressible via compose/portainer today.
 *
 * This manifest is the wiring prep for the C1 scope Boss approved in
 * the checklist recommendation: money/stock + high-traffic closures
 * get the automated harness; low-traffic reads keep sampled canonical
 * comparison and need no companions. It deliberately does NOT edit
 * the shared surfaces (docker-compose.yml, both .env.example,
 * portainer/portainer-stack.json, closure-flags.registry.ts) — the
 * coordinator applies the rendered lines below to all four surfaces
 * in the integration change (change-completeness), all defaults
 * empty/OFF, and updates the packet37-I pinned-gap test then.
 *
 * Modes — the safety line of this packet:
 * - 'dual-read': read closure. ShadowCompareService.runRead() may
 *   dual-run Prisma (live truth) vs Drizzle (detached compare,
 *   hashed diffs only) once Boss gates a staging shadow.
 * - 'readback-only': money/stock WRITE closure. Companions exist so
 *   cohort/sample intent is expressible and auditable, but the write
 *   must NEVER be dual-executed (double money/stock movement).
 *   assertDualReadEligible() throws for these keys; their soak is
 *   golden + staging test-tenant cohort flip (SOAK-RUNBOOK §2) with
 *   sampled read-back comparison through a dual-read companion.
 *
 * Nothing imports this module from live code; OFF state is unchanged
 * and zero-overhead (static data, no env read, no allocation at
 * request time). No flag is turned ON by this prep.
 */

export type ShadowCompanionMode = 'dual-read' | 'readback-only';
export type ShadowCompanionClass =
  | 'high-traffic-read'
  | 'money'
  | 'stock';

export interface ShadowCompanion {
  key: ClosureKey;
  mode: ShadowCompanionMode;
  class: ShadowCompanionClass;
  /** Why this closure is in C1 scope; one line, no raw values. */
  rationale: string;
}

const dual = (
  key: ClosureKey,
  rationale: string,
): ShadowCompanion => ({
  key,
  mode: 'dual-read',
  class: 'high-traffic-read',
  rationale,
});

const write = (
  key: ClosureKey,
  cls: 'money' | 'stock',
  rationale: string,
): ShadowCompanion => ({ key, mode: 'readback-only', class: cls, rationale });

export const SHADOW_COMPANIONS: readonly ShadowCompanion[] = [
  // High-traffic reads — dual-read eligible.
  dual('departments.reads', 'first soak candidate (packet37-I pin)'),
  dual('products.reads', 'storefront/admin product lists + detail'),
  dual('orders.reads', 'order list/detail, highest admin traffic'),
  dual('orders.others-read', 'packet36 order read residue'),
  dual('inbox.reads', 'unified inbox thread/message reads'),
  dual('checkout-leads.reads', 'lead list/detail reads'),
  dual('stock.reads', 'stock levels shown on every order surface'),
  dual('inventory.reads', 'inventory list/ledger reads'),
  dual('payments.reads', 'payment list/detail reads'),
  dual('pos.reads', 'POS catalogue/session reads'),
  dual('warehouses.reads', 'stock-adjacent warehouse reads'),
  // Money writes — companions only, never dual-execute.
  write('orders.create', 'money', 'exactly-once order create, exact money'),
  write('payments.create-verify', 'money', 'payment create/verify'),
  write('refunds.create-approve', 'money', 'refund create/approve/complete'),
  write('accounting.journal-posting', 'money', 'journal posting'),
  write('pos.sale-create', 'money', 'exactly-once POS sale'),
  write('checkout-leads.convert', 'money', 'lead convert-to-order'),
  write('coupons.validate-apply', 'money', 'coupon validate/apply + usage'),
  write('purchases.create', 'money', 'purchase totals + counter mint'),
  write('customer-credit.grant-spend', 'money', 'credit grant/spend'),
  write('commissions.engine', 'money', 'commission earning/reversal'),
  // Stock writes — companions only, never dual-execute.
  write('stock.managed-operate', 'stock', 'managed stock operate'),
  write('stock.physical-operate', 'stock', 'physical stock operate'),
  write('stock.physical-reservation', 'stock', 'physical reservation'),
  write('inventory.adjust', 'stock', 'inventory adjustment'),
  write('inventory.transfer', 'stock', 'inventory transfer legs'),
  write('inventory.managed-ledger', 'stock', 'packet37 managed ledger (mode unproven read-only: conservative)'),
  write('orders.status-transition', 'stock', 'status transition + stock legs'),
  write('orders.cancel-return-stock', 'stock', 'cancel return-stock restore'),
  write('purchases.grn', 'stock', 'GRN stock-in, exactly-once'),
  write('dispatch.create', 'stock', 'dispatch create + stock leaves'),
];

const BY_KEY: ReadonlyMap<string, ShadowCompanion> = new Map(
  SHADOW_COMPANIONS.map((c) => [c.key, c]),
);

export function shadowCompanionFor(
  key: string,
): ShadowCompanion | undefined {
  return BY_KEY.get(key);
}

/**
 * Call-site guard for runRead() wiring: only manifest dual-read
 * closures may pass a Drizzle thunk. A money/stock write key (or a
 * key outside C1 scope) throws before anything runs — dual-executing
 * a write is the one shadow failure that moves real money/stock.
 */
export function assertDualReadEligible(key: string): ShadowCompanion {
  const companion = BY_KEY.get(key);
  if (!companion) {
    throw new Error(
      `Closure "${key}" has no shadow companion (outside C1 ` +
        'money/stock + high-traffic scope); sampled comparison only.',
    );
  }
  if (companion.mode !== 'dual-read') {
    throw new Error(
      `Closure "${key}" is ${companion.class} write, readback-only: ` +
        'never dual-execute it in shadow; soak via staging cohort ' +
        'flip + sampled read-back comparison.',
    );
  }
  return companion;
}

/** The 3 companion env names for one closure, in surface order. */
export function shadowCompanionEnvNames(key: string): readonly string[] {
  return [
    shadowOverrideEnvName(key),
    shadowCohortEnvName(key),
    shadowSampleRateEnvName(key),
  ];
}

/** All companion env names, manifest order, no duplicates by construction. */
export function allShadowCompanionEnvNames(): readonly string[] {
  return SHADOW_COMPANIONS.flatMap((c) => shadowCompanionEnvNames(c.key));
}

/**
 * Renderers for the coordinator integration change. Every default is
 * empty (= OFF / unset); applying them changes no behaviour until an
 * operator sets values on staging under the DEC-27 runbook.
 */

/** docker-compose.yml tenant-api environment lines (6-space indent). */
export function renderComposeCompanions(): string {
  return allShadowCompanionEnvNames()
    .map((name) => `      ${name}: \${${name}:-}`)
    .join('\n');
}

/** .env.example + apps/backend/.env.example lines. */
export function renderEnvExampleCompanions(): string {
  return allShadowCompanionEnvNames()
    .map((name) => `${name}=`)
    .join('\n');
}

export interface PortainerEnvEntry {
  default: string;
  label: string;
  name: string;
}

/** portainer/portainer-stack.json env entries (empty default = OFF). */
export function renderPortainerCompanions(): PortainerEnvEntry[] {
  const entries: PortainerEnvEntry[] = [];
  for (const c of SHADOW_COMPANIONS) {
    const [override, cohort, sample] = shadowCompanionEnvNames(c.key);
    const mode =
      c.mode === 'dual-read'
        ? 'dual-read shadow'
        : `${c.class} write, readback-only, never dual-execute`;
    entries.push(
      {
        default: '',
        label: `Shadow override for ${c.key} (${mode}; true/false, empty = DRIZZLE_SHADOW_CLOSURES list decides, packet38)`,
        name: override,
      },
      {
        default: '',
        label: `Shadow tenant-cohort allowlist for ${c.key} (comma-separated tenant UUIDs; empty/* = all tenants, packet38)`,
        name: cohort,
      },
      {
        default: '',
        label: `Shadow sample rate 0..1 for ${c.key} (empty = global DRIZZLE_SHADOW_SAMPLE_RATE, packet38)`,
        name: sample,
      },
    );
  }
  return entries;
}
