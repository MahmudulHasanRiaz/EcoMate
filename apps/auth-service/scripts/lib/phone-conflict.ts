/**
 * Pure decision logic for script 05b (read-only phone conflict report).
 *
 * Kept DB-free so it is unit-testable beside migration-scripts.test.ts:
 * the script loads tenant profiles + central users, this classifies each
 * profile into exactly one decision. Nothing here writes anywhere.
 *
 * Why this exists: script 05's dry-run under-reports conflicts.
 *  - It never checks whether the normalized number is already held by a
 *    DIFFERENT central user (that only surfaces as P2002 during --apply).
 *  - A central user who already has a DIFFERENT number is silently counted
 *    `alreadyPresent`, hiding a tenant-vs-central mismatch.
 *  - Its claimed-map is per-run, and 05 runs once per tenant DB, so
 *    cross-tenant duplicates are invisible; whichever tenant runs --apply
 *    first wins, not earliest createdAt globally. Emitting one decision
 *    row per profile lets per-tenant reports be merged and cross-tenant
 *    conflicts computed before any real run.
 */
import { normalizeBdPhoneNumber, normalizeEmail } from './migration-common.js';

export type PhoneDecisionKind =
  | 'would_backfill'
  | 'already_same'
  | 'mismatch_central'
  | 'conflict_central'
  | 'conflict_in_run'
  | 'phone_invalid'
  | 'user_not_found';

export interface PhoneProfileInput {
  id: string;
  createdAt: Date;
  email: string;
  phoneNumber: string;
  betterAuthUserId: string | null;
}

export interface CentralUserInput {
  id: string;
  email: string;
  phoneNumber: string | null;
}

export interface PhoneDecision {
  tenantLabel: string;
  profileId: string;
  profileCreatedAt: string;
  email: string;
  rawPhone: string;
  normalizedPhone: string | null;
  centralUserId: string | null;
  decision: PhoneDecisionKind;
  detail: string;
}

export function classifyPhoneDecisions(
  tenantLabel: string,
  profiles: PhoneProfileInput[],
  centralUsers: CentralUserInput[],
): PhoneDecision[] {
  const centralById = new Map(centralUsers.map((u) => [u.id, u]));
  const centralByEmail = new Map(
    centralUsers.map((u) => [normalizeEmail(u.email), u]),
  );
  const holderByPhone = new Map<string, string>();
  for (const u of centralUsers) {
    if (u.phoneNumber) holderByPhone.set(u.phoneNumber, u.id);
  }

  const ordered = [...profiles].sort(
    (a, b) =>
      a.createdAt.getTime() - b.createdAt.getTime() ||
      a.id.localeCompare(b.id),
  );
  const claimedInRun = new Map<string, string>(); // phone -> profile id
  const decisions: PhoneDecision[] = [];

  for (const profile of ordered) {
    const base = {
      tenantLabel,
      profileId: profile.id,
      profileCreatedAt: profile.createdAt.toISOString(),
      email: normalizeEmail(profile.email),
      rawPhone: profile.phoneNumber,
    };
    const normalized = normalizeBdPhoneNumber(profile.phoneNumber ?? '');
    if (!normalized) {
      decisions.push({
        ...base,
        normalizedPhone: null,
        centralUserId: null,
        decision: 'phone_invalid',
        detail:
          'not a valid BD mobile (01[3-9]… / 8801[3-9]… / +8801[3-9]…)',
      });
      continue;
    }

    // Linked id first (must exist centrally — a dangling betterAuthUserId
    // is user_not_found, not a backfill candidate), email fallback only
    // when the profile has no linked id, mirroring script 05.
    const central = profile.betterAuthUserId
      ? centralById.get(profile.betterAuthUserId)
      : centralByEmail.get(normalizeEmail(profile.email));
    if (!central) {
      decisions.push({
        ...base,
        normalizedPhone: normalized,
        centralUserId: null,
        decision: 'user_not_found',
        detail: profile.betterAuthUserId
          ? `central user ${profile.betterAuthUserId} does not exist; run script 01 first`
          : 'no central user by betterAuthUserId or email; run script 01 first',
      });
      continue;
    }

    if (central.phoneNumber === normalized) {
      decisions.push({
        ...base,
        normalizedPhone: normalized,
        centralUserId: central.id,
        decision: 'already_same',
        detail: 'central user already holds this number',
      });
      continue;
    }
    if (central.phoneNumber) {
      decisions.push({
        ...base,
        normalizedPhone: normalized,
        centralUserId: central.id,
        decision: 'mismatch_central',
        detail: `central user holds ${central.phoneNumber}, tenant profile says ${normalized}; needs a human decision, never auto-overwrite`,
      });
      continue;
    }
    const holder = holderByPhone.get(normalized);
    if (holder && holder !== central.id) {
      decisions.push({
        ...base,
        normalizedPhone: normalized,
        centralUserId: central.id,
        decision: 'conflict_central',
        detail: `number already held by central user ${holder}`,
      });
      continue;
    }
    const firstClaimant = claimedInRun.get(normalized);
    if (firstClaimant && firstClaimant !== profile.id) {
      decisions.push({
        ...base,
        normalizedPhone: normalized,
        centralUserId: central.id,
        decision: 'conflict_in_run',
        detail: `earlier profile ${firstClaimant} in this tenant claims the number (earliest createdAt wins)`,
      });
      continue;
    }
    claimedInRun.set(normalized, profile.id);
    decisions.push({
      ...base,
      normalizedPhone: normalized,
      centralUserId: central.id,
      decision: 'would_backfill',
      detail:
        'central phone NULL and number unclaimed in central DB and this tenant run; cross-tenant check still required after merging all tenant reports',
    });
  }
  return decisions;
}

export function countPhoneDecisions(
  decisions: PhoneDecision[],
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const d of decisions) counts[d.decision] = (counts[d.decision] ?? 0) + 1;
  return counts;
}
