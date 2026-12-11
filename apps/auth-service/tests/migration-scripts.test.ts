/**
 * Unit tests for the Phase 2 migration-script pure helpers
 * (apps/auth-service/scripts/lib/migration-common.ts).
 *
 * Run: node --import tsx --test tests/migration-scripts.test.ts
 * (from apps/auth-service). No database, no network.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  base32Decode,
  clampOrgLimit,
  decryptPlatformSecret,
  displayName,
  encryptPlatformSecret,
  hashKind,
  isValidCredentialHash,
  mapProfileRoleToMemberRole,
  normalizeBdPhoneNumber,
  normalizeEmail,
  platformRoleToBaRole,
  rewriteProviderId,
  selectCanonical,
  totpCode,
} from '../scripts/lib/migration-common.js';
import { classifyPhoneDecisions } from '../scripts/lib/phone-conflict.js';

test('normalizeEmail trims + lowercases (platform login parity)', () => {
  assert.equal(normalizeEmail('  Shared@Example.COM '), 'shared@example.com');
});

test('rewriteProviderId: email -> credential, social verbatim', () => {
  assert.equal(rewriteProviderId('email'), 'credential');
  assert.equal(rewriteProviderId('google'), 'google');
  assert.equal(rewriteProviderId('github'), 'github');
  assert.equal(rewriteProviderId('facebook'), 'facebook');
});

test('mapProfileRoleToMemberRole: superadmin downgrades, customer has no member', () => {
  assert.deepEqual(mapProfileRoleToMemberRole('superadmin'), {
    role: 'admin',
    downgraded: true,
  });
  assert.deepEqual(mapProfileRoleToMemberRole('admin'), {
    role: 'admin',
    downgraded: false,
  });
  assert.deepEqual(mapProfileRoleToMemberRole('cashier'), {
    role: 'cashier',
    downgraded: false,
  });
  assert.deepEqual(mapProfileRoleToMemberRole('packing_assistant'), {
    role: 'packing_assistant',
    downgraded: false,
  });
  assert.deepEqual(mapProfileRoleToMemberRole('employee'), {
    role: 'employee',
    downgraded: false,
  });
  assert.deepEqual(mapProfileRoleToMemberRole('customer'), {
    role: null,
    downgraded: false,
  });
  assert.deepEqual(mapProfileRoleToMemberRole('manager'), {
    role: null,
    downgraded: false,
  });
});

test('platformRoleToBaRole: SUPERADMIN/SUPPORT are operators', () => {
  assert.equal(platformRoleToBaRole('SUPERADMIN'), 'operator');
  assert.equal(platformRoleToBaRole('SUPPORT'), 'operator');
  assert.equal(platformRoleToBaRole('BILLING'), 'user');
  assert.equal(platformRoleToBaRole('READONLY'), 'user');
});

test('selectCanonical: earliest createdAt wins, id breaks ties', () => {
  const a = { id: 'b', createdAt: new Date('2026-01-10T00:00:00Z') };
  const b = { id: 'a', createdAt: new Date('2026-02-15T00:00:00Z') };
  assert.equal(selectCanonical([b, a]), a);
  const c = { id: 'a2', createdAt: new Date('2026-01-10T00:00:00Z') };
  const d = { id: 'a1', createdAt: new Date('2026-01-10T00:00:00Z') };
  assert.equal(selectCanonical([c, d]), d);
});

test('isValidCredentialHash accepts bcrypt + BA scrypt, rejects junk', () => {
  // bcrypt-12: $2b$12$ + 22-char salt + 31-char hash = 53 chars
  assert.equal(
    isValidCredentialHash('$2b$12$' + 'A'.repeat(22) + 'B'.repeat(31)),
    true,
  );
  // BA scrypt salt:hash (observed shape: 32-hex : 128-hex)
  assert.equal(
    isValidCredentialHash(
      `${'a'.repeat(32)}:${'b'.repeat(128)}`,
    ),
    true,
  );
  assert.equal(isValidCredentialHash('not-a-real-hash'), false);
  assert.equal(isValidCredentialHash(null), false);
  assert.equal(isValidCredentialHash(''), false);
  assert.equal(hashKind('$2a$12$' + 'x'.repeat(53)), 'bcrypt');
  assert.equal(hashKind('not-a-hash'), 'unknown');
});

test('clampOrgLimit mirrors src/org-limits.ts [1,1000]', () => {
  assert.equal(clampOrgLimit(5), 5);
  assert.equal(clampOrgLimit(0), 1);
  assert.equal(clampOrgLimit(-3), 1);
  assert.equal(clampOrgLimit(5000), 1000);
  assert.equal(clampOrgLimit(Number.NaN), 5);
});

test('displayName fallback chain', () => {
  assert.equal(displayName('BA Name', 'First', 'Last', 'x@example.com'), 'BA Name');
  assert.equal(displayName(null, 'First', 'Last', 'x@example.com'), 'First Last');
  assert.equal(displayName(null, null, null, 'local@example.com'), 'local');
});

test('platform enc:v1: encrypt/decrypt round-trips; corrupt ciphertext fails', () => {
  const key = '0123456789abcdef'.repeat(4);
  const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
  const enc = encryptPlatformSecret(secret, key);
  assert.ok(enc.startsWith('enc:v1:'));
  assert.equal(decryptPlatformSecret(enc, key), secret);
  assert.throws(() =>
    decryptPlatformSecret(
      'enc:v1:00000000000000000000000000000000:00000000000000000000000000000000:00',
      key,
    ),
  );
  assert.throws(() => decryptPlatformSecret(enc, 'ff'.repeat(32)));
});

test('totpCode matches the RFC 6238 SHA-1 test vector (secret ASCII "12345678901234567890")', () => {
  // base32 of ASCII "12345678901234567890" = GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
  // RFC 6238 Appendix B: T=59 -> 94287082 (8 digits); 6-digit truncation is 287082.
  const code = totpCode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59_000);
  assert.equal(code, '287082');
  assert.match(totpCode('JBSWY3DPEHPK3PXP'), /^\d{6}$/);
});

test('base32Decode rejects non-alphabet input', () => {
  assert.throws(() => base32Decode('not!base32!!'));
});

test('normalizeBdPhoneNumber: local, country-code and + forms -> +880 E.164', () => {
  assert.equal(normalizeBdPhoneNumber('01712345678'), '+8801712345678');
  assert.equal(normalizeBdPhoneNumber('8801712345678'), '+8801712345678');
  assert.equal(normalizeBdPhoneNumber('+8801712345678'), '+8801712345678');
  assert.equal(normalizeBdPhoneNumber(' 01812-345678 '), '+8801812345678');
  assert.equal(normalizeBdPhoneNumber('01312345678'), '+8801312345678');
  assert.equal(normalizeBdPhoneNumber('01912345678'), '+8801912345678');
});

test('normalizeBdPhoneNumber: invalid numbers return null', () => {
  // Landline / wrong operator prefix (012 is not a mobile series).
  assert.equal(normalizeBdPhoneNumber('01212345678'), null);
  // Too short / too long.
  assert.equal(normalizeBdPhoneNumber('0171234567'), null);
  assert.equal(normalizeBdPhoneNumber('017123456789'), null);
  // Foreign number.
  assert.equal(normalizeBdPhoneNumber('+15551234567'), null);
  // Empty / garbage.
  assert.equal(normalizeBdPhoneNumber(''), null);
  assert.equal(normalizeBdPhoneNumber('not-a-number'), null);
});

test('classifyPhoneDecisions (05b): every decision kind, read-only classification', () => {
  const at = (day: number) => new Date(`2026-01-${String(day).padStart(2, '0')}T00:00:00Z`);
  const profiles = [
    // would_backfill: central NULL, unclaimed (earliest claimant wins)
    { id: 'p-backfill', createdAt: at(1), email: 'a@example.com', phoneNumber: '01712345678', betterAuthUserId: 'u-a' },
    // conflict_in_run: same number, later profile, different central user
    { id: 'p-in-run', createdAt: at(2), email: 'b@example.com', phoneNumber: '+8801712345678', betterAuthUserId: 'u-b' },
    // already_same
    { id: 'p-same', createdAt: at(3), email: 'c@example.com', phoneNumber: '01812345678', betterAuthUserId: 'u-c' },
    // mismatch_central: central holds a different number (05 hides this)
    { id: 'p-mismatch', createdAt: at(4), email: 'd@example.com', phoneNumber: '01912345678', betterAuthUserId: 'u-d' },
    // conflict_central: number held by a different central user (05 dry-run hides this)
    { id: 'p-conflict', createdAt: at(5), email: 'e@example.com', phoneNumber: '01612345678', betterAuthUserId: 'u-e' },
    // phone_invalid
    { id: 'p-invalid', createdAt: at(6), email: 'f@example.com', phoneNumber: '01212345678', betterAuthUserId: 'u-f' },
    // user_not_found: dangling linked id must not become would_backfill
    { id: 'p-dangling', createdAt: at(7), email: 'g@example.com', phoneNumber: '01512345678', betterAuthUserId: 'u-missing' },
    // user_not_found: no link, no email match
    { id: 'p-nolink', createdAt: at(8), email: 'h@example.com', phoneNumber: '01412345678', betterAuthUserId: null },
    // would_backfill via email fallback (case-insensitive)
    { id: 'p-email', createdAt: at(9), email: 'I@Example.com', phoneNumber: '01312345678', betterAuthUserId: null },
  ];
  const central = [
    { id: 'u-a', email: 'a@example.com', phoneNumber: null },
    { id: 'u-b', email: 'b@example.com', phoneNumber: null },
    { id: 'u-c', email: 'c@example.com', phoneNumber: '+8801812345678' },
    { id: 'u-d', email: 'd@example.com', phoneNumber: '+8801711111111' },
    { id: 'u-e', email: 'e@example.com', phoneNumber: null },
    { id: 'u-holder', email: 'holder@example.com', phoneNumber: '+8801612345678' },
    { id: 'u-f', email: 'f@example.com', phoneNumber: null },
    { id: 'u-i', email: 'i@example.com', phoneNumber: null },
  ];
  const decisions = classifyPhoneDecisions('tenant-x', profiles, central);
  const byId = Object.fromEntries(decisions.map((d) => [d.profileId, d.decision]));
  assert.deepEqual(byId, {
    'p-backfill': 'would_backfill',
    'p-in-run': 'conflict_in_run',
    'p-same': 'already_same',
    'p-mismatch': 'mismatch_central',
    'p-conflict': 'conflict_central',
    'p-invalid': 'phone_invalid',
    'p-dangling': 'user_not_found',
    'p-nolink': 'user_not_found',
    'p-email': 'would_backfill',
  });
  // Earliest createdAt wins regardless of input order.
  const reversed = classifyPhoneDecisions('tenant-x', [...profiles].reverse(), central);
  assert.equal(
    reversed.find((d) => d.profileId === 'p-backfill')?.decision,
    'would_backfill',
  );
  assert.equal(
    reversed.find((d) => d.profileId === 'p-in-run')?.decision,
    'conflict_in_run',
  );
});

// --- phone-dedupe-final audit additions (2026-12-09) ---
import { mergePhoneConflictReports } from '../scripts/lib/phone-merge.js';

test('normalizeBdPhoneNumber: 00880 international prefix', () => {
  assert.equal(normalizeBdPhoneNumber('008801712345678'), '+8801712345678');
  assert.equal(normalizeBdPhoneNumber('008801212345678'), null);
});

test('classifyPhoneDecisions audit: non-canonical central, same-user, missing, ambiguous, shadow', () => {
  const at = (d: number) => new Date(`2026-02-${String(d).padStart(2, '0')}T00:00:00Z`);
  const profiles = [
    // central holds same number as 017… -> already_same, not mismatch
    { id: 'q-noncanon', createdAt: at(1), email: 'a@x.com', phoneNumber: '+8801712345678', betterAuthUserId: 'v-a' },
    // second user wants that semantic number -> conflict_central (holder map normalized)
    { id: 'q-steal', createdAt: at(2), email: 'b@x.com', phoneNumber: '01712345678', betterAuthUserId: 'v-b' },
    // same central user, same number twice -> would_backfill + duplicate_same_user
    { id: 'q-dup1', createdAt: at(3), email: 'c@x.com', phoneNumber: '01812345678', betterAuthUserId: 'v-c' },
    { id: 'q-dup2', createdAt: at(4), email: 'c@x.com', phoneNumber: '+8801812345678', betterAuthUserId: 'v-c' },
    // same central user, different second number -> conflict_same_user
    { id: 'q-second', createdAt: at(5), email: 'c@x.com', phoneNumber: '01912345678', betterAuthUserId: 'v-c' },
    // empty -> phone_missing
    { id: 'q-empty', createdAt: at(6), email: 'd@x.com', phoneNumber: '  ', betterAuthUserId: 'v-d' },
    // duplicate central email, no link -> ambiguous_email (+ shadow claim)
    { id: 'q-amb', createdAt: at(7), email: 'dup@x.com', phoneNumber: '01612345678', betterAuthUserId: null },
    // later would_backfill of the shadow-claimed number carries shadowClaimedBy
    { id: 'q-shadowed', createdAt: at(8), email: 'e@x.com', phoneNumber: '01612345678', betterAuthUserId: 'v-e' },
  ];
  const central = [
    { id: 'v-a', email: 'a@x.com', phoneNumber: '01712345678' },
    { id: 'v-b', email: 'b@x.com', phoneNumber: null },
    { id: 'v-c', email: 'c@x.com', phoneNumber: null },
    { id: 'v-d', email: 'd@x.com', phoneNumber: null },
    { id: 'v-e', email: 'e@x.com', phoneNumber: null },
    { id: 'v-dup1', email: 'dup@x.com', phoneNumber: null },
    { id: 'v-dup2', email: 'DUP@x.com', phoneNumber: null },
  ];
  const decisions = classifyPhoneDecisions('t', profiles, central);
  const byId = Object.fromEntries(decisions.map((d) => [d.profileId, d.decision]));
  assert.deepEqual(byId, {
    'q-noncanon': 'already_same',
    'q-steal': 'conflict_central',
    'q-dup1': 'would_backfill',
    'q-dup2': 'duplicate_same_user',
    'q-second': 'conflict_same_user',
    'q-empty': 'phone_missing',
    'q-amb': 'ambiguous_email',
    'q-shadowed': 'would_backfill',
  });
  assert.equal(decisions.find((d) => d.profileId === 'q-shadowed')?.shadowClaimedBy, 'q-amb');
});

test('mergePhoneConflictReports (05c): cross-tenant classes + duplicate-report guard', () => {
  const row = (tenantLabel: string, profileId: string, day: number, phone: string, centralUserId: string | null, decision: string) => ({
    tenantLabel, tenantId: null, status: null, profileId,
    profileCreatedAt: `2026-03-${String(day).padStart(2, '0')}T00:00:00.000Z`,
    email: `${profileId}@x.com`, rawPhone: phone, normalizedPhone: phone,
    centralUserId, decision: decision as never, detail: '',
  });
  const a = { tenantLabel: 'tenant-a', runAt: '2026-03-10T00:00:00Z', counts: { would_backfill: 3 }, decisions: [
    row('tenant-a', 'a1', 1, '+8801711111111', 'u-1', 'would_backfill'),
    row('tenant-a', 'a2', 2, '+8801822222222', 'u-2', 'would_backfill'),
    row('tenant-a', 'a3', 3, '+8801933333333', 'u-3', 'would_backfill'),
  ]};
  const b = { tenantLabel: 'tenant-b', runAt: '2026-03-10T01:00:00Z', counts: { would_backfill: 2, mismatch_central: 1 }, decisions: [
    // cross_tenant_conflict on …1111111 (u-9 vs u-1), earliest a1 wins
    row('tenant-b', 'b1', 5, '+8801711111111', 'u-9', 'would_backfill'),
    // cross_tenant_multi_number: u-2 also would_backfill a different number
    row('tenant-b', 'b2', 6, '+8801544444444', 'u-2', 'would_backfill'),
    // contested: …3333333 claimed as mismatch elsewhere
    row('tenant-b', 'b3', 7, '+8801933333333', 'u-8', 'mismatch_central'),
  ]};
  const merged = mergePhoneConflictReports([a, b]);
  const kinds = merged.groups.map((g) => g.kind).sort();
  assert.deepEqual(kinds, ['contested_would_backfill', 'cross_tenant_conflict', 'cross_tenant_multi_number']);
  assert.equal(merged.bossDecisionCount, 3);
  assert.equal(merged.groups.find((g) => g.kind === 'cross_tenant_conflict')?.proposedWinnerProfileId, 'a1');

  // Benign: same user + same number in both tenants.
  const benign = mergePhoneConflictReports([
    { tenantLabel: 't1', decisions: [row('t1', 'x1', 1, '+8801711111111', 'u-1', 'would_backfill')] },
    { tenantLabel: 't2', decisions: [row('t2', 'x2', 2, '+8801711111111', 'u-1', 'would_backfill')] },
  ]);
  assert.deepEqual(benign.groups.map((g) => g.kind), ['benign_same_user_same_number']);
  assert.equal(benign.bossDecisionCount, 0);

  // Same profile in two labelled reports = same DB read twice.
  const dup = mergePhoneConflictReports([
    { tenantLabel: 't1', decisions: [row('t1', 'x1', 1, '+8801711111111', 'u-1', 'would_backfill')] },
    { tenantLabel: 't2', decisions: [row('t2', 'x1', 1, '+8801711111111', 'u-1', 'would_backfill')] },
  ]);
  assert.ok(dup.groups.some((g) => g.kind === 'duplicate_report_rows'));
  // Zero-row report warns (RLS silent-zero), counts mismatch warns.
  const bad = mergePhoneConflictReports([{ tenantLabel: 'tz', counts: { would_backfill: 5 }, decisions: [] }]);
  assert.equal(bad.warnings.length, 2);
});
