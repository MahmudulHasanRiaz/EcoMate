/**
 * Pure decision logic for script 05b (read-only phone conflict report).
 * DB-free and unit-testable; nothing here writes anywhere.
 *
 * Why: script 05's dry-run under-reports conflicts — cross-user central
 * conflicts only surface as P2002 mid-`--apply`, tenant-vs-central
 * mismatches are silently counted `alreadyPresent`, and its claimed-map
 * is per-run so cross-tenant duplicates are invisible. One decision row
 * per profile lets reports be merged (script 05c) before any real run.
 *
 * Audit fixes (phone-dedupe-final, 2026-12-09; NOT yet on staging):
 *  - Central numbers compared AFTER normalization: a central `017…`
 *    (non-canonical) used to read as false `mismatch_central` for its
 *    owner and was invisible to the holder map, so a second user could
 *    `would_backfill` the same semantic number (the @unique index is
 *    exact-string, so no P2002 would stop that duplicate).
 *  - Same central user, two profiles: same number = benign
 *    `duplicate_same_user` (was false `conflict_in_run`); different
 *    second number = `conflict_same_user` (was a second `would_backfill`
 *    script 05 would silently drop as `alreadyPresent`).
 *  - Empty phone = `phone_missing`, distinct from `phone_invalid`.
 *  - Duplicate central emails make email fallback `ambiguous_email`
 *    instead of silently picking an arbitrary row.
 *  - `user_not_found`/`ambiguous_email` valid numbers record a shadow
 *    claim; a later `would_backfill` carries `shadowClaimedBy` because
 *    after script 01 runs, earliest-createdAt would flip the winner.
 *  - Rows carry `tenantId`/`status` when selected: the tenant DB is ONE
 *    shared DB with a `tenant_id` column (FORCE RLS), not one DB per
 *    tenant, so rows must group by real tenant, not operator label.
 */
import { normalizeBdPhoneNumber, normalizeEmail } from './migration-common.js';

export type PhoneDecisionKind =
  | 'would_backfill'
  | 'already_same'
  | 'duplicate_same_user'
  | 'mismatch_central'
  | 'conflict_central'
  | 'conflict_in_run'
  | 'conflict_same_user'
  | 'phone_invalid'
  | 'phone_missing'
  | 'user_not_found'
  | 'ambiguous_email';

export interface PhoneProfileInput {
  id: string;
  createdAt: Date;
  email: string;
  phoneNumber: string;
  betterAuthUserId: string | null;
  tenantId?: string;
  status?: string;
}

export interface CentralUserInput {
  id: string;
  email: string;
  phoneNumber: string | null;
}

export interface PhoneDecision {
  tenantLabel: string;
  tenantId: string | null;
  status: string | null;
  profileId: string;
  profileCreatedAt: string;
  email: string;
  rawPhone: string;
  normalizedPhone: string | null;
  centralUserId: string | null;
  decision: PhoneDecisionKind;
  detail: string;
  shadowClaimedBy?: string;
}

export function classifyPhoneDecisions(
  tenantLabel: string,
  profiles: PhoneProfileInput[],
  centralUsers: CentralUserInput[],
): PhoneDecision[] {
  const centralById = new Map(centralUsers.map((u) => [u.id, u]));
  const centralByEmail = new Map<string, CentralUserInput>();
  const ambiguousEmails = new Set<string>();
  for (const u of centralUsers) {
    const key = normalizeEmail(u.email);
    if (centralByEmail.has(key)) ambiguousEmails.add(key);
    else centralByEmail.set(key, u);
  }
  const holderByPhone = new Map<string, string>();
  for (const u of centralUsers) {
    if (!u.phoneNumber) continue;
    const key = normalizeBdPhoneNumber(u.phoneNumber) ?? u.phoneNumber;
    if (!holderByPhone.has(key)) holderByPhone.set(key, u.id);
  }

  const ordered = [...profiles].sort(
    (a, b) =>
      a.createdAt.getTime() - b.createdAt.getTime() ||
      a.id.localeCompare(b.id),
  );
  const claimedInRun = new Map<
    string,
    { profileId: string; centralUserId: string }
  >();
  const claimedByCentralUser = new Map<
    string,
    { profileId: string; phone: string }
  >();
  const shadowClaims = new Map<string, string>();
  const decisions: PhoneDecision[] = [];

  for (const profile of ordered) {
    const base = {
      tenantLabel,
      tenantId: profile.tenantId ?? null,
      status: profile.status ?? null,
      profileId: profile.id,
      profileCreatedAt: profile.createdAt.toISOString(),
      email: normalizeEmail(profile.email),
      rawPhone: profile.phoneNumber,
    };
    if (!profile.phoneNumber || profile.phoneNumber.trim() === '') {
      decisions.push({
        ...base,
        normalizedPhone: null,
        centralUserId: null,
        decision: 'phone_missing',
        detail: 'tenant profile phoneNumber is empty; nothing to backfill',
      });
      continue;
    }
    const normalized = normalizeBdPhoneNumber(profile.phoneNumber);
    if (!normalized) {
      decisions.push({
        ...base,
        normalizedPhone: null,
        centralUserId: null,
        decision: 'phone_invalid',
        detail:
          'not a valid BD mobile (01[3-9]… / 8801[3-9]… / +8801[3-9]… / 008801[3-9]…)',
      });
      continue;
    }

    let central: CentralUserInput | undefined;
    if (profile.betterAuthUserId) {
      central = centralById.get(profile.betterAuthUserId);
    } else if (ambiguousEmails.has(normalizeEmail(profile.email))) {
      decisions.push({
        ...base,
        normalizedPhone: normalized,
        centralUserId: null,
        decision: 'ambiguous_email',
        detail:
          'multiple central users share this normalized email and the profile has no betterAuthUserId; link the profile (script 03) before backfilling',
      });
      if (!shadowClaims.has(normalized))
        shadowClaims.set(normalized, profile.id);
      continue;
    } else {
      central = centralByEmail.get(normalizeEmail(profile.email));
    }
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
      if (!shadowClaims.has(normalized))
        shadowClaims.set(normalized, profile.id);
      continue;
    }

    const centralNormalized = central.phoneNumber
      ? (normalizeBdPhoneNumber(central.phoneNumber) ?? central.phoneNumber)
      : null;
    if (centralNormalized === normalized) {
      decisions.push({
        ...base,
        normalizedPhone: normalized,
        centralUserId: central.id,
        decision: 'already_same',
        detail:
          central.phoneNumber === normalized
            ? 'central user already holds this number'
            : `central user holds this number in non-canonical form ${central.phoneNumber}; phone-OTP exact-string lookup will NOT match it until rewritten to ${normalized}`,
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
    if (firstClaimant && firstClaimant.profileId !== profile.id) {
      const sameUser = firstClaimant.centralUserId === central.id;
      decisions.push({
        ...base,
        normalizedPhone: normalized,
        centralUserId: central.id,
        decision: sameUser ? 'duplicate_same_user' : 'conflict_in_run',
        detail: sameUser
          ? `same central user already claims this number via earlier profile ${firstClaimant.profileId}; benign duplicate`
          : `earlier profile ${firstClaimant.profileId} in this run claims the number (earliest createdAt wins)`,
      });
      continue;
    }
    const ownEarlier = claimedByCentralUser.get(central.id);
    if (ownEarlier && ownEarlier.phone !== normalized) {
      decisions.push({
        ...base,
        normalizedPhone: normalized,
        centralUserId: central.id,
        decision: 'conflict_same_user',
        detail: `same central user already would_backfill ${ownEarlier.phone} via earlier profile ${ownEarlier.profileId}; script 05 would silently drop this second number — human decision on which number is theirs`,
      });
      continue;
    }
    claimedInRun.set(normalized, {
      profileId: profile.id,
      centralUserId: central.id,
    });
    claimedByCentralUser.set(central.id, {
      profileId: profile.id,
      phone: normalized,
    });
    const shadow = shadowClaims.get(normalized);
    decisions.push({
      ...base,
      normalizedPhone: normalized,
      centralUserId: central.id,
      decision: 'would_backfill',
      detail:
        'central phone NULL and number unclaimed in central DB and this run; cross-tenant check still required after merging all reports (script 05c)' +
        (shadow
          ? `; WARNING earlier profile ${shadow} claims this number but has no central user yet — winner flips if script 01 creates them`
          : ''),
      ...(shadow ? { shadowClaimedBy: shadow } : {}),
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
