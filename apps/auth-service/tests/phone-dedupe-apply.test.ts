/**
 * Unit tests for the runnable phone-dedupe planner
 * (apps/backend/prisma/scripts/phone-dedupe-apply.cjs — pg-only script
 * carried in the tenant-api image; see docs/saas/phone-dedupe-runbook.md).
 * Pure logic only: no database, no network.
 *
 * Run: node --import tsx --test tests/phone-dedupe-apply.test.ts
 * (from apps/auth-service).
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { normalizeBdPhoneNumber, planPhoneDedupe } = require(
  '../../backend/prisma/scripts/phone-dedupe-apply.cjs',
);

const profile = (over: Record<string, unknown>) => ({
  id: 'p1',
  tenantId: '11111111-1111-4111-8111-111111111111',
  tenantSlug: 'tenant-a',
  status: 'active',
  createdAt: '2026-01-01T00:00:00.000Z',
  email: 'a@example.com',
  phoneNumber: '01712345678',
  betterAuthUserId: 'u1',
  ...over,
});
const central = (over: Record<string, unknown>) => ({
  id: 'u1',
  email: 'a@example.com',
  phoneNumber: null,
  phoneNumberVerified: false,
  ...over,
});

test('normalizeBdPhoneNumber: all accepted shapes, rejects the rest', () => {
  assert.equal(normalizeBdPhoneNumber('01712345678'), '+8801712345678');
  assert.equal(normalizeBdPhoneNumber('8801712345678'), '+8801712345678');
  assert.equal(normalizeBdPhoneNumber('+880 1712-345678'), '+8801712345678');
  assert.equal(normalizeBdPhoneNumber('008801712345678'), '+8801712345678');
  assert.equal(normalizeBdPhoneNumber('01212345678'), null);
  assert.equal(normalizeBdPhoneNumber('+8801000000000'), null);
  assert.equal(normalizeBdPhoneNumber(''), null);
  assert.equal(normalizeBdPhoneNumber(null), null);
});

test('cross-tenant same number, different users: earliest active wins, loser stays NULL', () => {
  const plan = planPhoneDedupe(
    [
      profile({ id: 'p-suspended-early', status: 'suspended', createdAt: '2025-01-01T00:00:00.000Z' }),
      profile({
        id: 'p-active-late',
        tenantId: '22222222-2222-4222-8222-222222222222',
        tenantSlug: 'tenant-b',
        email: 'b@example.com',
        phoneNumber: '+8801712345678',
        betterAuthUserId: 'u2',
        createdAt: '2026-06-01T00:00:00.000Z',
      }),
    ],
    [central({}), central({ id: 'u2', email: 'b@example.com' })],
  );
  assert.equal(plan.writes.length, 1);
  assert.equal(plan.writes[0].centralUserId, 'u2');
  assert.equal(plan.counts.would_backfill, 1);
  assert.equal(plan.counts.conflict_loser, 1);
});

test('same user, two numbers: earliest active wins, second is conflict_same_user', () => {
  const plan = planPhoneDedupe(
    [
      profile({ id: 'p1' }),
      profile({ id: 'p2', phoneNumber: '01812345678', createdAt: '2026-02-01T00:00:00.000Z' }),
    ],
    [central({})],
  );
  assert.deepEqual(plan.writes.map((w: any) => w.to), ['+8801712345678']);
  assert.equal(plan.counts.conflict_same_user, 1);
});

test('same user, same number, two tenants: benign duplicate, one write', () => {
  const plan = planPhoneDedupe(
    [profile({ id: 'p1' }), profile({ id: 'p2', tenantSlug: 'tenant-b' })],
    [central({})],
  );
  assert.equal(plan.writes.length, 1);
  assert.equal(plan.counts.duplicate_same_user, 1);
});

test('central already holds number non-canonically: canonicalize write, no backfill', () => {
  const plan = planPhoneDedupe(
    [profile({})],
    [central({ phoneNumber: '01712345678', phoneNumberVerified: true })],
  );
  assert.equal(plan.counts.already_same_noncanonical, 1);
  assert.deepEqual(plan.writes, [
    {
      kind: 'canonicalize',
      centralUserId: 'u1',
      from: '01712345678',
      to: '+8801712345678',
      profileId: 'p1',
      tenantId: '11111111-1111-4111-8111-111111111111',
    },
  ]);
});

test('non-canonical central holder blocks another user claiming the same number', () => {
  const plan = planPhoneDedupe(
    [profile({ betterAuthUserId: 'u2', email: 'b@example.com' })],
    [
      central({ phoneNumber: '01712345678' }),
      central({ id: 'u2', email: 'b@example.com' }),
    ],
  );
  assert.equal(plan.counts.conflict_central, 1);
  assert.equal(plan.writes.length, 0);
});

test('mismatch never overwrites; invalid/missing/not-found reported, shadow annotated', () => {
  const plan = planPhoneDedupe(
    [
      profile({ id: 'p-mismatch', phoneNumber: '01912345678' }),
      profile({ id: 'p-invalid', phoneNumber: '12345', betterAuthUserId: 'u2', email: 'b@example.com' }),
      profile({ id: 'p-missing', phoneNumber: '', betterAuthUserId: 'u2', email: 'b@example.com' }),
      profile({
        id: 'p-ghost',
        phoneNumber: '01612345678',
        betterAuthUserId: null,
        email: 'ghost@example.com',
        createdAt: '2025-01-01T00:00:00.000Z',
      }),
      profile({
        id: 'p-real',
        phoneNumber: '01612345678',
        betterAuthUserId: 'u2',
        email: 'b@example.com',
        createdAt: '2026-03-01T00:00:00.000Z',
      }),
    ],
    [
      central({ phoneNumber: '+8801712345678', phoneNumberVerified: true }),
      central({ id: 'u2', email: 'b@example.com' }),
    ],
  );
  assert.equal(plan.counts.mismatch_central, 1);
  assert.equal(plan.counts.phone_invalid, 1);
  assert.equal(plan.counts.phone_missing, 1);
  assert.equal(plan.counts.user_not_found, 1);
  assert.equal(plan.counts.would_backfill, 1);
  const winner = plan.decisions.find((d: any) => d.decision === 'would_backfill');
  assert.equal(winner.shadowClaimedBy, 'p-ghost');
  assert.deepEqual(plan.writes.map((w: any) => w.centralUserId), ['u2']);
});

test('email fallback is case-insensitive; duplicate central emails are ambiguous', () => {
  const ok = planPhoneDedupe(
    [profile({ betterAuthUserId: null, email: ' A@Example.com ' })],
    [central({ email: 'a@example.com' })],
  );
  assert.equal(ok.counts.would_backfill, 1);

  const ambiguous = planPhoneDedupe(
    [profile({ betterAuthUserId: null })],
    [central({}), central({ id: 'u2', email: 'A@example.com' })],
  );
  assert.equal(ambiguous.counts.ambiguous_email, 1);
  assert.equal(ambiguous.writes.length, 0);
});

test('idempotent: after backfill the same inputs plan zero writes', () => {
  const profiles = [profile({})];
  const first = planPhoneDedupe(profiles, [central({})]);
  assert.equal(first.writes.length, 1);
  const second = planPhoneDedupe(profiles, [
    central({ phoneNumber: first.writes[0].to }),
  ]);
  assert.equal(second.writes.length, 0);
  assert.equal(second.counts.already_same, 1);
});
