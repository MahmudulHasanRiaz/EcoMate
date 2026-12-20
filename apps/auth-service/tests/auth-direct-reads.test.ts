// Direct-reads unit proof (no DB): each read shape issues one
// Drizzle select against the expected table and maps rows/null.
// ILIKE escape is equals, not pattern.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  escapeIlikeEquals,
  findMember,
  findMemberId,
  findOrganizationById,
  findOrganizationSlugById,
  findOwnerMember,
  findUserByEmail,
  findUserByEmailInsensitive,
  findUserById,
  findUserIdByEmailInsensitive,
  findUserIdByPhone,
} from '../src/database/direct-reads.js';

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

test('all 10 read shapes select from the expected table', async () => {
  const row = { id: 'x', slug: 's' };
  const { authDb, calls } = fakeAuthDb(Array.from({ length: 10 }, () => [row]));
  const deps = { authDb };
  assert.equal(await findUserById(deps, 'u1'), row);
  assert.equal(await findUserByEmail(deps, 'a@example.test'), row);
  assert.equal(await findUserByEmailInsensitive(deps, 'A@Example.Test'), row);
  assert.equal((await findUserIdByEmailInsensitive(deps, 'A@Example.Test'))?.id, 'x');
  assert.equal((await findUserIdByPhone(deps, '+8801700000000'))?.id, 'x');
  assert.equal(await findOrganizationById(deps, 'o1'), row);
  assert.equal((await findOrganizationSlugById(deps, 'o1'))?.slug, 's');
  assert.equal(await findMember(deps, { organizationId: 'o1', userId: 'u1', role: 'owner' }), row);
  assert.equal(await findOwnerMember(deps, 'o1'), row);
  assert.equal((await findMemberId(deps, { userId: 'u1', organizationId: 'o1' }))?.id, 'x');
  assert.deepEqual(
    calls.map((c) => `${c.op}:${c.table}`),
    [
      'select:user', 'select:user', 'select:user', 'select:user',
      'select:user', 'select:organization', 'select:organization',
      'select:member', 'select:member', 'select:member',
    ],
  );
});

test('missing rows map to null', async () => {
  const { authDb } = fakeAuthDb([[], [], []]);
  const deps = { authDb };
  assert.equal(await findUserById(deps, 'nope'), null);
  assert.equal(await findUserIdByPhone(deps, '+8801'), null);
  assert.equal(await findMemberId(deps, { userId: 'u', organizationId: 'o' }), null);
});

test('escapeIlikeEquals escapes pattern metacharacters', () => {
  assert.equal(escapeIlikeEquals('a%b_c\\d'), 'a\\%b\\_c\\\\d');
  assert.equal(escapeIlikeEquals('plain@example.test'), 'plain@example.test');
});
