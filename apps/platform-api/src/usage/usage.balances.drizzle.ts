import { randomUUID } from 'node:crypto';
import BigNumber from 'bignumber.js';
import {
  mintOperatorContext,
  mintSystemContext,
  type PlatformAuditDescriptor,
  type PlatformPurpose,
  type PlatformRole,
  type PlatformTx,
} from '../database';
import { decimalText } from '../pricing/pricing.writes.drizzle';
import type { UsageWriteDeps } from './usage.writes.drizzle';

/**
 * Drizzle/SQL-first metering-balance write path (platform
 * P6-C; usage.writes P5-C pattern, operationClass 'money'
 * because these counters feed billing/margin). Closure
 * `usage.balances`, purpose `usage.balances`
 * (SUPERADMIN/BILLING operator, or system job mint for the
 * scheduled refresh / max-held snapshot job).
 *
 * Converted write legs only — the external tenant fetch stays
 * outside/before the tx in the services, never inside it:
 * - UsageDaily snapshot upsert (refreshTenant write leg):
 *   one statement, all metrics, ON CONFLICT (tenantId, date,
 *   metric) overwrite — identical semantics to the Prisma
 *   raw-SQL statement it replaces. Values are Decimal(18,4):
 *   bound as exact bignumber text rounded once HALF_UP at
 *   4dp (DEC-13), never float arithmetic. Negative/non-finite
 *   values are rejected before the tx (the service already
 *   filters them; this is the fail-closed backstop so a
 *   metering balance can never go negative through this path).
 * - HeldLimitSnapshot record upsert (max-held write leg):
 *   ON CONFLICT (tenantId, date, limitKey) overwrite of a
 *   non-negative integer gauge.
 *
 * COORDINATOR INTEGRATION (shared files, not edited here):
 * register closure 'usage.balances' + env pass-throughs OFF
 * (PLATFORM_DRIZZLE_CLOSURE_USAGE_BALANCES + key in
 * PLATFORM_DRIZZLE_CLOSURES in compose/.env.example/platform
 * .env.example/portainer) and purpose 'usage.balances'
 * (SUPERADMIN/BILLING) with default + allowlisted
 * operationClass 'money' ONLY. Pre-registration the flag
 * check fails to Prisma (snapshot guard) and the purpose
 * mint throws. Golden rerun with the real purpose is owed
 * before any flag ON (DEC-27 soak).
 *
 * Audit divergence (Boss call at flip): the Prisma legs write
 * no audit row; D1 requires an in-tx audit descriptor for
 * money closures, so each snapshot/record gains one audit row
 * (operator or SYSTEM actor). No counter values are audited,
 * only tenant/date/metric keys.
 *
 * PINNED PRISMA: SMS/email balance grant/consume/topup/adjust
 * (src/sms-balance, src/email-balance — outside this batch's
 * edit scope; lots + ledger + balanceCached, consume already
 * SELECT … FOR UPDATE + conditional decrement, grant/credit/
 * adjust still read-then-write balanceCached and must become
 * conditional increments in their own batch), ceiling
 * checkTenant (pricing; external fetch + invoice + mail).
 */

export const USAGE_BALANCES_CLOSURE = 'usage.balances' as const;
export const USAGE_BALANCES_PURPOSE = 'usage.balances' as const;

export interface UsageBalancesActor {
  id: string;
  role: string;
}

export function usageBalancesEnabled(deps: UsageWriteDeps): boolean {
  if (!deps.platformDb || !deps.closureFlags) return false;
  const known = deps.closureFlags
    .snapshot()
    .some((state) => state.key === USAGE_BALANCES_CLOSURE);
  return known && deps.closureFlags.isEnabled(USAGE_BALANCES_CLOSURE as never);
}

/**
 * Run one metering-balance write. Operator identity when an
 * actor is threaded (console refresh), otherwise the named
 * system job (scheduled refresh / snapshot job).
 */
export function runUsageBalance<T>(
  deps: UsageWriteDeps,
  identity: { actor?: UsageBalancesActor; job: string },
  audit:
    | PlatformAuditDescriptor
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    | ((result: any) => PlatformAuditDescriptor),
  fn: (tx: PlatformTx) => Promise<T>,
): Promise<T> {
  const ctx =
    identity.actor?.id && identity.actor?.role
      ? mintOperatorContext({
          operatorId: identity.actor.id,
          role: identity.actor.role as PlatformRole,
          purpose: USAGE_BALANCES_PURPOSE as PlatformPurpose,
          operationClass: 'money',
        })
      : mintSystemContext({
          job: identity.job,
          purpose: USAGE_BALANCES_PURPOSE as PlatformPurpose,
          operationClass: 'money',
        });
  return deps.platformDb!.withPlatform(ctx, fn, {
    audit: audit as
      | PlatformAuditDescriptor
      | ((result: T) => PlatformAuditDescriptor),
  });
}

function wallTime(value: Date): string {
  return value.toISOString().replace('Z', '');
}

function dateOnly(value: Date): string {
  return value.toISOString().slice(0, 10);
}

/** Exact 4dp text for a UsageDaily value; rejects negative. */
export function usageValueText(value: number): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error('Usage value must be a non-negative finite number');
  }
  // bignumber via decimalText: shortest round-trip text in,
  // rounded once HALF_UP at the Decimal(18,4) column scale.
  const text = decimalText(value, 4);
  if (new BigNumber(text).isNegative()) {
    throw new Error('Usage value must be a non-negative finite number');
  }
  return text;
}

/**
 * One-statement UsageDaily snapshot upsert (whole snapshot per
 * tx). Duplicate metric keys in one call would violate the
 * ON CONFLICT cardinality rule in Postgres, so last-wins
 * dedupe mirrors the caller's Map construction.
 */
export async function upsertUsageSnapshot(
  tx: PlatformTx,
  tenantId: string,
  date: Date,
  entries: Array<[string, number]>,
  now: Date,
): Promise<number> {
  const deduped = new Map(entries);
  if (deduped.size === 0) return 0;
  const params: unknown[] = [];
  const tuples: string[] = [];
  for (const [metric, value] of deduped) {
    params.push(
      randomUUID(),
      tenantId,
      dateOnly(date),
      metric,
      usageValueText(value),
      wallTime(now),
    );
    const base = params.length - 6;
    tuples.push(
      `($${base + 1}, $${base + 2}, $${base + 3}::date, ` +
        `$${base + 4}, $${base + 5}::numeric, $${base + 6}::timestamp)`,
    );
  }
  await tx.query(
    'INSERT INTO "UsageDaily" (id, "tenantId", date, metric, ' +
      'value, "updatedAt") VALUES ' +
      tuples.join(', ') +
      ' ON CONFLICT ("tenantId", date, metric) ' +
      'DO UPDATE SET value = EXCLUDED.value, ' +
      '"updatedAt" = EXCLUDED."updatedAt"',
    params,
  );
  return deduped.size;
}

export interface HeldLimitSnapshotRow {
  id: string;
  tenantId: string;
  date: Date;
  limitKey: string;
  held: number;
  updatedAt: Date;
}

/** HeldLimitSnapshot upsert; held is a non-negative integer. */
export async function upsertHeldLimitSnapshot(
  tx: PlatformTx,
  tenantId: string,
  date: Date,
  limitKey: string,
  held: number,
  now: Date,
): Promise<HeldLimitSnapshotRow> {
  if (!Number.isInteger(held) || held < 0) {
    throw new Error('held must be a non-negative integer');
  }
  const rows = await tx.query<Record<string, unknown>>(
    'INSERT INTO "HeldLimitSnapshot" (id, "tenantId", date, ' +
      '"limitKey", held, "updatedAt") VALUES ' +
      '($1, $2, $3::date, $4, $5, $6::timestamp) ' +
      'ON CONFLICT ("tenantId", date, "limitKey") ' +
      'DO UPDATE SET held = EXCLUDED.held, ' +
      '"updatedAt" = EXCLUDED."updatedAt" ' +
      'RETURNING id, "tenantId", date::text AS date, "limitKey", ' +
      'held, ("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt"',
    [randomUUID(), tenantId, dateOnly(date), limitKey, held, wallTime(now)],
  );
  const row = rows[0];
  return {
    id: row.id as string,
    tenantId: row.tenantId as string,
    date: new Date(`${String(row.date).slice(0, 10)}T00:00:00.000Z`),
    limitKey: row.limitKey as string,
    held: row.held as number,
    updatedAt:
      row.updatedAt instanceof Date
        ? row.updatedAt
        : new Date(`${String(row.updatedAt).replace(' ', 'T')}Z`),
  };
}
