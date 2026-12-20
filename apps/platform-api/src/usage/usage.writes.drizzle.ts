import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import {
  mintOperatorContext,
  type ClosureFlagsService,
  type PlatformAuditDescriptor,
  type PlatformDatabaseService,
  type PlatformPurpose,
  type PlatformRole,
  type PlatformTx,
} from '../database';
import type { UsageActor } from './usage.service';

/**
 * Drizzle/SQL-first SAFE write path for usage (platform P5-C;
 * billing.writes pattern). Closure `usage.writes`, purpose
 * `usage.write` (SUPERADMIN/BILLING — the usage controller write
 * roles): tenant limit-override set/clear only. Pure
 * parameterized SQL on a PlatformTx, whole logical operation per
 * tx, D1 audit descriptor in-tx fail-closed; the Prisma path
 * keeps its post-commit AuditService.record(). The entitlement
 * refresh push stays after commit in the service.
 *
 * COORDINATOR INTEGRATION (shared files, not edited here):
 * register closure 'usage.writes' + env pass-throughs OFF
 * (PLATFORM_DRIZZLE_CLOSURE_USAGE_WRITES + key in
 * PLATFORM_DRIZZLE_CLOSURES in compose/.env.example/platform
 * .env.example/portainer) and purpose 'usage.write'
 * (SUPERADMIN/BILLING, default + allowlisted operationClass
 * 'write' ONLY). Pre-registration the flag check fails to Prisma
 * (snapshot guard) and the purpose mint throws.
 *
 * PINNED PRISMA: refreshTenant/refreshAll/runScheduledRefresh —
 * UsageDaily metering snapshot writes fed by an external tenant
 * fetch + the scheduled job (billing/margin input, system
 * identity, already one raw-SQL upsert statement via Prisma).
 * No money value is written by the converted closure (limit
 * values are non-negative integers), so no decimal handling
 * applies here.
 */

export const USAGE_WRITES_CLOSURE = 'usage.writes' as const;
export const USAGE_WRITE_PURPOSE = 'usage.write' as const;

export interface UsageWriteDeps {
  platformDb?: PlatformDatabaseService;
  closureFlags?: ClosureFlagsService;
}

export function usageWritesEnabled(deps: UsageWriteDeps): boolean {
  if (!deps.platformDb || !deps.closureFlags) return false;
  const known = deps.closureFlags
    .snapshot()
    .some((state) => state.key === USAGE_WRITES_CLOSURE);
  return known && deps.closureFlags.isEnabled(USAGE_WRITES_CLOSURE as never);
}

export function runUsageWrite<T>(
  deps: UsageWriteDeps,
  actor: UsageActor | undefined,
  audit:
    | PlatformAuditDescriptor
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    | ((result: any) => PlatformAuditDescriptor),
  fn: (tx: PlatformTx) => Promise<T>,
): Promise<T> {
  if (!actor?.id || !actor?.role) {
    throw new BadRequestException(
      'Operator identity with role is required for this write',
    );
  }
  const ctx = mintOperatorContext({
    operatorId: actor.id,
    role: actor.role as PlatformRole,
    purpose: USAGE_WRITE_PURPOSE as PlatformPurpose,
    operationClass: 'write',
  });
  return deps.platformDb!.withPlatform(ctx, fn, {
    audit: audit as PlatformAuditDescriptor | ((result: T) => PlatformAuditDescriptor),
  });
}

function wallTime(value: Date): string {
  return value.toISOString().replace('Z', '');
}

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  const text = String(value);
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(
    text,
  );
  return new Date(naive ? `${text.replace(' ', 'T')}Z` : text);
}

async function query<T extends Record<string, unknown>>(
  tx: PlatformTx,
  text: string,
  params: readonly unknown[] = [],
): Promise<T[]> {
  try {
    return await tx.query<T>(text, params);
  } catch (err) {
    if (err && typeof err === 'object') {
      const code = (err as { code?: unknown }).code;
      if (code === '23505' || code === '23503') {
        const constraint = (err as { constraint?: unknown }).constraint;
        const shaped = new Error(
          code === '23505'
            ? 'Unique constraint failed'
            : 'Foreign key constraint failed',
        ) as Error & { code: string; meta: { target?: string } };
        shaped.code = code === '23505' ? 'P2002' : 'P2003';
        shaped.meta =
          typeof constraint === 'string' ? { target: constraint } : {};
        throw shaped;
      }
    }
    throw err;
  }
}

export interface LimitOverrideRow {
  id: string;
  tenantId: string;
  key: string;
  value: number;
  note: string | null;
  createdBy: string | null;
  updatedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const OVERRIDE_RETURNING =
  'id, "tenantId", key, value, note, "createdBy", "updatedBy", ' +
  '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
  '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt"';

function mapOverride(row: Record<string, unknown>): LimitOverrideRow {
  return {
    id: row.id as string,
    tenantId: row.tenantId as string,
    key: row.key as string,
    value: row.value as number,
    note: row.note as string | null,
    createdBy: row.createdBy as string | null,
    updatedBy: row.updatedBy as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

/** Tenant {id, slug} guard read inside the write tx. */
export async function usageTenantSlugById(
  tx: PlatformTx,
  tenantId: string,
): Promise<{ id: string; slug: string } | null> {
  const rows = await query(
    tx,
    'SELECT id, slug FROM "Tenant" WHERE id = $1 LIMIT 1',
    [tenantId],
  );
  return rows.length > 0
    ? { id: rows[0].id as string, slug: rows[0].slug as string }
    : null;
}

export async function limitOverrideByKey(
  tx: PlatformTx,
  tenantId: string,
  key: string,
): Promise<LimitOverrideRow | null> {
  const rows = await query(
    tx,
    `SELECT ${OVERRIDE_RETURNING} FROM "TenantLimitOverride" ` +
      'WHERE "tenantId" = $1 AND key = $2 LIMIT 1',
    [tenantId, key],
  );
  return rows.length > 0 ? mapOverride(rows[0]) : null;
}

/**
 * Prisma upsert parity: the create branch sets createdBy AND
 * updatedBy (usage setOverride passes both), the update branch
 * sets updatedBy only.
 */
export async function upsertLimitOverride(
  tx: PlatformTx,
  data: {
    tenantId: string;
    key: string;
    value: number;
    note: string | null;
    actorId: string | null;
  },
): Promise<LimitOverrideRow> {
  const now = wallTime(new Date());
  const rows = await query(
    tx,
    'INSERT INTO "TenantLimitOverride" (id, "tenantId", key, ' +
      'value, note, "createdBy", "updatedBy", "createdAt", ' +
      '"updatedAt") VALUES ($1, $2, $3, $4, $5, $6, $7, ' +
      '$8::timestamp, $9::timestamp) ' +
      'ON CONFLICT ("tenantId", key) DO UPDATE SET ' +
      'value = EXCLUDED.value, note = EXCLUDED.note, ' +
      '"updatedBy" = EXCLUDED."updatedBy", ' +
      '"updatedAt" = EXCLUDED."updatedAt" ' +
      `RETURNING ${OVERRIDE_RETURNING}`,
    [
      randomUUID(),
      data.tenantId,
      data.key,
      data.value,
      data.note,
      data.actorId,
      data.actorId,
      now,
      now,
    ],
  );
  return mapOverride(rows[0]);
}

export async function deleteLimitOverride(
  tx: PlatformTx,
  id: string,
): Promise<boolean> {
  const rows = await query(
    tx,
    'DELETE FROM "TenantLimitOverride" WHERE id = $1 RETURNING id',
    [id],
  );
  return rows.length > 0;
}
