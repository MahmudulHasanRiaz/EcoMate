import {
  BadRequestException,
  NotFoundException,
} from "@nestjs/common";
import type { PlatformTx } from "../database";
import {
  MAX_MEDIA_RETENTION_DAYS,
  MIN_MEDIA_RETENTION_DAYS,
} from "../retention/retention";
import { mapTenant, TENANT_COLUMNS, tenantById, type TenantRow } from "./tenants.drizzle";

/**
 * Drizzle/SQL-first write path for platform tenants (tenants.writes
 * closure, platform P5-B; follows the blog.writes P4 pattern). Pure
 * functions on a PlatformTx the caller minted via withPlatform under
 * purpose 'tenants.write', operationClass 'write' — this file opens
 * no pool, holds no flag logic, and never falls back to Prisma on
 * error (flag-off is the rollback; TenantsService wires the
 * dual-path selection). Parameterized pure SQL only ($1
 * placeholders, Rust/SQLx-shareable); no raw-SQL escape hatch, no
 * bare pool.
 *
 * Closure grain: each function is the WHOLE logical operation —
 * existence pre-read, validation, the mutation and the RETURNING
 * re-read run on the same tx handle, so a write never splits across
 * Prisma and Drizzle. The AuditLog row is NOT written here:
 * TenantsService passes the audit descriptor to withPlatform and the
 * facade inserts it in the same tx after the mutation (D1
 * fail-closed — audit failure rolls the mutation back). The Prisma
 * path keeps its post-commit audit.record() byte-identical; the
 * Drizzle path must never call it (no double audit).
 *
 * SAFE SUBSET ONLY (P5-B census). Converted: updateMediaRetention —
 * one non-money, non-lifecycle metadata column, operator-only
 * (SUPERADMIN/BILLING at the controller), no external call, no
 * secret read or written, audit already existed on the Prisma path.
 *
 * PINNED on Prisma (everything else in tenants/):
 * - create: tenant + domain + trial subscription creation,
 *   balance-grant side effects, optional owner-password signup +
 *   synchronous provisioning (secret + external + exactly-once).
 * - updateStatus / softDelete / restore: tenant/subscription
 *   lifecycle transitions incl. PAYMENT_PENDING entry/exit (restore
 *   can land ACTIVE), suspension mail + registry-refresh push.
 * - extendTrial: grants free service period (money-semantic).
 * - cancel: subscription billing lifecycle (at-period-end flag and
 *   immediate cancel alike — Boss/coordinator call to widen).
 * - changePlan + applyTrialAddOnSelection: converted P9-B in
 *   tenants.money.drizzle.ts (tenants.money closure, flag OFF).
 * - repairOwner / retryProvisioning / impersonation /
 *   resetOwnerPassword: external central-auth / tenant-backend
 *   calls with INTERNAL_SERVICE_SECRET; audit-only DB writes.
 * - export / purge: PII export, destructive purge, external calls.
 *
 * Parity contract with TenantsService's Prisma path:
 * - Same validation order and messages: 404 missing tenant first,
 *   then the mediaRetentionDays range check (null clears; a set
 *   value must be an integer 30–3650, never below the default).
 * - Return shape is the exact Prisma tenant scalar shape
 *   (tenant.update with no include), via the tenants.reads mapper.
 * - updatedAt: Prisma @updatedAt is client-side; SQL stamps
 *   (now() AT TIME ZONE 'UTC') into the timestamp(3) column, the
 *   same UTC wall time Prisma writes (plans.writes convention).
 *   Every update bumps it, including a same-value/null-clear write.
 * - A 0-row UPDATE after the existence pre-read (concurrent delete
 *   race) throws a P2025-shaped error, matching Prisma update.
 *
 * Deliberate divergences: none in shapes/errors. Timing only — the
 * pre-read runs inside the write tx here vs before it on the Prisma
 * path (stronger, same outcomes).
 */

export interface TenantMediaRetentionWriteResult {
  tenant: TenantRow;
  before: { mediaRetentionDays: number | null };
}

/** Prisma P2025 shape for a 0-row update after existence check. */
function notFoundRace(): Error & { code: string } {
  const err = new Error(
    "An operation failed because it depends on one or more records " +
      "that were required but not found. (Tenant)",
  ) as Error & { code: string };
  err.code = "P2025";
  return err;
}

/**
 * Per-tenant media retention override (Slice 3). Null clears the
 * override (inherit plan > 30-day default). Mirrors
 * TenantsService.updateMediaRetention exactly.
 */
export async function updateTenantMediaRetention(
  tx: PlatformTx,
  id: string,
  days: number | null,
): Promise<TenantMediaRetentionWriteResult> {
  const tenant = await tenantById(tx, id);
  if (!tenant) throw new NotFoundException("Tenant not found");
  if (
    days !== null &&
    (!Number.isInteger(days) ||
      days < MIN_MEDIA_RETENTION_DAYS ||
      days > MAX_MEDIA_RETENTION_DAYS)
  ) {
    throw new BadRequestException(
      `mediaRetentionDays must be null or an integer between ${MIN_MEDIA_RETENTION_DAYS} and ${MAX_MEDIA_RETENTION_DAYS}`,
    );
  }
  const rows = await tx.query(
    `UPDATE "Tenant" AS t SET "mediaRetentionDays" = $1, ` +
      `"updatedAt" = (now() AT TIME ZONE 'UTC') ` +
      `WHERE t.id = $2 RETURNING ${TENANT_COLUMNS}`,
    [days, id],
  );
  if (rows.length === 0) throw notFoundRace();
  return {
    tenant: mapTenant(rows[0]),
    before: { mediaRetentionDays: (tenant.mediaRetentionDays as number | null) ?? null },
  };
}
