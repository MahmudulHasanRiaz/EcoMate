import { HttpException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import { createHash } from 'crypto';
import {
  AuthService,
  LOGIN_LOCKOUT_THRESHOLD,
  lockoutMinutesFor,
} from './auth.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

const prisma: any = {
  platformUser: {
    findUnique: jest.fn(),
    update: jest.fn(),
  },
  mediaAsset: {
    findUnique: jest.fn(),
  },
  platformRefreshToken: {
    create: jest.fn(),
    findUnique: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
  },
  $transaction: jest.fn(async (input: any) => Promise.all(input)),
};

const audit: any = { record: jest.fn().mockResolvedValue(undefined) };

const jwt = new JwtService({});
const service = withActor(new AuthService(jwt as any, audit as any, undefined, attachSqlFake(prisma, audit) as any));

const ORIGINAL_ENV = { ...process.env };

function hashToken(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function activeUser(overrides: Record<string, unknown> = {}) {
  return {
    id: SQL_FAKE_ACTOR.id,
    email: 'admin@ecomate.test',
    name: 'Platform Admin',
    role: 'BILLING',
    status: 'ACTIVE',
    passwordHash: '',
    failedLoginCount: 0,
    lockedUntil: null,
    mfaEnabledAt: null,
    mfaSecret: null,
    mfaRecoveryCodes: [],
    ...overrides,
  };
}

describe('AuthService', () => {
  beforeAll(() => {
    process.env.PLATFORM_JWT_SECRET = 'test-platform-access-secret';
    process.env.PLATFORM_JWT_REFRESH_SECRET = 'test-platform-refresh-secret';
    process.env.PLATFORM_JWT_EXPIRES_IN_SECONDS = '900';
    process.env.PLATFORM_JWT_REFRESH_EXPIRES_IN_SECONDS = '604800';
    process.env.PLATFORM_MFA_TOKEN_TTL_SECONDS = '300';
    process.env.PLATFORM_REFRESH_REUSE_GRACE_MS = '30000';
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.__sqlReset?.();
    prisma.platformUser.update.mockResolvedValue({});
    prisma.platformRefreshToken.create.mockResolvedValue({});
    prisma.platformRefreshToken.update.mockResolvedValue({});
    prisma.platformRefreshToken.updateMany.mockResolvedValue({ count: 1 });
  });

  describe('lockout schedule', () => {
    it('locks progressively: 5 min, doubling, capped at 240', () => {
      expect(lockoutMinutesFor(4)).toBe(0);
      expect(lockoutMinutesFor(5)).toBe(5);
      expect(lockoutMinutesFor(6)).toBe(10);
      expect(lockoutMinutesFor(7)).toBe(20);
      expect(lockoutMinutesFor(10)).toBe(160);
      expect(lockoutMinutesFor(11)).toBe(240);
      expect(lockoutMinutesFor(99)).toBe(240);
    });
  });

  describe('login', () => {
    it('logs in an active non-SUPERADMIN without MFA, audits success, resets the counter', async () => {
      const passwordHash = await bcrypt.hash('correct-password', 4);
      prisma.platformUser.findUnique.mockResolvedValue(
        activeUser({ passwordHash, failedLoginCount: 2 }),
      );

      const result = await service.login(
        { email: 'ADMIN@ecomate.test', password: 'correct-password' },
        { ip: '1.2.3.4', userAgent: 'spec' },
      );

      expect('accessToken' in result).toBe(true);
      const tokens = result as { accessToken: string; refreshToken: string };
      expect(tokens.accessToken).toBeDefined();
      expect(tokens.refreshToken).toBeDefined();
      expect(prisma.platformUser.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: SQL_FAKE_ACTOR.id },
          data: expect.objectContaining({
            failedLoginCount: 0,
            lockedUntil: null,
            lastLoginAt: expect.any(Date),
          }),
        }),
      );
      expect(prisma.platformRefreshToken.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            userId: SQL_FAKE_ACTOR.id,
            tokenHash: expect.any(String),
            familyId: expect.any(String),
          }),
        }),
      );
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          actorId: SQL_FAKE_ACTOR.id,
          action: 'auth.login.success',
        }),
      );
    });

    it('records device/IP/last-used on the refresh token at login', async () => {
      const passwordHash = await bcrypt.hash('correct-password', 4);
      prisma.platformUser.findUnique.mockResolvedValue(
        activeUser({ passwordHash }),
      );

      await service.login(
        { email: 'admin@ecomate.test', password: 'correct-password' },
        { ip: '203.0.113.9', userAgent: 'Mozilla/5.0 (X11; Linux)' },
      );

      expect(prisma.platformRefreshToken.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            userAgent: 'Mozilla/5.0 (X11; Linux)',
            ipAddress: '203.0.113.9',
            lastUsedAt: expect.any(Date),
          }),
        }),
      );
    });

    it('caps a long User-Agent at 512 chars on the token row', async () => {
      const passwordHash = await bcrypt.hash('correct-password', 4);
      prisma.platformUser.findUnique.mockResolvedValue(
        activeUser({ passwordHash }),
      );

      await service.login(
        { email: 'admin@ecomate.test', password: 'correct-password' },
        { ip: '203.0.113.9', userAgent: 'A'.repeat(600) },
      );

      const data = prisma.platformRefreshToken.create.mock.calls[0][0].data;
      expect(data.userAgent).toHaveLength(512);
    });

    it('returns an MFA challenge for an enrolled user instead of tokens', async () => {
      const passwordHash = await bcrypt.hash('correct-password', 4);
      prisma.platformUser.findUnique.mockResolvedValue(
        activeUser({ passwordHash, mfaEnabledAt: new Date() }),
      );

      const result = await service.login({
        email: 'admin@ecomate.test',
        password: 'correct-password',
      });

      expect(result).toMatchObject({
        mfaRequired: true,
        mfaSetupRequired: false,
      });
      expect((result as { mfaToken: string }).mfaToken).toBeDefined();
      expect(prisma.platformRefreshToken.create).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: 'auth.login.success' }),
      );
    });

    it('forces a SUPERADMIN without MFA into setup instead of logging in', async () => {
      const passwordHash = await bcrypt.hash('correct-password', 4);
      prisma.platformUser.findUnique.mockResolvedValue(
        activeUser({ passwordHash, role: 'SUPERADMIN' }),
      );

      const result = await service.login({
        email: 'admin@ecomate.test',
        password: 'correct-password',
      });

      expect(result).toMatchObject({
        mfaRequired: true,
        mfaSetupRequired: true,
      });
      expect(prisma.platformRefreshToken.create).not.toHaveBeenCalled();
    });

    it('rejects a wrong password, counts the failure and audits it', async () => {
      const passwordHash = await bcrypt.hash('correct-password', 4);
      prisma.platformUser.findUnique.mockResolvedValue(
        activeUser({ passwordHash, failedLoginCount: 1 }),
      );

      await expect(
        service.login({
          email: 'admin@ecomate.test',
          password: 'wrong-password',
        }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(
        prisma.platformUser.update.mock.calls.some(
          (c: any) => c[0].data.failedLoginCount === 2,
        ),
      ).toBe(true);
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          actorId: SQL_FAKE_ACTOR.id,
          action: 'auth.login.failed',
          after: expect.objectContaining({
            reason: 'bad_password',
            failedLoginCount: 2,
          }),
        }),
      );
    });

    it('locks the account at the threshold and refuses logins with 423', async () => {
      const passwordHash = await bcrypt.hash('correct-password', 4);
      prisma.platformUser.findUnique.mockResolvedValue(
        activeUser({
          passwordHash,
          failedLoginCount: LOGIN_LOCKOUT_THRESHOLD - 1,
        }),
      );

      await expect(
        service.login({
          email: 'admin@ecomate.test',
          password: 'wrong-password',
        }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      const data = prisma.platformUser.update.mock.calls.map((c: any) => c[0].data).find((d: any) => d.failedLoginCount !== undefined) ?? {};
      expect(data.failedLoginCount).toBe(LOGIN_LOCKOUT_THRESHOLD);
      data.lockedUntil = prisma.platformUser.update.mock.calls.map((c: any) => c[0].data.lockedUntil).find(Boolean) ?? data.lockedUntil;
      expect(new Date(data.lockedUntil).getTime()).toBeGreaterThan(Date.now());

      // Locked: even the correct password gets 423, without a bcrypt check
      // against the stored hash (no new audit of the password itself).
      prisma.platformUser.findUnique.mockResolvedValue(
        activeUser({
          passwordHash,
          failedLoginCount: LOGIN_LOCKOUT_THRESHOLD,
          lockedUntil: new Date(Date.now() + 60_000),
        }),
      );
      const err = await service
        .login({ email: 'admin@ecomate.test', password: 'correct-password' })
        .catch((e) => e);
      expect(err).toBeInstanceOf(HttpException);
      expect(err.status).toBe(423);
    });

    it('rejects an unknown email with 401 and audits it without an actor', async () => {
      prisma.platformUser.findUnique.mockResolvedValue(null);

      await expect(
        service.login({ email: 'ghost@ecomate.test', password: 'anything' }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          actorId: null,
          action: 'auth.login.failed',
          after: expect.objectContaining({ reason: 'unknown' }),
        }),
      );
    });

    it('rejects a disabled platform user', async () => {
      prisma.platformUser.findUnique.mockResolvedValue(
        activeUser({ status: 'DISABLED', passwordHash: 'irrelevant' }),
      );

      await expect(
        service.login({ email: 'admin@ecomate.test', password: 'anything' }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });

  describe('completeMfaLogin', () => {
    it('issues tokens, resets the counter and audits success', async () => {
      prisma.platformUser.findUnique.mockResolvedValue(
        activeUser({ failedLoginCount: 3, mfaEnabledAt: new Date() }),
      );

      const result = await service.completeMfaLogin(SQL_FAKE_ACTOR.id, {
        ip: '1.2.3.4',
      });

      expect(result.accessToken).toBeDefined();
      expect(result.refreshToken).toBeDefined();
      expect(prisma.platformUser.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            failedLoginCount: 0,
            lockedUntil: null,
          }),
        }),
      );
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          actorId: SQL_FAKE_ACTOR.id,
          action: 'auth.login.success',
        }),
      );
    });

    it('refuses a locked account', async () => {
      prisma.platformUser.findUnique.mockResolvedValue(
        activeUser({ lockedUntil: new Date(Date.now() + 60_000) }),
      );
      const err = await service
        .completeMfaLogin(SQL_FAKE_ACTOR.id)
        .catch((e) => e);
      expect(err.status ?? err.getStatus?.()).toBe(423);
    });
  });

  describe('mfa tokens', () => {
    it('mints and verifies a platform-mfa token, rejects other types', async () => {
      const passwordHash = await bcrypt.hash('correct-password', 4);
      prisma.platformUser.findUnique.mockResolvedValue(
        activeUser({ passwordHash, mfaEnabledAt: new Date() }),
      );
      const result = (await service.login({
        email: 'admin@ecomate.test',
        password: 'correct-password',
      })) as { mfaToken: string };
      await expect(service.verifyMfaToken(result.mfaToken)).resolves.toBe(
        SQL_FAKE_ACTOR.id,
      );
      await expect(service.verifyMfaToken('garbage')).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      // A session access token is not an MFA token.
      const access = await jwt.signAsync(
        { sub: SQL_FAKE_ACTOR.id, type: 'platform' },
        { secret: process.env.PLATFORM_JWT_SECRET, expiresIn: 60 },
      );
      await expect(service.verifyMfaToken(access)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });
  });

  describe('refresh', () => {
    function signedRefresh() {
      return jwt.signAsync(
        { sub: SQL_FAKE_ACTOR.id, jti: 'jti-1', type: 'platform-refresh' },
        { secret: process.env.PLATFORM_JWT_REFRESH_SECRET, expiresIn: 60 },
      );
    }

    it('rotates a valid refresh token, revokes the old row, keeps the family', async () => {
      const refreshToken = await signedRefresh();
      prisma.platformRefreshToken.findUnique.mockResolvedValue({
        id: 'row-1',
        userId: SQL_FAKE_ACTOR.id,
        familyId: 'family-1',
        tokenHash: hashToken(refreshToken),
        revokedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
        user: activeUser(),
      });
      prisma.platformUser.findUnique.mockResolvedValue(activeUser());

      const result = await service.refresh(refreshToken);

      expect(result.accessToken).toBeDefined();
      expect(result.refreshToken).not.toBe(refreshToken);
      expect(prisma.platformRefreshToken.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 'row-1' }),
          data: expect.objectContaining({ revokedAt: expect.anything() }),
        }),
      );
      expect(prisma.platformRefreshToken.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ familyId: 'family-1' }),
        }),
      );
    });

    it('carries device/IP to the rotated token and refreshes lastUsedAt', async () => {
      const refreshToken = await signedRefresh();
      prisma.platformRefreshToken.findUnique.mockResolvedValue({
        id: 'row-1',
        userId: SQL_FAKE_ACTOR.id,
        familyId: 'family-1',
        tokenHash: hashToken(refreshToken),
        revokedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
        userAgent: 'Mozilla/5.0 (Macintosh)',
        ipAddress: '203.0.113.7',
        user: activeUser(),
      });
      prisma.platformUser.findUnique.mockResolvedValue(activeUser());

      // No metadata on this refresh request: the family keeps its own.
      await service.refresh(refreshToken, {});

      expect(prisma.platformRefreshToken.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            familyId: 'family-1',
            userAgent: 'Mozilla/5.0 (Macintosh)',
            ipAddress: '203.0.113.7',
            lastUsedAt: expect.any(Date),
          }),
        }),
      );
    });

    it('updates device/IP on refresh when the request carries new ones', async () => {
      const refreshToken = await signedRefresh();
      prisma.platformRefreshToken.findUnique.mockResolvedValue({
        id: 'row-1',
        userId: SQL_FAKE_ACTOR.id,
        familyId: 'family-1',
        tokenHash: hashToken(refreshToken),
        revokedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
        userAgent: 'Mozilla/5.0 (Macintosh)',
        ipAddress: '203.0.113.7',
        user: activeUser(),
      });
      prisma.platformUser.findUnique.mockResolvedValue(activeUser());

      await service.refresh(refreshToken, {
        ip: '198.51.100.2',
        userAgent: 'curl/8.0',
      });

      expect(prisma.platformRefreshToken.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            userAgent: 'curl/8.0',
            ipAddress: '198.51.100.2',
          }),
        }),
      );
    });

    it('revokes the whole family when a long-revoked token is replayed', async () => {
      const refreshToken = await signedRefresh();
      prisma.platformRefreshToken.findUnique.mockResolvedValue({
        id: 'row-1',
        userId: SQL_FAKE_ACTOR.id,
        familyId: 'family-1',
        tokenHash: hashToken(refreshToken),
        revokedAt: new Date(Date.now() - 120_000),
        expiresAt: new Date(Date.now() + 60_000),
        user: activeUser(),
      });

      await expect(service.refresh(refreshToken)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(
        prisma.__sqlCalls.some(
          (c: any) => c.sql.includes('UPDATE "PlatformRefreshToken"') && c.params.includes('family-1'),
        ),
      ).toBe(true);
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          actorId: SQL_FAKE_ACTOR.id,
          action: 'auth.refresh.reuse',
          after: expect.objectContaining({ familyId: 'family-1' }),
        }),
      );
    });

    it('does NOT revoke the family for a replay inside the grace window', async () => {
      const refreshToken = await signedRefresh();
      prisma.platformRefreshToken.findUnique.mockResolvedValue({
        id: 'row-1',
        userId: SQL_FAKE_ACTOR.id,
        familyId: 'family-1',
        tokenHash: hashToken(refreshToken),
        revokedAt: new Date(Date.now() - 5_000),
        expiresAt: new Date(Date.now() + 60_000),
        user: activeUser(),
      });

      await expect(service.refresh(refreshToken)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(prisma.platformRefreshToken.updateMany).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: 'auth.refresh.reuse' }),
      );
    });

    it('rejects an unknown refresh token', async () => {
      const refreshToken = await signedRefresh();
      prisma.platformRefreshToken.findUnique.mockResolvedValue(null);
      await expect(service.refresh(refreshToken)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });
  });

  it('revokes a refresh token on logout', async () => {
    await service.logout('some-refresh-token');
    expect(
      prisma.__sqlCalls.some((c: any) => c.sql.includes('UPDATE "PlatformRefreshToken"')),
    ).toBe(true);
  });

  it('changes a password, revokes all sessions and audits it', async () => {
    const passwordHash = await bcrypt.hash('old-password-123', 4);
    prisma.platformUser.findUnique.mockResolvedValue(
      activeUser({ passwordHash }),
    );

    const result = await service.changePassword(SQL_FAKE_ACTOR.id, {
      currentPassword: 'old-password-123',
      newPassword: 'new-password-456',
    });

    expect(result).toEqual({ success: true });
    const data = prisma.platformUser.update.mock.calls[0][0].data;
    expect(await bcrypt.compare('new-password-456', data.passwordHash)).toBe(
      true,
    );
    expect(
      prisma.__sqlCalls.some(
        (c: any) => c.sql.includes('UPDATE "PlatformRefreshToken"') && c.params.includes(SQL_FAKE_ACTOR.id),
      ),
    ).toBe(true);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: SQL_FAKE_ACTOR.id,
        action: 'auth.password.change',
        entity: 'PlatformUser',
      }),
    );
  });

  it('rejects a wrong current password and a reused password', async () => {
    const passwordHash = await bcrypt.hash('old-password-123', 4);
    prisma.platformUser.findUnique.mockResolvedValue(
      activeUser({ passwordHash }),
    );

    await expect(
      service.changePassword(SQL_FAKE_ACTOR.id, {
        currentPassword: 'not-the-password',
        newPassword: 'new-password-456',
      }),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    await expect(
      service.changePassword(SQL_FAKE_ACTOR.id, {
        currentPassword: 'old-password-123',
        newPassword: 'old-password-123',
      }),
    ).rejects.toThrow('must be different');
  });

  it('me() reports MFA state and the SUPERADMIN requirement', async () => {
    prisma.platformUser.findUnique.mockResolvedValue({
      id: SQL_FAKE_ACTOR.id,
      email: 'admin@ecomate.test',
      name: 'Platform Admin',
      role: 'SUPERADMIN',
      status: 'ACTIVE',
      lastLoginAt: null,
      mfaEnabledAt: new Date(),
    });
    await expect(service.me(SQL_FAKE_ACTOR.id)).resolves.toMatchObject({
      mfaEnabled: true,
      mfaRequired: true,
    });

    prisma.platformUser.findUnique.mockResolvedValue({
      id: 'user-2',
      email: 'billing@ecomate.test',
      name: 'Billing',
      role: 'BILLING',
      status: 'ACTIVE',
      lastLoginAt: null,
      mfaEnabledAt: null,
    });
    await expect(service.me('user-2')).resolves.toMatchObject({
      mfaEnabled: false,
      mfaRequired: false,
    });
  });

  it('me() carries the avatar key (null when no custom photo)', async () => {
    prisma.platformUser.findUnique.mockResolvedValue({
      id: SQL_FAKE_ACTOR.id,
      email: 'admin@ecomate.test',
      name: 'Platform Admin',
      role: 'BILLING',
      status: 'ACTIVE',
      avatarKey: 'media/2026/11/uuid-photo.png',
      lastLoginAt: null,
      mfaEnabledAt: null,
    });
    await expect(service.me(SQL_FAKE_ACTOR.id)).resolves.toMatchObject({
      avatarKey: 'media/2026/11/uuid-photo.png',
    });

    prisma.platformUser.findUnique.mockResolvedValue({
      id: 'user-2',
      email: 'billing@ecomate.test',
      name: 'Billing',
      role: 'BILLING',
      status: 'ACTIVE',
      avatarKey: null,
      lastLoginAt: null,
      mfaEnabledAt: null,
    });
    await expect(service.me('user-2')).resolves.toMatchObject({
      avatarKey: null,
    });
  });

  describe('updateMe (avatar)', () => {
    const meRow = (avatarKey: string | null) => ({
      id: SQL_FAKE_ACTOR.id,
      email: 'admin@ecomate.test',
      name: 'Platform Admin',
      role: 'BILLING',
      status: 'ACTIVE',
      avatarKey,
      lastLoginAt: null,
      mfaEnabledAt: null,
    });

    it('sets the avatar from an image asset id, storing the object KEY', async () => {
      prisma.platformUser.findUnique
        .mockResolvedValueOnce({ id: SQL_FAKE_ACTOR.id, avatarKey: null })
        .mockResolvedValueOnce(meRow('media/2026/11/uuid-photo.png'));
      prisma.mediaAsset.findUnique.mockResolvedValue({
        objectKey: 'media/2026/11/uuid-photo.png',
        mimeType: 'image/png',
      });
      const result = await service.updateMe(SQL_FAKE_ACTOR.id, {
        avatarAssetId: 'asset-1',
      });
      expect(prisma.platformUser.update).toHaveBeenCalledWith({
        where: { id: SQL_FAKE_ACTOR.id },
        data: { avatarKey: 'media/2026/11/uuid-photo.png' },
      });
      expect(result.avatarKey).toBe('media/2026/11/uuid-photo.png');
      // Audit records key PRESENCE, never the key value (capability token).
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'auth.avatar.update',
          before: { avatarSet: false },
          after: { avatarSet: true },
        }),
      );
      expect(JSON.stringify(audit.record.mock.calls)).not.toContain(
        'media/2026/11/uuid-photo.png',
      );
    });

    it('removes the avatar with null', async () => {
      prisma.platformUser.findUnique
        .mockResolvedValueOnce({
          id: SQL_FAKE_ACTOR.id,
          avatarKey: 'media/2026/11/uuid-photo.png',
        })
        .mockResolvedValueOnce(meRow(null));
      const result = await service.updateMe(SQL_FAKE_ACTOR.id, { avatarAssetId: null });
      expect(prisma.platformUser.update).toHaveBeenCalledWith({
        where: { id: SQL_FAKE_ACTOR.id },
        data: { avatarKey: null },
      });
      expect(result.avatarKey).toBeNull();
      expect(prisma.mediaAsset.findUnique).not.toHaveBeenCalled();
    });

    it('is a no-op when avatarAssetId is omitted', async () => {
      prisma.platformUser.findUnique
        .mockResolvedValueOnce({ id: SQL_FAKE_ACTOR.id, avatarKey: null })
        .mockResolvedValueOnce(meRow(null));
      await service.updateMe(SQL_FAKE_ACTOR.id, {});
      expect(prisma.platformUser.update).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('404s for an unknown asset id', async () => {
      prisma.platformUser.findUnique.mockResolvedValueOnce({
        id: SQL_FAKE_ACTOR.id,
        avatarKey: null,
      });
      prisma.mediaAsset.findUnique.mockResolvedValue(null);
      await expect(
        service.updateMe(SQL_FAKE_ACTOR.id, { avatarAssetId: 'missing' }),
      ).rejects.toThrow('Media asset not found');
      expect(prisma.platformUser.update).not.toHaveBeenCalled();
    });

    it('400s for a non-image asset', async () => {
      prisma.platformUser.findUnique.mockResolvedValueOnce({
        id: SQL_FAKE_ACTOR.id,
        avatarKey: null,
      });
      prisma.mediaAsset.findUnique.mockResolvedValue({
        objectKey: 'media/2026/11/uuid-doc.pdf',
        mimeType: 'application/pdf',
      });
      await expect(
        service.updateMe(SQL_FAKE_ACTOR.id, { avatarAssetId: 'asset-1' }),
      ).rejects.toThrow('Avatar must be an image');
      expect(prisma.platformUser.update).not.toHaveBeenCalled();
    });

    it('401s for an unknown user', async () => {
      prisma.platformUser.findUnique.mockResolvedValueOnce(null);
      await expect(
        service.updateMe('ghost', { avatarAssetId: 'asset-1' }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });

  // Phase 4 central-ba mode: the service is constructed with a central
  // client mock (the module-level `service` has none — requireCentral()
  // throws without it, which is itself a covered behaviour).
  describe('central-ba mode', () => {
    const central: any = {
      getSession: jest.fn(),
      changeCentralPassword: jest.fn(),
      signOutCentral: jest.fn(),
    };
    const centralService = withActor(new AuthService(jwt as any, audit as any, central as any, attachSqlFake(prisma, audit) as any));

    beforeEach(() => {
      jest.clearAllMocks();
      prisma.__sqlReset?.();
      prisma.platformUser.update.mockResolvedValue({});
      prisma.platformRefreshToken.updateMany.mockResolvedValue({ count: 1 });
      central.getSession.mockResolvedValue({
        session: { id: 'sess-1', userId: SQL_FAKE_ACTOR.id },
        user: { id: SQL_FAKE_ACTOR.id, platformRole: 'SUPERADMIN' },
      });
      central.changeCentralPassword.mockResolvedValue(undefined);
      central.signOutCentral.mockResolvedValue(undefined);
    });

    it('me() takes twoFactorEnabled from the BA session over the local flag', async () => {
      prisma.platformUser.findUnique.mockReset();
      prisma.platformUser.findUnique.mockResolvedValue({
        id: SQL_FAKE_ACTOR.id,
        email: 'admin@ecomate.test',
        name: 'Platform Admin',
        role: 'SUPERADMIN',
        status: 'ACTIVE',
        lastLoginAt: null,
        mfaEnabledAt: null,
      });
      await expect(centralService.me(SQL_FAKE_ACTOR.id, true)).resolves.toMatchObject({
        mfaEnabled: true,
      });
      await expect(centralService.me(SQL_FAKE_ACTOR.id, false)).resolves.toMatchObject({
        mfaEnabled: false,
      });
    });

    it('changePasswordCentral changes BA first, then the local hash + revokes local tokens', async () => {
      prisma.platformUser.findUnique.mockResolvedValue(
        activeUser({ passwordHash: await bcrypt.hash('OldPass123', 4) }),
      );
      const result = await centralService.changePasswordCentral(
        SQL_FAKE_ACTOR.id,
        { currentPassword: 'OldPass123', newPassword: 'NewPass456' } as any,
        'better-auth.session_token=tok',
        'em.commercians.com',
      );
      expect(result).toEqual({ success: true });
      expect(central.changeCentralPassword).toHaveBeenCalledWith(
        'better-auth.session_token=tok',
        'em.commercians.com',
        'OldPass123',
        'NewPass456',
      );
      expect(prisma.__sqlCalls.some((c: any) => c.sql.includes('UPDATE "PlatformUser"'))).toBe(true);
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'auth.password.change' }),
      );
    });

    it('changePasswordCentral leaves the local row untouched when BA rejects the current password', async () => {
      prisma.platformUser.findUnique.mockResolvedValue(activeUser());
      central.changeCentralPassword.mockRejectedValueOnce(
        new UnauthorizedException('Invalid password'),
      );
      await expect(
        centralService.changePasswordCentral(
          SQL_FAKE_ACTOR.id,
          { currentPassword: 'Wrong', newPassword: 'NewPass456' } as any,
          'cookie',
          'em.commercians.com',
        ),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(prisma.__sqlCalls.some((c: any) => c.sql.includes('UPDATE "PlatformUser"'))).toBe(false);
    });

    it('logoutCentral signs out of BA and revokes local tokens, and still succeeds on BA outage', async () => {
      const result = await centralService.logoutCentral(
        'better-auth.session_token=tok',
        'em.commercians.com',
      );
      expect(result).toEqual({ success: true });
      expect(central.signOutCentral).toHaveBeenCalled();
      expect(
        prisma.__sqlCalls.some((c: any) => c.sql.includes('UPDATE "PlatformRefreshToken"')),
      ).toBe(true);

      central.getSession.mockRejectedValueOnce(new Error('auth down'));
      await expect(
        centralService.logoutCentral('cookie', 'em.commercians.com'),
      ).resolves.toEqual({ success: true });
    });

    it('throws a clear error when the central client is missing in central mode', async () => {
      prisma.platformUser.findUnique.mockResolvedValue(activeUser());
      await expect(
        service.changePasswordCentral(
          SQL_FAKE_ACTOR.id,
          { currentPassword: 'a', newPassword: 'b' } as any,
          'cookie',
          'h',
        ),
      ).rejects.toThrow(/central/i);
    });
  });
});
