// Internal-ops unit proof (no DB): reads select the expected
// table; guarded writes run in one tx with the expected op order
// and not-found mapping. Live equivalence is covered by the
// DB-backed internal-users tests.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  deleteInternalUser,
  findAccountId,
  findMembershipRole,
  findUserIdById,
  listMemberships,
  listUserSessions,
  resetUserMfa,
  revokeAllUserSessions,
  revokeUserSession,
  searchInternalUsers,
  syncUserRole,
} from '../src/database/internal-ops.js';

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

test('reads select from the expected table', async () => {
  const { authDb, calls } = fakeAuthDb([
    [{ id: 'u1' }], [{ id: 'u1' }], [{ id: 's1' }],
    [{ role: 'owner' }], [{ organizationId: 'o1' }], [{ id: 'a1' }],
  ]);
  const deps = { authDb };
  assert.deepEqual(await findUserIdById(deps, 'u1'), { id: 'u1' });
  assert.equal((await searchInternalUsers(deps, 'q', 10)).length, 1);
  assert.equal((await listUserSessions(deps, 'u1')).length, 1);
  assert.deepEqual(await findMembershipRole(deps, 'u1', 'o1'), { role: 'owner' });
  assert.equal((await listMemberships(deps, 'u1')).length, 1);
  assert.deepEqual(await findAccountId(deps, 'u1', 'credential'), { id: 'a1' });
  assert.deepEqual(
    calls.map((c) => c.table),
    ['user', 'user', 'session', 'member', 'member', 'account'],
  );
});

test('sync/delete map returning rows to boolean', async () => {
  const hit = fakeAuthDb([[{ id: 'u1' }], [{ id: 'u1' }]]);
  assert.equal(await syncUserRole({ authDb: hit.authDb }, 'u1', 'admin', 'admin'), true);
  assert.equal(hit.calls[0].op, 'update');
  assert.equal(await deleteInternalUser({ authDb: hit.authDb }, 'u1'), true);
  const miss = fakeAuthDb([[], []]);
  assert.equal(await syncUserRole({ authDb: miss.authDb }, 'nope', 'a', 'a'), false);
  assert.equal(await deleteInternalUser({ authDb: miss.authDb }, 'nope'), false);
});

test('resetUserMfa: tx deletes twoFactor then clears flag; missing user false', async () => {
  const hit = fakeAuthDb([[{ id: 'u1' }], [], []]);
  assert.equal(await resetUserMfa({ authDb: hit.authDb }, 'u1'), true);
  assert.deepEqual(
    hit.calls.map((c) => `${c.op}:${c.table}`),
    ['select:user', 'delete:twoFactor', 'update:user'],
  );
  const miss = fakeAuthDb([[]]);
  assert.equal(await resetUserMfa({ authDb: miss.authDb }, 'nope'), false);
  assert.equal(miss.calls.length, 1);
});

test('revoke sessions: counts and not-found mapping', async () => {
  const all = fakeAuthDb([[{ id: 'u1' }], [{ id: 's1' }, { id: 's2' }]]);
  assert.equal(await revokeAllUserSessions({ authDb: all.authDb }, 'u1'), 2);
  const noUser = fakeAuthDb([[]]);
  assert.equal(await revokeAllUserSessions({ authDb: noUser.authDb }, 'nope'), null);
  const one = fakeAuthDb([[{ id: 'u1' }], [{ id: 's1' }]]);
  assert.equal(await revokeUserSession({ authDb: one.authDb }, 'u1', 's1'), 'ok');
  const noSession = fakeAuthDb([[{ id: 'u1' }], []]);
  assert.equal(
    await revokeUserSession({ authDb: noSession.authDb }, 'u1', 'nope'),
    'session_not_found',
  );
  const noUser2 = fakeAuthDb([[]]);
  assert.equal(
    await revokeUserSession({ authDb: noUser2.authDb }, 'nope', 's1'),
    'user_not_found',
  );
});
