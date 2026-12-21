import { AuthService } from './auth.service';

const ACTOR = { id: '11111111-1111-4111-8111-111111111111', role: 'SUPERADMIN' };
const ME_ROW = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'op@example.com',
  name: 'Op',
  role: 'SUPERADMIN',
  status: 'ACTIVE',
  avatarKey: null,
  lastLoginAt: '2026-12-01 00:00:00.000',
};

function makeService(overrides: Record<string, unknown> = {}) {
  const audit = { record: jest.fn(async () => undefined) };
  const central = {
    getSession: jest.fn(async () => ({ user: { id: ACTOR.id } })),
    signOutCentral: jest.fn(async () => undefined),
    changeCentralPassword: jest.fn(async () => undefined),
    ...overrides,
  };
  const platformDb = {
    withPlatform: jest.fn(async (_ctx: unknown, fn: (tx: unknown) => unknown) =>
      fn({
        query: jest.fn(async (sql: string) => {
          if (sql.includes('FROM "PlatformUser" WHERE id = $1') && sql.includes('SELECT id, email')) return [ME_ROW];
          if (sql.includes('"avatarSet"')) return [{ avatarSet: false }];
          if (sql.includes('FROM "MediaAsset"')) return [{ objectKey: 'avatars/u-1.png', mimeType: 'image/png' }];
          if (sql.includes('UPDATE "PlatformUser" SET "avatarKey"')) return [{ ...ME_ROW, avatarKey: 'avatars/u-1.png' }];
          return [];
        }),
      }),
    ),
  };
  const service = new AuthService(audit as never, central as never, platformDb as never);
  return { service, audit, central, platformDb };
}

describe('AuthService (Better Auth only)', () => {
  it('me fills MFA state from the BA session flag, not a local column', async () => {
    const { service } = makeService();
    await expect(service.me(ACTOR.id, true, ACTOR)).resolves.toMatchObject({
      id: ACTOR.id,
      mfaEnabled: true,
      mfaRequired: true,
    });
    await expect(service.me(ACTOR.id, undefined, ACTOR)).resolves.toMatchObject({
      mfaEnabled: false,
    });
  });

  it('changePassword forwards to Better Auth and audits; same password rejected before BA', async () => {
    const { service, audit, central } = makeService();
    await expect(
      service.changePassword(ACTOR.id, { currentPassword: 'old-password-1', newPassword: 'new-password-2' } as never, 'cookie', 'console.example.com', ACTOR),
    ).resolves.toEqual({ success: true });
    expect(central.changeCentralPassword).toHaveBeenCalledWith('cookie', 'console.example.com', 'old-password-1', 'new-password-2');
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'auth.password.change' }));

    await expect(
      service.changePassword(ACTOR.id, { currentPassword: 'same-password', newPassword: 'same-password' } as never, 'cookie', 'console.example.com', ACTOR),
    ).rejects.toThrow('must be different');
    expect(central.changeCentralPassword).toHaveBeenCalledTimes(1);
  });

  it('logout signs the BA session out and audits; no session is still success', async () => {
    const { service, audit, central } = makeService();
    await expect(service.logout('cookie', 'console.example.com')).resolves.toEqual({ success: true });
    expect(central.signOutCentral).toHaveBeenCalledWith('cookie', 'console.example.com');
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'auth.logout', actorId: ACTOR.id }));

    const anon = makeService({ getSession: jest.fn(async () => null) });
    await expect(anon.service.logout(undefined, undefined)).resolves.toEqual({ success: true });
    expect(anon.central.signOutCentral).not.toHaveBeenCalled();
    expect(anon.audit.record).not.toHaveBeenCalled();
  });

  it('logout is best-effort when the auth service is unreachable', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { service } = makeService({ getSession: jest.fn(async () => { throw new Error('down'); }) });
    await expect(service.logout('cookie', 'console.example.com')).resolves.toEqual({ success: true });
    warn.mockRestore();
  });

  it('updateMe avatar writes through the SQL leg and returns /me shape', async () => {
    const { service } = makeService();
    await expect(service.updateMe(ACTOR.id, { avatarAssetId: 'asset-1' }, ACTOR)).resolves.toMatchObject({
      id: ACTOR.id,
      avatarKey: 'avatars/u-1.png',
      mfaEnabled: false,
    });
  });
});
