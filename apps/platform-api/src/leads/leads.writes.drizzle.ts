import { randomUUID } from 'node:crypto';
import type { PlatformTx } from '../database';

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
 * PINNED on Prisma (claim soak, D5 — census only this batch):
 * claim / heartbeat / release / force-open / claim-request,
 * every claim-guarded mutation (status, assign, follow-up, notes),
 * and convert (claim + exactly-once tenant link). Purpose
 * 'leads.write' already exists for that future packet; this batch
 * deliberately does NOT register a 'leads.writes' closure, so a
 * flip can never silently include the claim surface.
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
