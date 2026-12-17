import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import type {
  PlatformAuditDescriptor,
  PlatformTx,
} from '../database';
import { detailLead, type LeadDetailRow } from './leads.drizzle';

/**
 * Drizzle/SQL-first write path for platform leads (P5-E). Pure
 * function on a PlatformTx the caller minted via withPlatform under
 * the pre-registered 'leads.public-capture' purpose (public-capture
 * identity, operationClass 'write') — no pool, no flag logic, no
 * Prisma fallback (flag-off is the rollback; LeadsService wires the
 * dual-path selection). Parameterized pure SQL only.
 *
 * Converted: ONLY the public lead capture insert. It is provably
 * non-claim: a brand-new row (no claim columns touched beyond their
 * NULL defaults), rate-limit + Turnstile stay outside the tx before
 * it, and the ad-dispatch enqueue + sales mail stay after commit,
 * exactly as on the Prisma path. The AuditLog row is NOT written
 * here: the service passes the descriptor to withPlatform and the
 * facade inserts it in the same tx (D1 fail-closed, SYSTEM actor).
 * NOTE audit-count gain at flip: the Prisma path writes no audit
 * row for a public capture; the facade requires one for every
 * write closure, so the SQL path adds one 'lead.created' SYSTEM
 * row (no name/contact PII in it) — Boss/coordinator call at flip.
 *
 * Packet40-E: claim surface + guarded mutations + convert leaves
 * appended below under 'leads.write'; closure 'leads.writes'
 * registered flag OFF (claim-soak gate: no flip before soak/D6).
 * Audited legs dual-path in LeadsService; audit-null claim legs
 * (re-claim/heartbeat/release/request) stay Prisma until the
 * facade audit-null decision — see leaves header.
 *
 * Insert shape (design §3): client-generated id and NO RETURNING —
 * the end-state platform_public role has INSERT on Lead/AuditLog
 * and SELECT on nothing, so RETURNING would fail there. The
 * returned row is constructed from the bound inputs + schema
 * defaults (source/status/claim/assignment nulls), which is the
 * exact Prisma create shape; createdAt === updatedAt (one JS now,
 * wall-time text bind, blog.writes convention).
 */

export interface PublicLeadInsertInput {
  name: string;
  contact: string;
  contactType: 'email' | 'phone';
  message: string | null;
  monthlyOrders: string | null;
  consentGiven: boolean;
  consentText: string | null;
  utmSource: string | null;
  utmCampaign: string | null;
  fbp: string | null;
  fbc: string | null;
  eventId: string | null;
  ttclid: string | null;
  tiktokEventId: string | null;
  ip: string | null;
  userAgent: string | null;
}

/** Full Lead scalar shape of a fresh capture (Prisma create shape). */
export interface PublicLeadRow extends PublicLeadInsertInput {
  id: string;
  source: string;
  status: string;
  assignedToId: null;
  claimedById: null;
  claimedAt: null;
  claimExpiresAt: null;
  followUpAt: null;
  internalNotes: null;
  convertedTenantId: null;
  createdAt: Date;
  updatedAt: Date;
}

export async function insertPublicLead(
  tx: PlatformTx,
  input: PublicLeadInsertInput,
): Promise<PublicLeadRow> {
  // Generated INSIDE the closure: a whole-tx retry must not reuse
  // an id from the rolled-back attempt (blog.writes convention).
  const id = randomUUID();
  const now = new Date();
  const wall = now.toISOString().replace('Z', '');
  await tx.query(
    `INSERT INTO "Lead" (id, name, contact, "contactType", message, ` +
      `"monthlyOrders", source, status, "consentGiven", "consentText", ` +
      `"utmSource", "utmCampaign", ip, "userAgent", fbp, fbc, ` +
      `"eventId", ttclid, "tiktokEventId", "createdAt", "updatedAt") ` +
      `VALUES ($1, $2, $3, $4::"LeadContactType", $5, $6, ` +
      `'landing_page_lead_form', 'NEW'::"LeadStatus", $7, $8, $9, $10, ` +
      `$11, $12, $13, $14, $15, $16, $17, $18::timestamp, $18::timestamp)`,
    [
      id,
      input.name,
      input.contact,
      input.contactType,
      input.message,
      input.monthlyOrders,
      input.consentGiven,
      input.consentText,
      input.utmSource,
      input.utmCampaign,
      input.ip,
      input.userAgent,
      input.fbp,
      input.fbc,
      input.eventId,
      input.ttclid,
      input.tiktokEventId,
      wall,
    ],
  );
  return {
    ...input,
    id,
    source: 'landing_page_lead_form',
    status: 'NEW',
    assignedToId: null,
    claimedById: null,
    claimedAt: null,
    claimExpiresAt: null,
    followUpAt: null,
    internalNotes: null,
    convertedTenantId: null,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * ── Packet40-E: leads.writes dual-path leaves (flag OFF) ──────────
 *
 * Whole claim surface + claim-guarded mutations + convert as pure
 * PlatformTx functions under the pre-registered 'leads.write'
 * purpose (SUPERADMIN/BILLING/SUPPORT, operationClass 'write').
 * Each leaf replicates the Prisma LeadsService leg exactly: same
 * conditional UPDATE guards (never read-then-unconditional-write),
 * same exceptions/messages/codes, same audit action/before/after.
 * The audit row itself is NOT inserted here: the leaf returns the
 * descriptor and the facade inserts it in the same tx fail-closed
 * (D1) — for force-open/convert that matches Prisma's in-tx audit;
 * for status/assign/follow-up/notes it strengthens Prisma's
 * post-commit AuditService.record() to in-tx (audit-count parity,
 * atomicity gain, stated at flip).
 *
 * AUDIT-NULL LEGS (claim re-claim, heartbeat, release, claim
 * request): Prisma writes NO audit row for these (heartbeat every
 * ~30s must never spam AuditLog). Packet41-E: these leaves return
 * `audit: null` and LeadsService dual-paths them through the
 * narrow PLATFORM_AUDIT_NULL_PURPOSES facade form (explicit null,
 * operator identity + operationClass 'write' + enumerated purpose
 * only; money/system/public-capture can never be audit-null, and
 * a resolver-null outside the allowlist rolls back). An actual
 * holder change still returns a real descriptor, audited in-tx.
 * Claim-soak gate (D5/D6) respected: flag OFF everywhere, flip is
 * Boss/coordinator-gated, no live behaviour change.
 *
 * Dates: claim timestamps RETURNING via AT TIME ZONE 'UTC' so the
 * instant is correct on any session TZ (leads.drizzle convention);
 * guard cutoffs bind wall-time text (Z stripped) against the
 * timestamp(3) columns, exactly the Prisma JS-Date comparison.
 * `updatedAt = now()` mirrors Prisma @updatedAt on update/
 * updateMany and the raw-SQL legs' explicit now().
 */

export const LEADS_WRITES_CLOSURE = 'leads.writes' as const;
export const LEADS_WRITE_PURPOSE = 'leads.write' as const;

/** Claim window seconds (LeadsService.LEAD_CLAIM_TTL_SECONDS, D5). */
export const LEAD_CLAIM_TTL_SECONDS_SQL = 90;

const LEAD_TERMINAL = ['WON', 'CLOSED', 'LOST'] as const;
const LEAD_ASSIGNABLE = ['SUPERADMIN', 'BILLING', 'SUPPORT'] as const;

export interface LeadWriteOutcome<T> {
  result: T;
  /** Null only for the Prisma-unaudited claim legs (see header). */
  audit: PlatformAuditDescriptor | null;
}

export interface LeadClaimView {
  claimedById: string;
  holderName: string | null;
  claimedAt: Date;
  claimExpiresAt: Date;
  isHolder: true;
  pendingRequests: LeadClaimRequestRow[];
}

export interface LeadClaimRequestRow {
  id: string;
  requestedById: string;
  requestedByName: string;
  createdAt: Date;
}

function wall(date: Date): string {
  return date.toISOString().replace('Z', '');
}

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value));
}

interface LiveClaim {
  claimedById: string;
  holderName: string | null;
  claimedAt: Date | null;
  claimExpiresAt: Date | null;
}

/** liveClaim parity: exists + live (unexpired) holder or null. */
async function liveClaimRow(
  tx: PlatformTx,
  id: string,
): Promise<{ exists: boolean; claim: LiveClaim | null }> {
  const rows = await tx.query(
    `SELECT l."claimedById", (l."claimedAt" AT TIME ZONE 'UTC') AS "claimedAt", ` +
      `(l."claimExpiresAt" AT TIME ZONE 'UTC') AS "claimExpiresAt", ` +
      `cb.name AS "holderName" FROM "Lead" l ` +
      `LEFT JOIN "PlatformUser" cb ON cb.id = l."claimedById" ` +
      `WHERE l.id = $1 LIMIT 1`,
    [id],
  );
  if (rows.length === 0) return { exists: false, claim: null };
  const row = rows[0] as Record<string, unknown>;
  const claimedById = row.claimedById as string | null;
  const claimExpiresAt =
    row.claimExpiresAt === null ? null : toDate(row.claimExpiresAt);
  if (
    !claimedById ||
    !claimExpiresAt ||
    claimExpiresAt.getTime() <= Date.now()
  ) {
    return { exists: true, claim: null };
  }
  return {
    exists: true,
    claim: {
      claimedById,
      holderName: (row.holderName as string | null) ?? null,
      claimedAt: row.claimedAt === null ? null : toDate(row.claimedAt),
      claimExpiresAt,
    },
  };
}

/** throwClaimConflict parity: 404 missing, else 409 naming holder. */
async function throwClaimConflictRow(
  tx: PlatformTx,
  id: string,
): Promise<never> {
  const { exists, claim } = await liveClaimRow(tx, id);
  if (!exists) throw new NotFoundException('Lead not found');
  const holderName = claim?.holderName ?? 'Another operator';
  throw new ConflictException({
    message: `${holderName} is working on this lead.`,
    code: 'LEAD_CLAIMED',
    claim,
  });
}

async function pendingClaimRequestsRow(
  tx: PlatformTx,
  leadId: string,
  holderId: string,
): Promise<LeadClaimRequestRow[]> {
  const rows = await tx.query(
    `SELECT r.id, r."requestedById", u.name AS "requestedByName", ` +
      `(r."createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
      `FROM "LeadClaimRequest" r ` +
      `LEFT JOIN "PlatformUser" u ON u.id = r."requestedById" ` +
      `WHERE r."leadId" = $1 AND r."holderId" = $2 ` +
      `AND r."acknowledgedAt" IS NULL ` +
      `ORDER BY r."createdAt" ASC, r.id ASC`,
    [leadId, holderId],
  );
  return rows.map((row) => {
    const r = row as Record<string, unknown>;
    return {
      id: r.id as string,
      requestedById: r.requestedById as string,
      requestedByName:
        (r.requestedByName as string | null) ?? 'Another operator',
      createdAt: toDate(r.createdAt),
    };
  });
}

/** Claim ended: acknowledge every pending Notify for the lead. */
export async function acknowledgeClaimRequestsRow(
  tx: PlatformTx,
  leadId: string,
): Promise<void> {
  await tx.query(
    `UPDATE "LeadClaimRequest" SET "acknowledgedAt" = now() ` +
      `WHERE "leadId" = $1 AND "acknowledgedAt" IS NULL`,
    [leadId],
  );
}

async function holderNameRow(
  tx: PlatformTx,
  operatorId: string,
): Promise<string | null> {
  const rows = await tx.query(
    `SELECT name FROM "PlatformUser" WHERE id = $1 LIMIT 1`,
    [operatorId],
  );
  return rows.length === 0
    ? null
    : ((rows[0] as Record<string, unknown>).name as string);
}

/** claim parity: one atomic conditional UPDATE, prev-holder CTE. */
export async function claimLeadRow(
  tx: PlatformTx,
  id: string,
  me: string,
): Promise<LeadWriteOutcome<LeadClaimView>> {
  const rows = await tx.query(
    `WITH prev AS (
       SELECT "claimedById" AS "prevClaimedById" FROM "Lead" WHERE "id" = $1
     )
     UPDATE "Lead" SET
       "claimedById" = $2,
       "claimedAt" = CASE
         WHEN "Lead"."claimedById" = $2
           AND "Lead"."claimExpiresAt" > now()
         THEN "Lead"."claimedAt" ELSE now() END,
       "claimExpiresAt" = now() + ($3 * interval '1 second'),
       "updatedAt" = now()
     FROM prev
     WHERE "Lead"."id" = $1
       AND ("Lead"."claimedById" IS NULL
         OR "Lead"."claimExpiresAt" IS NULL
         OR "Lead"."claimExpiresAt" < now()
         OR "Lead"."claimedById" = $2)
     RETURNING ("Lead"."claimedAt" AT TIME ZONE 'UTC') AS "claimedAt",
       ("Lead"."claimExpiresAt" AT TIME ZONE 'UTC') AS "claimExpiresAt",
       prev."prevClaimedById"`,
    [id, me, LEAD_CLAIM_TTL_SECONDS_SQL],
  );
  if (rows.length === 0) await throwClaimConflictRow(tx, id);
  const row = rows[0] as Record<string, unknown>;
  const prevClaimedById = row.prevClaimedById as string | null;
  return {
    result: {
      claimedById: me,
      holderName: await holderNameRow(tx, me),
      claimedAt: toDate(row.claimedAt),
      claimExpiresAt: toDate(row.claimExpiresAt),
      isHolder: true,
      pendingRequests: await pendingClaimRequestsRow(tx, id, me),
    },
    // Prisma audits only an actual holder change; re-claim = null.
    audit:
      prevClaimedById !== me
        ? {
            action: 'lead.claimed',
            entity: 'Lead',
            entityId: id,
            before: { claimedById: prevClaimedById ?? null },
            after: { claimedById: me },
          }
        : null,
  };
}

/** claimHeartbeat parity: holder-only conditional UPDATE, no audit. */
export async function heartbeatLeadRow(
  tx: PlatformTx,
  id: string,
  me: string,
): Promise<LeadWriteOutcome<LeadClaimView>> {
  const rows = await tx.query(
    `UPDATE "Lead" SET
       "claimExpiresAt" = now() + ($3 * interval '1 second'),
       "updatedAt" = now()
     WHERE "id" = $1 AND "claimedById" = $2
       AND "claimExpiresAt" > now()
     RETURNING ("claimedAt" AT TIME ZONE 'UTC') AS "claimedAt",
       ("claimExpiresAt" AT TIME ZONE 'UTC') AS "claimExpiresAt"`,
    [id, me, LEAD_CLAIM_TTL_SECONDS_SQL],
  );
  if (rows.length === 0) await throwClaimConflictRow(tx, id);
  const row = rows[0] as Record<string, unknown>;
  return {
    result: {
      claimedById: me,
      holderName: await holderNameRow(tx, me),
      claimedAt: toDate(row.claimedAt),
      claimExpiresAt: toDate(row.claimExpiresAt),
      isHolder: true,
      pendingRequests: await pendingClaimRequestsRow(tx, id, me),
    },
    audit: null,
  };
}

/** releaseClaim parity: idempotent, ack pending only on real release. */
export async function releaseLeadRow(
  tx: PlatformTx,
  id: string,
  me: string,
): Promise<LeadWriteOutcome<{ released: boolean }>> {
  const rows = await tx.query(
    `UPDATE "Lead" SET "claimedById" = NULL, "claimedAt" = NULL, ` +
      `"claimExpiresAt" = NULL, "updatedAt" = now() ` +
      `WHERE "id" = $1 AND "claimedById" = $2 RETURNING "id"`,
    [id, me],
  );
  if (rows.length > 0) await acknowledgeClaimRequestsRow(tx, id);
  return { result: { released: rows.length > 0 }, audit: null };
}

/** forceOpenClaim parity: row lock, take claim, ack, in-tx audit. */
export async function forceOpenLeadRow(
  tx: PlatformTx,
  id: string,
  me: string,
  actorRole: string | undefined,
): Promise<LeadWriteOutcome<LeadClaimView>> {
  if (actorRole !== 'SUPERADMIN') {
    throw new ForbiddenException(
      'Only a superadmin can force-open a claimed lead',
    );
  }
  const locked = await tx.query(
    `SELECT "claimedById" FROM "Lead" WHERE "id" = $1 FOR UPDATE`,
    [id],
  );
  if (locked.length === 0) throw new NotFoundException('Lead not found');
  const prevClaimedById =
    (locked[0] as Record<string, unknown>).claimedById as string | null;
  const rows = await tx.query(
    `UPDATE "Lead" SET "claimedById" = $2, "claimedAt" = now(), ` +
      `"claimExpiresAt" = now() + ($3 * interval '1 second'), ` +
      `"updatedAt" = now() WHERE "id" = $1 ` +
      `RETURNING ("claimedAt" AT TIME ZONE 'UTC') AS "claimedAt", ` +
      `("claimExpiresAt" AT TIME ZONE 'UTC') AS "claimExpiresAt"`,
    [id, me, LEAD_CLAIM_TTL_SECONDS_SQL],
  );
  await acknowledgeClaimRequestsRow(tx, id);
  const row = rows[0] as Record<string, unknown>;
  return {
    result: {
      claimedById: me,
      holderName: await holderNameRow(tx, me),
      claimedAt: toDate(row.claimedAt),
      claimExpiresAt: toDate(row.claimExpiresAt),
      isHolder: true,
      pendingRequests: [],
    },
    audit: {
      action: 'lead.claim.force_open',
      entity: 'Lead',
      entityId: id,
      before: { claimedById: prevClaimedById ?? null },
      after: { claimedById: me },
    },
  };
}

/** requestClaim (Notify) parity: deduped pending request, no audit. */
export async function requestClaimRow(
  tx: PlatformTx,
  id: string,
  me: string,
): Promise<
  LeadWriteOutcome<{
    requested: true;
    requestId: string;
    holderName: string | null;
    claimExpiresAt: Date | null;
  }>
> {
  const { exists, claim } = await liveClaimRow(tx, id);
  if (!exists) throw new NotFoundException('Lead not found');
  if (!claim) {
    throw new ConflictException({
      message: 'This lead is not claimed — you can claim it directly.',
      code: 'LEAD_NOT_CLAIMED',
      claim: null,
    });
  }
  if (claim.claimedById === me) {
    throw new BadRequestException('You already hold this lead');
  }
  const existing = await tx.query(
    `SELECT id FROM "LeadClaimRequest" WHERE "leadId" = $1 ` +
      `AND "requestedById" = $2 AND "holderId" = $3 ` +
      `AND "acknowledgedAt" IS NULL ORDER BY "createdAt" ASC, id ASC LIMIT 1`,
    [id, me, claim.claimedById],
  );
  let requestId: string;
  if (existing.length > 0) {
    requestId = (existing[0] as Record<string, unknown>).id as string;
  } else {
    requestId = randomUUID();
    await tx.query(
      `INSERT INTO "LeadClaimRequest" (id, "leadId", "requestedById", "holderId") ` +
        `VALUES ($1, $2, $3, $4)`,
      [requestId, id, me, claim.claimedById],
    );
  }
  return {
    result: {
      requested: true,
      requestId,
      holderName: claim.holderName,
      claimExpiresAt: claim.claimExpiresAt,
    },
    audit: null,
  };
}

/**
 * Claim-guard fragment (claimGuardWhere parity): unclaimed, no
 * expiry, expired, or caller is holder. $n binds: cutoff wall text,
 * then actorId when present.
 */
function claimGuardSql(params: unknown[], actorId?: string): string {
  params.push(wall(new Date()));
  const cutoff = `$${params.length}`;
  let sql =
    `("claimedById" IS NULL OR "claimExpiresAt" IS NULL ` +
    `OR "claimExpiresAt" < ${cutoff}::timestamp`;
  if (actorId) {
    params.push(actorId);
    sql += ` OR "claimedById" = $${params.length}`;
  }
  return `${sql})`;
}

async function leadPreRead(
  tx: PlatformTx,
  id: string,
): Promise<Record<string, unknown>> {
  const rows = await tx.query(
    `SELECT status, "assignedToId", ` +
      `("followUpAt" AT TIME ZONE 'UTC') AS "followUpAt", "internalNotes" ` +
      `FROM "Lead" WHERE id = $1 LIMIT 1`,
    [id],
  );
  if (rows.length === 0) throw new NotFoundException('Lead not found');
  return rows[0] as Record<string, unknown>;
}

/** guardedLeadUpdate parity: conditional UPDATE, 0 rows = 404/409. */
async function guardedUpdate(
  tx: PlatformTx,
  id: string,
  actorId: string | undefined,
  setSql: string,
  setParams: unknown[],
): Promise<LeadDetailRow> {
  const params: unknown[] = [id, ...setParams];
  const guard = claimGuardSql(params, actorId);
  const rows = await tx.query(
    `UPDATE "Lead" SET ${setSql}, "updatedAt" = now() ` +
      `WHERE id = $1 AND ${guard} RETURNING id`,
    params,
  );
  if (rows.length === 0) await throwClaimConflictRow(tx, id);
  const detail = await detailLead(tx, id);
  // Row was just updated on this tx; detail cannot be null.
  return detail as LeadDetailRow;
}

/** updateStatus parity: terminal status releases claim + acks. */
export async function updateLeadStatusRow(
  tx: PlatformTx,
  id: string,
  status: string,
  actorId?: string,
): Promise<LeadWriteOutcome<LeadDetailRow>> {
  const lead = await leadPreRead(tx, id);
  const terminal = (LEAD_TERMINAL as readonly string[]).includes(status);
  const detail = await guardedUpdate(
    tx,
    id,
    actorId,
    terminal
      ? `status = $2::"LeadStatus", "claimedById" = NULL, ` +
          `"claimedAt" = NULL, "claimExpiresAt" = NULL`
      : `status = $2::"LeadStatus"`,
    [status],
  );
  if (terminal) await acknowledgeClaimRequestsRow(tx, id);
  return {
    result: detail,
    audit: {
      action: 'lead.status.update',
      entity: 'Lead',
      entityId: id,
      before: { status: lead.status },
      after: { status: detail.status },
    },
  };
}

/** assign parity: assignee must be ACTIVE triage-role operator. */
export async function assignLeadRow(
  tx: PlatformTx,
  id: string,
  assignedToId: string | null,
  actorId?: string,
): Promise<LeadWriteOutcome<LeadDetailRow>> {
  const lead = await leadPreRead(tx, id);
  if (assignedToId) {
    const rows = await tx.query(
      `SELECT id, role, status FROM "PlatformUser" WHERE id = $1 LIMIT 1`,
      [assignedToId],
    );
    if (rows.length === 0) throw new NotFoundException('Operator not found');
    const operator = rows[0] as Record<string, unknown>;
    if (
      operator.status !== 'ACTIVE' ||
      !(LEAD_ASSIGNABLE as readonly string[]).includes(
        operator.role as string,
      )
    ) {
      throw new BadRequestException(
        'Only an active operator can be assigned a lead',
      );
    }
  }
  const detail = await guardedUpdate(tx, id, actorId, `"assignedToId" = $2`, [
    assignedToId,
  ]);
  return {
    result: detail,
    audit: {
      action: 'lead.assigned',
      entity: 'Lead',
      entityId: id,
      before: { assignedToId: lead.assignedToId ?? null },
      after: { assignedToId },
    },
  };
}

/** updateFollowUp parity: null clears; wall-text bind. */
export async function updateLeadFollowUpRow(
  tx: PlatformTx,
  id: string,
  followUpAt: Date | null,
  actorId?: string,
): Promise<LeadWriteOutcome<LeadDetailRow>> {
  const lead = await leadPreRead(tx, id);
  const detail = await guardedUpdate(
    tx,
    id,
    actorId,
    `"followUpAt" = $2::timestamp`,
    [followUpAt ? wall(followUpAt) : null],
  );
  const stamp = (value: unknown) =>
    value ? toDate(value).toISOString() : null;
  return {
    result: detail,
    audit: {
      action: 'lead.followup.update',
      entity: 'Lead',
      entityId: id,
      before: { followUpAt: stamp(lead.followUpAt) },
      after: { followUpAt: stamp(followUpAt) },
    },
  };
}

/** updateNotes parity: audit carries before/after text (history). */
export async function updateLeadNotesRow(
  tx: PlatformTx,
  id: string,
  internalNotes: string | null,
  actorId?: string,
): Promise<LeadWriteOutcome<LeadDetailRow>> {
  const lead = await leadPreRead(tx, id);
  const detail = await guardedUpdate(tx, id, actorId, `"internalNotes" = $2`, [
    internalNotes,
  ]);
  return {
    result: detail,
    audit: {
      action: 'lead.notes.update',
      entity: 'Lead',
      entityId: id,
      before: { internalNotes: lead.internalNotes ?? null },
      after: { internalNotes },
    },
  };
}

/**
 * convert parity: tenant 404 first, row lock, already-converted
 * 409, live-claim 409, conditional exactly-once UPDATE
 * (convertedTenantId IS NULL), WON + claim release + ack, in-tx
 * audit descriptor with tenantId.
 */
export async function convertLeadRow(
  tx: PlatformTx,
  id: string,
  tenantId: string,
  actorId?: string,
): Promise<LeadWriteOutcome<LeadDetailRow>> {
  const tenants = await tx.query(
    `SELECT id, name, slug FROM "Tenant" WHERE id = $1 LIMIT 1`,
    [tenantId],
  );
  if (tenants.length === 0) throw new NotFoundException('Tenant not found');
  const locked = await tx.query(
    `SELECT status, "convertedTenantId", "claimedById", ` +
      `("claimExpiresAt" AT TIME ZONE 'UTC') AS "claimExpiresAt" ` +
      `FROM "Lead" WHERE id = $1 FOR UPDATE`,
    [id],
  );
  if (locked.length === 0) throw new NotFoundException('Lead not found');
  const lead = locked[0] as Record<string, unknown>;
  if (lead.convertedTenantId) {
    throw new ConflictException({
      message: 'This lead was already converted to a tenant',
      code: 'LEAD_ALREADY_CONVERTED',
    });
  }
  const claimExpiresAt =
    lead.claimExpiresAt === null ? null : toDate(lead.claimExpiresAt);
  const claimActive =
    !!lead.claimedById &&
    !!claimExpiresAt &&
    claimExpiresAt.getTime() > Date.now();
  if (claimActive && lead.claimedById !== (actorId ?? null)) {
    throw new ConflictException({
      message: `${(await holderNameRow(tx, lead.claimedById as string)) ?? 'Another operator'} is working on this lead.`,
      code: 'LEAD_CLAIMED',
      claim: {
        claimedById: lead.claimedById,
        holderName: await holderNameRow(tx, lead.claimedById as string),
        claimExpiresAt,
      },
    });
  }
  const updated = await tx.query(
    `UPDATE "Lead" SET "convertedTenantId" = $2, status = 'WON'::"LeadStatus", ` +
      `"claimedById" = NULL, "claimedAt" = NULL, "claimExpiresAt" = NULL, ` +
      `"updatedAt" = now() WHERE id = $1 AND "convertedTenantId" IS NULL ` +
      `RETURNING id`,
    [id, tenantId],
  );
  if (updated.length === 0) {
    throw new ConflictException({
      message: 'This lead was already converted to a tenant',
      code: 'LEAD_ALREADY_CONVERTED',
    });
  }
  await acknowledgeClaimRequestsRow(tx, id);
  const detail = (await detailLead(tx, id)) as LeadDetailRow;
  return {
    result: detail,
    audit: {
      action: 'lead.converted',
      entity: 'Lead',
      entityId: id,
      tenantId,
      before: { status: lead.status, convertedTenantId: null },
      after: { status: 'WON', convertedTenantId: tenantId },
    },
  };
}
