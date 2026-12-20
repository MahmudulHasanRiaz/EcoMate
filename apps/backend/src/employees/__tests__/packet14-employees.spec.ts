import { EmployeesDrizzleRepository } from '../employees-drizzle.repository';
const T = '11111111-1111-4111-8111-111111111111';
function repo(rows: unknown[][]) {
  const query = jest.fn(async () => rows.shift() ?? []);
  const withTenant = jest.fn(async (_id: string, fn: any, _o?: unknown) => fn({ query }));
  return { r: new EmployeesDrizzleRepository({ withTenant } as never), query, withTenant };
}
describe('packet14 employees reads', () => {
  it('identityParts: profile select pinned, override full row, tenant predicates', async () => {
    const { r, query } = repo([
      [{ betterAuthUserId: 'cu1', firstName: 'A', lastName: 'B', email: 'a@x' }],
      [{ tenantId: T, id: 'o1', betterAuthUserId: 'cu1', overridePermissions: ['x'], deniedPermissions: [], createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' }],
    ]);
    const parts = await r.identityParts(T, ['cu1', 'cu1']);
    expect(parts.profiles).toHaveLength(1);
    expect(parts.overrides[0].createdAt).toBeInstanceOf(Date);
    for (const [sql, params] of query.mock.calls as any[]) {
      expect(sql).toContain('tenant_id = $1'); expect(params[0]).toBe(T);
    }
    expect((query.mock.calls[0] as any[])[0]).not.toContain('phoneNumber');
    expect((query.mock.calls[1] as any[])[0]).toContain('override_permissions AS "overridePermissions"');
  });
  it('bankAccountsForEmployee: null when employee missing (404 upstream)', async () => {
    const { r, query } = repo([[]]);
    await expect(r.bankAccountsForEmployee(T, 'nope')).resolves.toBeNull();
    expect(query).toHaveBeenCalledTimes(1);
  });
  it('employedCentralIds: exact select', async () => {
    const { r, query } = repo([[{ betterAuthUserId: 'cu1' }]]);
    await expect(r.employedCentralIds(T, ['cu1', 'cu2'])).resolves.toEqual([{ betterAuthUserId: 'cu1' }]);
    expect((query.mock.calls[0] as any[])[1]).toEqual([T, ['cu1', 'cu2']]);
  });
});
