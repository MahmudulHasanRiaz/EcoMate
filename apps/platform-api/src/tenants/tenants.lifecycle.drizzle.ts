import { randomUUID } from "node:crypto";
import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import {
  mintOperatorContext,
  mintSystemContext,
  type ClosureFlagsService,
  type PlatformAuditDescriptor,
  type PlatformDatabaseService,
  type PlatformRole,
  type PlatformTx,
} from "../database";
import {
  DOMAIN_COLUMNS,
  SUBSCRIPTION_COLUMNS,
  TENANT_COLUMNS,
  mapDomain,
  mapSubscription,
  mapTenant,
  planVersionById,
  subscriptionByTenantId,
  tenantById,
  type TenantRow,
} from "./tenants.drizzle";

/**
 * Drizzle/SQL-first tenant lifecycle status path (platform P10-D).
 *
 * This is the PlatformTx form whose absence pinned the three
 * billing-job callers of TenantsService.updateStatus (grace
 * suspend, grace cancel, trial-plan suspend): 
 * `updateTenantStatusRow(tx, tenantId, params)` runs the WHOLE
 * status operation — tenant pre-read, tenant update, subscription
 * follow-transition — inside the CALLER's transaction, so a job
 * sweep (or any future caller) can compose it atomically instead
 * of splitting writes across Prisma and Drizzle. It opens no
 * pool, holds no flag logic, and never falls back to Prisma.
 * Parameterized pure SQL only ($1 placeholders).
 *
 * Parity contract with TenantsService.updateStatus (Prisma):
 * - Missing tenant -> NotFoundException('Tenant not found')
 *   before any write.
 * - Tenant: status always; SUSPENDED stamps suspendedAt=now;
 *   ACTIVE/TRIAL clear suspendedAt + graceEndsAt; DELETED stamps
 *   deletedAt=now. Other statuses touch status only.
 * - Subscription follow (only when a subscription exists):
 *   SUSPENDED -> SUSPENDED unless already CANCELLED;
 *   PAST_DUE only from ACTIVE; ACTIVE only from SUSPENDED;
 *   TRIAL only from SUSPENDED; CANCELLED always (cancelAtPeriodEnd
 *   false, canceledAt/endedAt=now). PAYMENT_PENDING /
 *   PENDING_VERIFICATION / PROVISIONING / DELETED move the
 *   tenant only, exactly as Prisma.
 * - Return is the exact Prisma tenant scalar shape
 *   (tenant.update, no include) plus the before-status / slug /
 *   ownerEmail / name the service needs for post-commit mail +
 *   refresh (external legs stay OUTSIDE the tx).
 * - updatedAt stamped (now() AT TIME ZONE 'UTC') on both rows
 *   (Prisma @updatedAt is client-side; tenants.writes convention).
 *
 * AUDIT (D1): the tenant.status.update row is the CALLER's facade
 * descriptor — pass `updateTenantStatusAuditDescriptor(result)`.
 * When the caller's closure already owns the descriptor, use
 * `insertUpdateTenantStatusAudit(tx, result, actorId)` as the
 * extra in-tx row instead (changePlanRow precedent). The Prisma
 * path keeps its post-commit audit.record() byte-identical; the
 * SQL path never calls it (no double audit). Audit content is
 * identical: before {status}, after {status, reason}.
 * Attribution divergence at flip: operator calls keep the
 * operator actor; job (SYSTEM) calls gain actorType SYSTEM
 * (Prisma: PLATFORM, actorId null).
 *
 * Registered at P10 integration: closure 'tenants.lifecycle' +
 * env pass-throughs OFF and purpose 'tenants.lifecycle.write'
 * (operator roles SUPERADMIN/BILLING/SUPPORT — the updateStatus
 * controller roles; SYSTEM job identity for the billing sweeps;
 * default operationClass 'write'; allowlist ['write']). A
 * dedicated purpose (not tenants.write, whose roles exclude
 * SUPPORT) keeps the media-retention write surface narrow.
 * Flag OFF = Prisma byte-identical.
 * DEC-27 staging shadow/soak before any flag ON.
 */

export const TENANTS_LIFECYCLE_CLOSURE = "tenants.lifecycle" as const;
export const TENANTS_LIFECYCLE_PURPOSE =
  "tenants.lifecycle.write" as const;

export interface TenantsLifecycleDeps {
  platformDb?: PlatformDatabaseService;
  closureFlags?: ClosureFlagsService;
}

/** Flag check, fail-to-Prisma (snapshot guard, P9 shape). */
export function tenantsLifecycleEnabled(
  deps: TenantsLifecycleDeps,
): boolean {
  if (!deps.platformDb || !deps.closureFlags) return false;
  const known = deps.closureFlags
    .snapshot()
    .some((state) => state.key === TENANTS_LIFECYCLE_CLOSURE);
  return known && deps.closureFlags.isEnabled(TENANTS_LIFECYCLE_CLOSURE);
}

export interface TenantStatusActor {
  id?: string | null;
  role?: string | null;
}

/**
 * Run one lifecycle status closure with its D1 audit descriptor.
 * Operator identity when an actor is present; SYSTEM identity
 * naming the job otherwise (billing sweeps have no operator —
 * never a fake operator, D2). Only call when
 * tenantsLifecycleEnabled(deps).
 */
export function runTenantsLifecycle<T>(
  deps: TenantsLifecycleDeps,
  identity: { actor?: TenantStatusActor; job?: string; tenantId: string },
  audit: PlatformAuditDescriptor | ((result: T) => PlatformAuditDescriptor),
  fn: (tx: PlatformTx) => Promise<T>,
): Promise<T> {
  const { actor, job, tenantId } = identity;
  const ctx =
    actor?.id && actor?.role
      ? mintOperatorContext({
          operatorId: actor.id,
          role: actor.role as PlatformRole,
          purpose: TENANTS_LIFECYCLE_PURPOSE,
          operationClass: "write",
          tenantIds: [tenantId],
        })
      : mintSystemContext({
          job: job?.trim() ? job : "tenant-status",
          purpose: TENANTS_LIFECYCLE_PURPOSE,
          operationClass: "write",
          tenantIds: [tenantId],
        });
  return deps.platformDb!.withPlatform(ctx, fn, { audit });
}

export interface UpdateTenantStatusParams {
  status: string;
  reason?: string;
  /** Operation instant; defaults to the tx clock read below. */
  now?: Date;
}

export interface UpdateTenantStatusResult {
  /** Exact Prisma tenant scalar shape (post-update). */
  tenant: TenantRow;
  tenantId: string;
  slug: string;
  name: string;
  ownerEmail: string;
  beforeStatus: string;
  status: string;
  reason?: string;
  /** Subscription status after the follow-transition (null = none). */
  subscriptionStatus: string | null;
}

/** Wall-time bind for timestamp(3) columns (UTC, Prisma reading). */
function wallTime(value: Date): string {
  return value.toISOString().replace("Z", "");
}

/**
 * Whole-op status transition on the caller's PlatformTx.
 * Tenant + subscription rows are locked FOR UPDATE first so a
 * concurrent status change serialises instead of interleaving
 * half-transitions (Prisma ran unlocked sequential updates;
 * stronger, same outcomes — divergence noted for flip).
 */
export async function updateTenantStatusRow(
  tx: PlatformTx,
  tenantId: string,
  params: UpdateTenantStatusParams,
): Promise<UpdateTenantStatusResult> {
  const now = params.now ?? new Date();
  const nowWall = wallTime(now);

  // Lock + pre-read in one statement shape per row. tenantById
  // cannot lock, so read the guard fields under FOR UPDATE, then
  // the full scalar row for mail/refresh fields.
  const locked = await tx.query(
    'SELECT id, status FROM "Tenant" WHERE id = $1 FOR UPDATE',
    [tenantId],
  );
  if (locked.length === 0) {
    throw new NotFoundException("Tenant not found");
  }
  const before = await tenantById(tx, tenantId);
  if (!before) throw new NotFoundException("Tenant not found");
  const beforeStatus = before.status as string;

  const sets: string[] = ['"status" = $2::"TenantStatus"'];
  const binds: unknown[] = [tenantId, params.status];
  const bind = (value: unknown): string => {
    binds.push(value);
    return `$${binds.length}`;
  };
  if (params.status === "SUSPENDED") {
    sets.push(`"suspendedAt" = ${bind(nowWall)}::timestamp`);
  }
  if (params.status === "ACTIVE" || params.status === "TRIAL") {
    sets.push('"suspendedAt" = NULL', '"graceEndsAt" = NULL');
  }
  if (params.status === "DELETED") {
    sets.push(`"deletedAt" = ${bind(nowWall)}::timestamp`);
  }
  sets.push(`"updatedAt" = (now() AT TIME ZONE 'UTC')`);
  const rows = await tx.query(
    `UPDATE "Tenant" AS t SET ${sets.join(", ")} ` +
      `WHERE t.id = $1 RETURNING ${TENANT_COLUMNS}`,
    binds,
  );
  if (rows.length === 0) {
    // Concurrent delete between lock and update cannot happen
    // under FOR UPDATE; keep the P2025 shape as a belt.
    const err = new Error(
      "An operation failed because it depends on one or more " +
        "records that were required but not found. (Tenant)",
    ) as Error & { code: string };
    err.code = "P2025";
    throw err;
  }
  const tenant = mapTenant(rows[0]);

  // Subscription follow-transition (Prisma branch table verbatim).
  let subscriptionStatus: string | null = null;
  const subLocked = await tx.query(
    'SELECT id, status FROM "Subscription" ' +
      'WHERE "tenantId" = $1 FOR UPDATE',
    [tenantId],
  );
  if (subLocked.length > 0) {
    const subscription = await subscriptionByTenantId(tx, tenantId);
    const subId = subLocked[0].id as string;
    const subStatus = (subscription?.status as string) ?? null;
    subscriptionStatus = subStatus;
    let next: string | null = null;
    if (params.status === "SUSPENDED" && subStatus !== "CANCELLED") {
      next = "SUSPENDED";
    } else if (params.status === "PAST_DUE" && subStatus === "ACTIVE") {
      next = "PAST_DUE";
    } else if (params.status === "ACTIVE" && subStatus === "SUSPENDED") {
      next = "ACTIVE";
    } else if (params.status === "TRIAL" && subStatus === "SUSPENDED") {
      next = "TRIAL";
    } else if (params.status === "CANCELLED") {
      next = "CANCELLED";
    }
    if (next) {
      if (next === "CANCELLED") {
        await tx.query(
          'UPDATE "Subscription" SET "status" = $2::"SubscriptionStatus", ' +
            '"cancelAtPeriodEnd" = false, "canceledAt" = $3::timestamp, ' +
            '"endedAt" = $3::timestamp, ' +
            `"updatedAt" = (now() AT TIME ZONE 'UTC') WHERE id = $1`,
          [subId, next, nowWall],
        );
      } else {
        await tx.query(
          'UPDATE "Subscription" SET "status" = $2::"SubscriptionStatus", ' +
            `"updatedAt" = (now() AT TIME ZONE 'UTC') WHERE id = $1`,
          [subId, next],
        );
      }
      subscriptionStatus = next;
    }
  }

  return {
    tenant,
    tenantId,
    slug: before.slug as string,
    name: before.name as string,
    ownerEmail: before.ownerEmail as string,
    beforeStatus,
    status: tenant.status as string,
    reason: params.reason,
    subscriptionStatus,
  };
}

/** D1 facade descriptor for the standalone closure. */
export function updateTenantStatusAuditDescriptor(
  result: UpdateTenantStatusResult,
): PlatformAuditDescriptor {
  return {
    action: "tenant.status.update",
    entity: "Tenant",
    entityId: result.tenantId,
    tenantId: result.tenantId,
    before: { status: result.beforeStatus },
    after: { status: result.status, reason: result.reason },
  };
}

/**
 * Extra in-tx audit row for callers whose closure already owns
 * the facade descriptor (composition form). Actor shape matches
 * Prisma AuditService.record (PLATFORM, actorId ?? null).
 */
export async function insertUpdateTenantStatusAudit(
  tx: PlatformTx,
  result: UpdateTenantStatusResult,
  actorId?: string | null,
): Promise<void> {
  const descriptor = updateTenantStatusAuditDescriptor(result);
  await tx.query(
    'INSERT INTO "AuditLog" (id, "actorType", "actorId", "tenantId", ' +
      'action, entity, "entityId", before, after, "createdAt") VALUES ' +
      "($1, 'PLATFORM'::\"AuditActorType\", $2, $3, $4, $5, $6, " +
      "$7::jsonb, $8::jsonb, (now() AT TIME ZONE 'UTC'))",
    [
      randomUUID(),
      actorId ?? null,
      result.tenantId,
      descriptor.action,
      descriptor.entity,
      descriptor.entityId ?? null,
      JSON.stringify(descriptor.before ?? null),
      JSON.stringify(descriptor.after ?? null),
    ],
  );
}

/** Guard for direct callers: status must be a known enum value. */
export function assertTenantStatus(status: string): void {
  const known = [
    "PENDING_VERIFICATION",
    "PROVISIONING",
    "TRIAL",
    "ACTIVE",
    "PAST_DUE",
    "PAYMENT_PENDING",
    "SUSPENDED",
    "CANCELLED",
    "DELETED",
  ];
  if (!known.includes(status)) {
    throw new BadRequestException(`Unknown tenant status: ${status}`);
  }
}

// ── Packet32-D: tenants create + purge deletes (pinned 5) ─────────
/**
 * TenantsService.create tenant/domain/subscription insert and
 * TenantLifecycleService.purgeTenant's three deletes, as
 * PlatformTx whole-ops under the EXISTING tenants.lifecycle
 * closure/purpose (operator roles SUPERADMIN/BILLING/SUPPORT =
 * create controller roles; purge operator SUPERADMIN).
 * Create: one tx (Prisma nested create was one tx), D1 audit
 * tenant.create in-tx via descriptor; free email/SMS grants +
 * provisioning stay post-commit external legs, exactly as today.
 * The synthetic VERIFIED signup insert carries passwordHash, so
 * it is NOT here: it converts under signup.secret
 * (insertSignupRow, job signup-create) as its own commit —
 * same atomicity as Prisma (tenant and signup were separate
 * commits). Secrets never selected: domain verificationToken
 * returns null (tenants.reads divergence, same shape).
 * Purge: export + tenant-backend purge fetch stay BEFORE/outside
 * (failed export aborts, unchanged); only the final platform
 * deletes move into one tx with the D1 tenant.purge audit.
 * Audit descriptor tenantId is null: today audit.record runs
 * before tenant.delete and AuditLog.tenantId is ON DELETE SET
 * NULL, so the surviving row already ends tenantId NULL;
 * entityId + after.slug carry identity. Sweep (no operator)
 * stays Prisma until coordinator registers system job
 * 'tenant-purge' for tenants.lifecycle.write (guard in service).
 */

export interface CreateTenantRowInput {
  /** Pre-generated so caller context/audit can name it. */
  id?: string;
  slug: string;
  name: string;
  ownerEmail: string;
  ownerPhone?: string | null;
  status: string;
  planVersionId?: string | null;
  trialEndsAt: Date;
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  /** Full host, e.g. slug.primaryDomain. */
  host: string;
  baseDomain: string;
  subscription?: {
    planVersionId: string;
    currentPeriodStart: Date;
    currentPeriodEnd: Date;
    trialEndsAt: Date;
    freePeriodsRemaining: number;
    entitlementsSnapshot: Record<string, unknown>;
  } | null;
  now?: Date;
}

function shapeUnique(err: unknown): unknown {
  if (!err || typeof err !== "object") return err;
  const code = (err as { code?: unknown }).code;
  if (code !== "23505" && code !== "23503") return err;
  const shaped = new Error(
    code === "23505"
      ? "Unique constraint failed"
      : "Foreign key constraint failed",
  ) as Error & { code: string; meta: { target?: string } };
  shaped.code = code === "23505" ? "P2002" : "P2003";
  const constraint = (err as { constraint?: unknown }).constraint;
  shaped.meta = typeof constraint === "string" ? { target: constraint } : {};
  return shaped;
}

export async function createTenantRow(
  tx: PlatformTx,
  input: CreateTenantRowInput,
): Promise<Record<string, unknown>> {
  const now = input.now ?? new Date();
  const nowWall = wallTime(now);
  try {
    const tenantId = input.id ?? randomUUID();
    const tenantRows = await tx.query(
      'INSERT INTO "Tenant" AS t (id, slug, name, status, "isSystem", ' +
        '"ownerEmail", "ownerPhone", "mediaRetentionDays", ' +
        '"planVersionId", "trialEndsAt", "currentPeriodStart", ' +
        '"currentPeriodEnd", "graceEndsAt", "suspendedAt", "deletedAt", ' +
        '"createdAt", "updatedAt") VALUES ($1,$2,$3,$4::"TenantStatus",' +
        'false,$5,$6,NULL,$7,$8::timestamp,$9::timestamp,$10::timestamp,' +
        `NULL,NULL,NULL,$11::timestamp,$11::timestamp) RETURNING ${TENANT_COLUMNS}`,
      [
        tenantId,
        input.slug,
        input.name,
        input.status,
        input.ownerEmail,
        input.ownerPhone ?? null,
        input.planVersionId ?? null,
        wallTime(input.trialEndsAt),
        input.currentPeriodStart ? wallTime(input.currentPeriodStart) : null,
        input.currentPeriodEnd ? wallTime(input.currentPeriodEnd) : null,
        nowWall,
      ],
    );
    const tenant = mapTenant(tenantRows[0]);
    const domainRows = await tx.query(
      'INSERT INTO "TenantDomain" AS d (id, "tenantId", host, type, ' +
        '"baseDomain", "isPrimary", role, "isApex", "makePrimaryOnVerify", ' +
        '"verificationToken", status, "tlsStatus", "verifiedAt", ' +
        '"lastCheckedAt", "createdAt", "updatedAt") VALUES ' +
        '($1,$2,$3,$4::"TenantDomainType",$5,true,' +
        '$6::"TenantDomainRole",false,false,NULL,' +
        `$7::"TenantDomainStatus",NULL,NULL,NULL,$8::timestamp,` +
        `$8::timestamp) RETURNING ${DOMAIN_COLUMNS}`,
      [
        randomUUID(),
        tenantId,
        input.host,
        "SUBDOMAIN",
        input.baseDomain,
        "STANDARD",
        "PENDING",
        nowWall,
      ],
    );
    let subscription: Record<string, unknown> | null = null;
    if (input.subscription) {
      const sub = input.subscription;
      const subRows = await tx.query(
        'INSERT INTO "Subscription" AS s (id, "tenantId", ' +
          '"planVersionId", status, "startedAt", "currentPeriodStart", ' +
          '"currentPeriodEnd", "trialEndsAt", "cancelAtPeriodEnd", ' +
          '"canceledAt", "endedAt", "pendingPlanVersionId", ' +
          '"pendingPlanEffectiveAt", "entitlementsSnapshot", ' +
          '"freePeriodsRemaining", "createdAt", "updatedAt") VALUES ' +
          '($1,$2,$3,$4::"SubscriptionStatus",$5::timestamp,' +
          '$6::timestamp,$7::timestamp,$8::timestamp,false,NULL,NULL,' +
          `NULL,NULL,$9::jsonb,$10,$5::timestamp,$5::timestamp) ` +
          `RETURNING ${SUBSCRIPTION_COLUMNS}`,
        [
          randomUUID(),
          tenantId,
          sub.planVersionId,
          "TRIAL",
          nowWall,
          wallTime(sub.currentPeriodStart),
          wallTime(sub.currentPeriodEnd),
          wallTime(sub.trialEndsAt),
          JSON.stringify(sub.entitlementsSnapshot),
          sub.freePeriodsRemaining,
        ],
      );
      subscription = mapSubscription(subRows[0]);
    }
    const planVersion = input.planVersionId
      ? await planVersionById(tx, input.planVersionId)
      : null;
    return {
      ...tenant,
      domains: [mapDomain(domainRows[0])],
      planVersion,
      subscription,
    };
  } catch (err) {
    throw shapeUnique(err);
  }
}

export function createTenantAuditDescriptor(
  tenant: Record<string, unknown>,
): PlatformAuditDescriptor {
  return {
    action: "tenant.create",
    entity: "Tenant",
    entityId: tenant.id as string,
    tenantId: tenant.id as string,
    after: {
      slug: tenant.slug as string,
      name: tenant.name as string,
      status: tenant.status as string,
    },
  };
}

export interface PurgeTenantRowsResult {
  tenantId: string;
  slug: string;
  signupRequestsDeleted: number;
  externalStoreBindingsDeleted: number;
}

/**
 * Final platform deletes of a purge, one tx. Re-guards under
 * FOR UPDATE: tenant must still exist, be DELETED, and be past
 * the retention cutoff the caller computed; otherwise throws
 * BadRequest (concurrent purge winner already removed it ->
 * NotFound). Signup rows delete by slug (orphan, credential
 * material must not outlive the tenant; never selected),
 * bindings by tenantId (count for audit), then the tenant row
 * (cascades domains/subscription/jobs as Prisma delete did).
 */
export async function purgeTenantRows(
  tx: PlatformTx,
  input: { tenantId: string; slug: string; cutoff: Date },
): Promise<PurgeTenantRowsResult> {
  const locked = await tx.query<{ slug: string; status: string; deletedAt: unknown }>(
    'SELECT slug, status::text AS status, ' +
      '("deletedAt" AT TIME ZONE \'UTC\') AS "deletedAt" ' +
      'FROM "Tenant" WHERE id = $1 FOR UPDATE',
    [input.tenantId],
  );
  if (locked.length === 0) throw new NotFoundException("Tenant not found");
  const row = locked[0];
  const deletedAt =
    row.deletedAt instanceof Date
      ? row.deletedAt
      : row.deletedAt
        ? new Date(String(row.deletedAt))
        : null;
  if (row.status !== "DELETED" || !deletedAt || deletedAt > input.cutoff) {
    throw new BadRequestException("Retention window is still open");
  }
  const signups = await tx.query(
    'DELETE FROM "SignupRequest" WHERE slug = $1 RETURNING id',
    [row.slug],
  );
  const bindings = await tx.query(
    'DELETE FROM "TenantExternalStoreBinding" WHERE "tenantId" = $1 ' +
      "RETURNING \"storeId\"",
    [input.tenantId],
  );
  await tx.query('DELETE FROM "Tenant" WHERE id = $1 RETURNING id', [
    input.tenantId,
  ]);
  return {
    tenantId: input.tenantId,
    slug: row.slug,
    signupRequestsDeleted: signups.length,
    externalStoreBindingsDeleted: bindings.length,
  };
}

// ── Packet33-C: extendTrial + cancel (tenants remainder) ──────
/**
 * TenantsService.extendTrial / cancel as whole-ops under the
 * EXISTING tenants.lifecycle closure/purpose (operator roles
 * SUPERADMIN/BILLING/SUPPORT cover extend-trial's controller
 * roles; cancel is SUPERADMIN/BILLING). No external call, no
 * secret; D1 audit descriptor in-tx fail-closed, Prisma path
 * keeps post-commit audit.record byte-identical. Actorless
 * callers stay Prisma (service guard) — no SYSTEM mint for an
 * operator surface. Rows locked FOR UPDATE (Prisma ran
 * unlocked sequential updates / array tx; stronger, same
 * outcomes — concurrent extend/cancel serialise instead of
 * interleaving, divergence noted for flip).
 */

export interface ExtendTrialResult {
  tenant: TenantRow;
  tenantId: string;
  beforeTrialEndsAt: Date | null;
  trialEndsAt: Date;
  days: number;
}

/**
 * Parity: missing tenant 404 first; base = max(trialEndsAt,
 * now); tenant.trialEndsAt and every subscription row's
 * trialEndsAt + currentPeriodEnd move together in one tx
 * (Prisma ran tenant update, re-read, then updateMany —
 * atomicity gain). Return is the Prisma tenant scalar shape.
 * `days` is DTO-validated at the controller, as on Prisma.
 */
export async function extendTenantTrialRow(
  tx: PlatformTx,
  tenantId: string,
  days: number,
  now: Date = new Date(),
): Promise<ExtendTrialResult> {
  const locked = await tx.query(
    'SELECT id, ("trialEndsAt" AT TIME ZONE \'UTC\') AS "trialEndsAt" ' +
      'FROM "Tenant" WHERE id = $1 FOR UPDATE',
    [tenantId],
  );
  if (locked.length === 0) throw new NotFoundException("Tenant not found");
  const rawBefore = locked[0].trialEndsAt;
  const beforeTrialEndsAt =
    rawBefore === null || rawBefore === undefined
      ? null
      : rawBefore instanceof Date
        ? rawBefore
        : new Date(`${String(rawBefore).replace(" ", "T")}Z`);
  const base =
    beforeTrialEndsAt && beforeTrialEndsAt > now ? beforeTrialEndsAt : now;
  const trialEndsAt = new Date(base.getTime() + days * 86_400_000);
  const rows = await tx.query(
    `UPDATE "Tenant" AS t SET "trialEndsAt" = $2::timestamp, ` +
      `"updatedAt" = (now() AT TIME ZONE 'UTC') ` +
      `WHERE t.id = $1 RETURNING ${TENANT_COLUMNS}`,
    [tenantId, wallTime(trialEndsAt)],
  );
  if (rows.length === 0) throw new NotFoundException("Tenant not found");
  await tx.query(
    'UPDATE "Subscription" SET "trialEndsAt" = $2::timestamp, ' +
      '"currentPeriodEnd" = $2::timestamp, ' +
      '"updatedAt" = (now() AT TIME ZONE \'UTC\') WHERE "tenantId" = $1',
    [tenantId, wallTime(trialEndsAt)],
  );
  return {
    tenant: mapTenant(rows[0]),
    tenantId,
    beforeTrialEndsAt,
    trialEndsAt,
    days,
  };
}

export function extendTrialAuditDescriptor(
  result: ExtendTrialResult,
): PlatformAuditDescriptor {
  return {
    action: "tenant.trial.extend",
    entity: "Tenant",
    entityId: result.tenantId,
    tenantId: result.tenantId,
    before: { trialEndsAt: result.beforeTrialEndsAt },
    after: { trialEndsAt: result.trialEndsAt, days: result.days },
  };
}

export interface CancelTenantResult {
  tenantId: string;
  atPeriodEnd: boolean;
}

/**
 * Parity: tenant 404, no subscription 400, already CANCELLED
 * 409 — rechecked under FOR UPDATE on both rows.
 * atPeriodEnd: subscription flag only. Immediate: subscription
 * CANCELLED (cancelAtPeriodEnd false, canceledAt/endedAt=now)
 * + tenant CANCELLED, one tx (Prisma array tx parity).
 */
export async function cancelTenantRow(
  tx: PlatformTx,
  tenantId: string,
  atPeriodEnd: boolean,
  now: Date = new Date(),
): Promise<CancelTenantResult> {
  const locked = await tx.query(
    'SELECT id FROM "Tenant" WHERE id = $1 FOR UPDATE',
    [tenantId],
  );
  if (locked.length === 0) throw new NotFoundException("Tenant not found");
  const subs = await tx.query<{ id: string; status: string }>(
    'SELECT id, status::text AS status FROM "Subscription" ' +
      'WHERE "tenantId" = $1 FOR UPDATE',
    [tenantId],
  );
  if (subs.length === 0) {
    throw new BadRequestException("This tenant has no subscription to cancel");
  }
  if (subs[0].status === "CANCELLED") {
    throw new ConflictException("This subscription is already cancelled");
  }
  if (atPeriodEnd) {
    await tx.query(
      'UPDATE "Subscription" SET "cancelAtPeriodEnd" = true, ' +
        '"updatedAt" = (now() AT TIME ZONE \'UTC\') WHERE id = $1',
      [subs[0].id],
    );
  } else {
    await tx.query(
      'UPDATE "Subscription" SET status = $2::"SubscriptionStatus", ' +
        '"cancelAtPeriodEnd" = false, "canceledAt" = $3::timestamp, ' +
        '"endedAt" = $3::timestamp, ' +
        '"updatedAt" = (now() AT TIME ZONE \'UTC\') WHERE id = $1',
      [subs[0].id, "CANCELLED", wallTime(now)],
    );
    await tx.query(
      'UPDATE "Tenant" SET status = $2::"TenantStatus", ' +
        '"updatedAt" = (now() AT TIME ZONE \'UTC\') WHERE id = $1',
      [tenantId, "CANCELLED"],
    );
  }
  return { tenantId, atPeriodEnd };
}

export function cancelTenantAuditDescriptor(
  result: CancelTenantResult,
): PlatformAuditDescriptor {
  return {
    action: "tenant.cancel",
    entity: "Tenant",
    entityId: result.tenantId,
    tenantId: result.tenantId,
    after: { atPeriodEnd: result.atPeriodEnd },
  };
}
