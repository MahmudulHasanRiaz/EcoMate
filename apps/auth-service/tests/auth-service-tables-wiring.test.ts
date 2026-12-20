// Service-table wiring (Prisma removal): social/impersonation
// handoff + login lockout run on Drizzle via ServiceTableDeps
// { authDb }; live callers route through database/service-tables,
// never delegates. Unit proof with chain mocks (no DB).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { mintSocialHandoff, socialHandoffSweeper } from '../src/social-handoff.js';
import { handoffSweeper } from '../src/impersonation-handoff.js';
import {
  checkLockout,
  clearLockout,
  recordFailedSignIn,
} from '../src/lockout.js';
import type { AuthServiceConfig } from '../src/config.js';

// Thenable Drizzle chain mock: records op+table, answers queued rows.
type Call = { op: string; table: string; values?: unknown; set?: unknown };
function fakeAuthDb(queue: unknown[][]) {
  const calls: Call[] = [];
  const tableName = (t: unknown): string =>
    String((t as Record<symbol, unknown>)[Symbol.for('drizzle:Name')]);
  const chain = (call: Call): Record<string, unknown> => {
    const rows = queue.shift() ?? [];
    const c: Record<string, unknown> = {
      from: (t: unknown) => ((call.table = tableName(t)), c),
      where: () => c,
      orderBy: () => c,
      limit: () => c,
      for: () => c,
      values: (v: unknown) => ((call.values = v), c),
      set: (v: unknown) => ((call.set = v), c),
      onConflictDoUpdate: () => c,
      returning: () => c,
      then: (resolve: (r: unknown[]) => void) => resolve(rows),
    };
    return c;
  };
  const db: Record<string, unknown> = {
    select: () => { const call: Call = { op: 'select', table: '' }; calls.push(call); return chain(call); },
    insert: (t: unknown) => { const call: Call = { op: 'insert', table: tableName(t) }; calls.push(call); return chain(call); },
    update: (t: unknown) => { const call: Call = { op: 'update', table: tableName(t) }; calls.push(call); return chain(call); },
    delete: (t: unknown) => { const call: Call = { op: 'delete', table: tableName(t) }; calls.push(call); return chain(call); },
    transaction: async (fn: (tx: unknown) => unknown) => fn(db),
  };
  const authDb = { withDrizzle: async (fn: (d: unknown) => unknown) => fn(db) };
  return { authDb: authDb as never, calls };
}

const config = { lockout: { maxFailedAttempts: 4, lockoutMinutes: 15 } } as unknown as AuthServiceConfig;

test('mint/sweep/lockout issue Drizzle ops on service tables', async () => {
  const future = new Date(Date.now() + 60_000);
  const { authDb, calls } = fakeAuthDb([
    [{ id: 'h1', codeHash: 'x', expiresAt: future }], // mint insert
    [{ id: 'h1' }, { id: 'h2' }], // social sweep delete
    [{ id: 'i1' }], // impersonation sweep delete
    [], // checkLockout select (no row)
    [], // recordFailedSignIn select (no row)
    [{ email: 'a@example.test', failedAttempts: 1, lockoutUntil: null }], // upsert
    [{ email: 'a@example.test' }], // clear delete
  ]);
  const deps = { authDb };
  const minted = await mintSocialHandoff(deps, 600, 'u1', 'o1', 'https://example.test/');
  assert.ok(minted.length > 0);
  assert.equal(await socialHandoffSweeper(deps), 2);
  assert.deepEqual(await handoffSweeper(deps), { deleted: 1 });
  assert.deepEqual(await checkLockout(deps, 'a@example.test'), { locked: false, lockedUntil: null, failedAttempts: 0 });
  await recordFailedSignIn(deps, 'a@example.test', config);
  await clearLockout(deps, 'a@example.test');
  assert.deepEqual(
    calls.map((c) => `${c.op}:${c.table}`),
    [
      'insert:social_handoff',
      'delete:social_handoff',
      'delete:impersonation_handoff',
      'select:login_lockout',
      'select:login_lockout',
      'insert:login_lockout',
      'delete:login_lockout',
    ],
  );
});

test('wiring pin: callers route through service-tables, no delegates', () => {
  for (const file of [
    'social-handoff.ts',
    'impersonation-handoff.ts',
    'impersonation-issue.ts',
    'lockout.ts',
  ]) {
    const src = readFileSync(join(process.cwd(), 'src', file), 'utf8');
    assert.ok(
      !/prisma\.(socialHandoff|impersonationHandoff|loginLockout)\./.test(src),
      `${file} must route through database/service-tables`,
    );
    assert.match(src, /database\/service-tables\.js/);
  }
  const server = readFileSync(join(process.cwd(), 'src', 'server.ts'), 'utf8');
  assert.match(server, /checkLockout\(serviceTables, email\)/);
  assert.match(server, /recordFailedSignIn\(serviceTables, email, config\)/);
});
