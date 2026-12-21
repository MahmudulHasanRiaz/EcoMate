import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { UsersService } from './users.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

const ADMIN_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';

function makeAdmin(overrides: any = {}) {
  return {
    id: ADMIN_ID,
    email: 'admin@ecomate.test',
    name: 'Platform Admin',
    role: 'SUPERADMIN',
    status: 'ACTIVE',
    lastLoginAt: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

function makeService() {
  const admin = makeAdmin();
  const prisma: any = {
    platformUser: {
      findMany: jest.fn().mockResolvedValue([admin]),
      findUnique: jest.fn().mockResolvedValue(null),
      // The real calls use select: userSelect, which never returns the
      // password hash — the mocks mirror that.
      create: jest.fn().mockImplementation(async ({ data }: any) => {
        const safe = data;
        return {
          id: USER_ID,
          ...safe,
          lastLoginAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
      }),
      update: jest.fn().mockImplementation(async ({ data }: any) => {
        const safeAdmin = admin;
        return { ...safeAdmin, ...data };
      }),
      delete: jest.fn().mockResolvedValue(admin),
      count: jest.fn().mockResolvedValue(1),
    },
    platformUserInvite: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation(async ({ data }: any) => ({
        id: 'invite-1',
        ...data,
        usedAt: null,
        createdAt: new Date(),
      })),
      update: jest.fn().mockResolvedValue({}),
      delete: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
  };
  prisma.$transaction = jest.fn(async (input: any) =>
    typeof input === 'function' ? input(prisma) : Promise.all(input),
  );
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const mail = {
    sendInvite: jest.fn().mockResolvedValue({ delivered: true }),
  };
  const domainConfig = { adminUrl: () => 'https://saas.ecomate.test' };
  // Better Auth central client mock: no-ops by default; individual
  // tests override the methods they exercise.
  const central = {
    createCentralUser: jest.fn().mockResolvedValue({ id: USER_ID }),
    getCentralUserByEmail: jest
      .fn()
      .mockResolvedValue({ id: USER_ID, emailVerified: true }),
    updateCentralUser: jest.fn().mockResolvedValue({}),
    deleteCentralUser: jest.fn().mockResolvedValue({}),
    roleSync: jest.fn().mockResolvedValue({}),
    resetMfaCentral: jest.fn().mockResolvedValue({}),
    revokeAllSessions: jest.fn().mockResolvedValue({ revokedCount: 3 }),
    listCentralSessions: jest.fn().mockResolvedValue({
      data: [
        {
          id: 'sess-1',
          userAgent: 'Mozilla/5.0',
          ipAddress: '203.0.113.9',
          createdAt: new Date('2026-11-19T10:00:00Z'),
          lastUsedAt: new Date('2026-11-19T10:00:00Z'),
          expiresAt: new Date('2026-11-26T10:00:00Z'),
          revoked: false,
        },
      ],
    }),
    revokeCentralSession: jest.fn().mockResolvedValue({}),
  };
  return {
    prisma,
    audit,
    mail,
    admin,
    domainConfig,
    central,
    service: withActor(new UsersService(audit as any, mail as any, domainConfig as any, central as any, attachSqlFake(prisma, audit) as any)),
  };
}

describe('UsersService', () => {

  it('lists users with filters and page meta', async () => {
    const { service, prisma } = makeService();

    const result = await service.list({
      page: '2',
      limit: '10',
      role: 'BILLING',
      search: 'acme',
    });

    const listCall = prisma.__sqlCalls.find((c: any) => /FROM "PlatformUser"/.test(c.sql) && /LIMIT/.test(c.sql));
    expect(listCall.sql).toMatch(/role::text = \$\d+/);
    expect(listCall.sql).toMatch(/email ILIKE/);
    expect(listCall.params).toEqual(expect.arrayContaining(['BILLING', 10, 10]));
    expect(result.meta).toEqual({
      page: 2,
      limit: 10,
      total: 1,
      totalPages: 1,
    });
  });

  it('creates the Better Auth user first, normalized email, no local hash', async () => {
    const { service, prisma, audit, central } = makeService();

    const result = await service.create(
      {
        email: '  New@Ecomate.Test ',
        name: '  New User ',
        role: 'BILLING',
        password: 'a-very-long-password',
      } as any,
      ADMIN_ID,
    );

    const data = prisma.platformUser.create.mock.calls[0][0].data;
    expect(data.email).toBe('new@ecomate.test');
    expect(data.name).toBe('New User');
    expect(central.createCentralUser).toHaveBeenCalledWith(expect.objectContaining({ email: 'new@ecomate.test', password: 'a-very-long-password' }));
    expect(data).not.toHaveProperty('passwordHash');
    expect(result).not.toHaveProperty('passwordHash');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: ADMIN_ID,
        action: 'users.create',
        entity: 'PlatformUser',
      }),
    );
  });

  it('refuses to create a duplicate email', async () => {
    const { service, prisma, admin } = makeService();
    prisma.platformUser.findUnique.mockResolvedValue(admin);

    await expect(
      service.create(
        {
          email: 'admin@ecomate.test',
          name: 'Dup',
          role: 'SUPPORT',
          password: 'a-very-long-password',
        } as any,
        ADMIN_ID,
      ),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('updates name and role and audits before/after', async () => {
    const { service, prisma, audit, admin } = makeService();
    prisma.platformUser.findUnique.mockResolvedValue({
      ...admin,
      id: USER_ID,
      role: 'SUPPORT',
    });

    await service.update(
      USER_ID,
      { name: 'Renamed', role: 'BILLING' } as any,
      ADMIN_ID,
    );

    expect(prisma.platformUser.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: USER_ID },
        data: { name: 'Renamed', role: 'BILLING' },
      }),
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'users.update',
        before: expect.objectContaining({ role: 'SUPPORT' }),
        after: expect.objectContaining({ role: 'BILLING' }),
      }),
    );
  });

  it('refuses a self role change or self disable', async () => {
    const { service, prisma, admin } = makeService();
    prisma.platformUser.findUnique.mockResolvedValue(admin);

    await expect(
      service.update(ADMIN_ID, { role: 'BILLING' } as any, ADMIN_ID),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.update(ADMIN_ID, { status: 'DISABLED' } as any, ADMIN_ID),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses to demote the last active superadmin', async () => {
    const { service, prisma, admin } = makeService();
    prisma.platformUser.findUnique.mockResolvedValue({
      ...admin,
      id: USER_ID,
    });
    prisma.platformUser.count.mockResolvedValue(0);

    await expect(
      service.update(USER_ID, { role: 'BILLING' } as any, ADMIN_ID),
    ).rejects.toBeInstanceOf(ConflictException);
    const countCall = prisma.__sqlCalls.find((c: any) => /count\(\*\)/i.test(c.sql));
    expect(countCall.sql).toMatch(/SUPERADMIN/);
    expect(countCall.sql).toMatch(/ACTIVE/);
    expect(countCall.params).toContain(USER_ID);
  });

  it('refuses to delete an active account and to delete yourself', async () => {
    const { service, prisma, admin } = makeService();
    prisma.platformUser.findUnique.mockResolvedValue({
      ...admin,
      id: USER_ID,
    });

    await expect(service.remove(USER_ID, ADMIN_ID)).rejects.toBeInstanceOf(
      ConflictException,
    );
    prisma.platformUser.findUnique.mockResolvedValue(admin);
    await expect(service.remove(ADMIN_ID, ADMIN_ID)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('deletes a disabled account and audits it', async () => {
    const { service, prisma, audit, admin } = makeService();
    prisma.platformUser.findUnique.mockResolvedValue({
      ...admin,
      id: USER_ID,
      status: 'DISABLED',
    });

    const result = await service.remove(USER_ID, ADMIN_ID);

    expect(prisma.platformUser.delete).toHaveBeenCalledWith({
      where: { id: USER_ID },
    });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'users.delete', entityId: USER_ID }),
    );
    expect(result).toEqual({ success: true });
  });

  it('resets a password, revokes sessions and returns the temp password once', async () => {
    const { service, prisma, audit, admin, central } = makeService();
    prisma.platformUser.findUnique.mockResolvedValue({
      ...admin,
      id: USER_ID,
    });

    const result = await service.resetPassword(USER_ID, ADMIN_ID);

    expect(typeof result.temporaryPassword).toBe('string');
    expect(result.temporaryPassword.length).toBe(16);
    expect(central.updateCentralUser).toHaveBeenCalledWith(USER_ID, { password: result.temporaryPassword });
    expect(central.revokeAllSessions).toHaveBeenCalledWith(USER_ID);
    const auditCall = audit.record.mock.calls[0][0];
    expect(auditCall.action).toBe('users.password.reset');
    expect(JSON.stringify(auditCall)).not.toContain(
      result.temporaryPassword,
    );
    prisma.platformUser.findUnique.mockResolvedValue(admin);
    await expect(
      service.resetPassword(ADMIN_ID, ADMIN_ID),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('resets MFA for another user and audits it; refuses self-reset', async () => {
    const { service, prisma, audit, admin, central } = makeService();
    prisma.platformUser.findUnique.mockResolvedValue({
      ...admin,
      id: USER_ID,
    });

    const result = await service.resetMfa(USER_ID, ADMIN_ID);

    expect(result).toEqual({ success: true });
    expect(central.resetMfaCentral).toHaveBeenCalledWith(USER_ID);
    expect(central.revokeAllSessions).toHaveBeenCalledWith(USER_ID);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'users.mfa.reset', entityId: USER_ID }));
    prisma.platformUser.findUnique.mockResolvedValue(admin);
    await expect(
      service.resetMfa(ADMIN_ID, ADMIN_ID),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses an MFA reset for a missing user', async () => {
    const { service, prisma } = makeService();
    prisma.platformUser.findUnique.mockResolvedValue(null);
    await expect(service.resetMfa(USER_ID, ADMIN_ID)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });


  it('refuses a session list for a missing user', async () => {
    const { service, prisma } = makeService();
    prisma.platformUser.findUnique.mockResolvedValue(null);
    await expect(service.listSessions(USER_ID)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });



  it('resets MFA for another user with a reason, audits it, never returns a secret', async () => {
    const { service, prisma, audit, admin, central } = makeService();
    prisma.platformUser.findUnique.mockResolvedValue({
      ...admin,
      id: USER_ID,
    });

    const result = await service.resetMfa(USER_ID, ADMIN_ID, {
      reason: 'Lost authenticator device',
    });

    expect(result).toEqual({ success: true });
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(central.resetMfaCentral).toHaveBeenCalledWith(USER_ID);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'users.mfa.reset', entityId: USER_ID, after: { sessionsRevoked: true, reason: 'Lost authenticator device' } }));
  });

  it('refuses an MFA self-reset with 400 and a missing user with 404', async () => {
    const { service, prisma, admin } = makeService();
    prisma.platformUser.findUnique.mockResolvedValue(admin);
    await expect(
      service.resetMfa(ADMIN_ID, ADMIN_ID, {}),
    ).rejects.toBeInstanceOf(BadRequestException);

    prisma.platformUser.findUnique.mockResolvedValue(null);
    await expect(
      service.resetMfa(USER_ID, ADMIN_ID, {}),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('unified MFA reset clears the Better Auth TOTP and revokes sessions', async () => {
    const { service, prisma, audit, admin, central } = makeService();
    prisma.platformUser.findUnique.mockResolvedValue({
      ...admin,
      id: USER_ID,
    });

    const result = await service.resetMfa(USER_ID, ADMIN_ID, {
      reason: 'Lost device',
    });

    expect(result).toEqual({ success: true });
    expect(central.resetMfaCentral).toHaveBeenCalledWith(USER_ID);
    expect(central.revokeAllSessions).toHaveBeenCalledWith(USER_ID);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'users.mfa.reset' }));
  });

  it('create writes the Better Auth user first and keeps the central id', async () => {
    const { service, prisma, audit, central } = makeService();

    const result = await service.create(
      {
        email: 'central@ecomate.test',
        name: 'Central User',
        role: 'BILLING',
        password: 'temp-password-123',
      } as any,
      ADMIN_ID,
    );

    expect(central.createCentralUser).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'central@ecomate.test' }),
    );
    expect(central.roleSync).toHaveBeenCalledWith(USER_ID, 'BILLING');
    expect(prisma.platformUser.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ id: USER_ID }),
      }),
    );
    expect(result.id).toBe(USER_ID);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'users.create',
        entityId: USER_ID,
      }),
    );
  });

  it('a role change role-syncs, and a role-sync failure 500s + audits', async () => {
    const { service, prisma, central, admin, audit } = makeService();
    prisma.platformUser.findUnique.mockResolvedValue({
      ...admin,
      id: USER_ID,
      role: 'SUPPORT',
    });
    central.roleSync.mockRejectedValueOnce(
      new Error('central unavailable'),
    );

    // The local row is updated FIRST and the sync runs after it, so a
    // sync failure leaves the local row at the new role — the 500 +
    // `users.role-sync.failed` audit tells the operator to re-apply
    // the change (which retries the sync). This is the implemented
    // order; see BUILD-SUMMARY.
    await expect(
      service.update(USER_ID, { role: 'BILLING' } as any, ADMIN_ID),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
    expect(prisma.platformUser.update).toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'users.role-sync.failed' }),
    );
  });

  it('remove deletes the Better Auth user first', async () => {
    const { service, prisma, central, admin } = makeService();
    prisma.platformUser.findUnique.mockResolvedValue({
      ...admin,
      id: USER_ID,
      status: 'DISABLED',
    });

    await service.remove(USER_ID, ADMIN_ID);

    expect(central.deleteCentralUser).toHaveBeenCalledWith(USER_ID);
    expect(prisma.platformUser.delete).toHaveBeenCalledWith({
      where: { id: USER_ID },
    });
  });

  it('listSessions returns BA sessions with no tokenCount', async () => {
    const { service, prisma, central, admin } = makeService();
    prisma.platformUser.findUnique.mockResolvedValue({
      ...admin,
      id: USER_ID,
    });

    const result = await service.listSessions(USER_ID);

    expect(central.listCentralSessions).toHaveBeenCalledWith(USER_ID);
    expect(result.data).toHaveLength(1);
    expect(result.data[0]).toEqual(
      expect.objectContaining({ id: 'sess-1', revoked: false }),
    );
    expect(result.data[0]).not.toHaveProperty('tokenCount');
  });

  it('revokeSession calls the central route and audits the Session entity', async () => {
    const { service, prisma, central, audit, admin } = makeService();
    prisma.platformUser.findUnique.mockResolvedValue({
      ...admin,
      id: USER_ID,
    });

    const result = await service.revokeSession(USER_ID, 'sess-1', ADMIN_ID);

    expect(result).toEqual({ success: true, revokedCount: 1 });
    expect(central.revokeCentralSession).toHaveBeenCalledWith(
      USER_ID,
      'sess-1',
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'users.session.revoke',
        entity: 'Session',
        entityId: 'sess-1',
      }),
    );
  });

  it('invites a user, replaces a pending invite and emails the accept link', async () => {
    const { service, prisma, mail, audit } = makeService();

    const result = await service.invite(
      { email: 'Invite@Ecomate.Test', name: 'Invited', role: 'SUPPORT' } as any,
      ADMIN_ID,
    );

    expect(prisma.platformUserInvite.deleteMany).toHaveBeenCalledWith({
      where: { email: 'invite@ecomate.test', usedAt: null },
    });
    const created = prisma.platformUserInvite.create.mock.calls[0][0].data;
    expect(created.email).toBe('invite@ecomate.test');
    expect(created.tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(created.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(mail.sendInvite).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'invite@ecomate.test',
        role: 'SUPPORT',
        acceptUrl: expect.stringMatching(
          /^https:\/\/saas\.ecomate\.test\/accept-invite\?token=[a-f0-9]{64}$/,
        ),
      }),
    );
    // The emailed token hashes to the stored hash.
    const emailed = mail.sendInvite.mock.calls[0][0].acceptUrl as string;
    const rawToken = emailed.split('token=')[1];
    expect(createHash('sha256').update(rawToken).digest('hex')).toBe(
      created.tokenHash,
    );
    expect(result.delivered).toBe(true);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'users.invite' }),
    );
  });

  it('refuses to invite an existing user', async () => {
    const { service, prisma, admin } = makeService();
    prisma.platformUser.findUnique.mockResolvedValue(admin);

    await expect(
      service.invite(
        { email: 'admin@ecomate.test', name: 'X', role: 'SUPPORT' } as any,
        ADMIN_ID,
      ),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('keeps the invite and returns the accept link when the send fails', async () => {
    const { service, prisma, mail, audit } = makeService();
    prisma.platformUser.findUnique.mockResolvedValue(null);
    mail.sendInvite.mockRejectedValue(new Error('SMTP down'));

    const result = await service.invite(
      { email: 'new@ecomate.test', name: 'X', role: 'SUPPORT' } as any,
      ADMIN_ID,
    );

    // The invite is NOT deleted and the call does NOT throw (F5): the
    // operator gets the link to share manually until SMTP is configured.
    expect(prisma.platformUserInvite.delete).not.toHaveBeenCalled();
    expect(result.delivered).toBe(false);
    expect(result.acceptUrl).toMatch(
      /^https:\/\/saas\.ecomate\.test\/accept-invite\?token=[a-f0-9]{64}$/,
    );
    expect(result.deliveryError).toBe('SMTP down');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'users.invite',
        after: expect.objectContaining({ email: 'new@ecomate.test' }),
      }),
    );
  });

  it('accepts an invite, creates the user and marks the invite used', async () => {
    const { service, prisma, audit, central } = makeService();
    const inviteRow = {
      id: 'invite-1',
      email: 'invited@ecomate.test',
      name: 'Invited',
      role: 'BILLING',
      tokenHash: createHash('sha256').update('raw-token').digest('hex'),
      expiresAt: new Date(Date.now() + 3600_000),
      usedAt: null,
    };
    prisma.platformUserInvite.findUnique.mockResolvedValue(inviteRow);
    prisma.platformUserInvite.findMany.mockResolvedValue([inviteRow]);

    const result = await service.acceptInvite({
      token: 'raw-token',
      password: 'a-very-long-password',
    } as any);

    expect(result).toEqual({ success: true });
    const created = prisma.platformUser.create.mock.calls[0][0].data;
    expect(created.email).toBe('invited@ecomate.test');
    expect(created.role).toBe('BILLING');
    expect(central.createCentralUser).toHaveBeenCalledWith(expect.objectContaining({ email: 'invited@ecomate.test', password: 'a-very-long-password' }));
    expect(created).not.toHaveProperty('passwordHash');
    expect(prisma.platformUserInvite.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ usedAt: expect.any(Date) }),
      }),
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'users.invite.accept' }),
    );
  });

  it('rejects missing, used and expired invites with one message', async () => {
    const { service, prisma } = makeService();

    prisma.platformUserInvite.findUnique.mockResolvedValue(null);
    await expect(
      service.acceptInvite({ token: 'nope', password: 'x'.repeat(12) } as any),
    ).rejects.toThrow('Invalid or expired invite');

    prisma.platformUserInvite.findUnique.mockResolvedValue({
      usedAt: new Date(),
      expiresAt: new Date(Date.now() + 3600_000),
    });
    await expect(
      service.acceptInvite({ token: 'used', password: 'x'.repeat(12) } as any),
    ).rejects.toThrow('Invalid or expired invite');

    prisma.platformUserInvite.findUnique.mockResolvedValue({
      usedAt: null,
      expiresAt: new Date(Date.now() - 1000),
    });
    await expect(
      service.acceptInvite({
        token: 'old',
        password: 'x'.repeat(12),
      } as any),
    ).rejects.toThrow('Invalid or expired invite');
  });

  it('lists pending invites and revokes one', async () => {
    const { service, prisma, audit } = makeService();
    prisma.platformUserInvite.findMany.mockResolvedValue([
      { id: 'invite-1', email: 'a@test.com' },
    ]);

    const listed = await service.listInvites();
    expect(listed.data).toHaveLength(1);
    const inviteSql = prisma.__sqlCalls.map((c: any) => c.sql).join('\n');
    expect(inviteSql).toMatch(/"usedAt" IS NULL/);
    expect(inviteSql).toMatch(/"expiresAt" > \$1/);

    prisma.platformUserInvite.findUnique.mockResolvedValue({
      id: 'invite-1',
      email: 'a@test.com',
      role: 'SUPPORT',
    });
    const revoked = await service.revokeInvite('invite-1', ADMIN_ID);
    expect(revoked).toEqual({ success: true });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'users.invite.revoke' }),
    );

    prisma.platformUserInvite.findUnique.mockResolvedValue(null);
    await expect(
      service.revokeInvite('missing', ADMIN_ID),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('returns the role matrix', () => {
    const { service } = makeService();

    const { roles } = service.getRoles();

    expect(roles.map((r: any) => r.role)).toEqual([
      'SUPERADMIN',
      'BILLING',
      'SUPPORT',
      'READONLY',
    ]);
    const readonly = roles.find((r: any) => r.role === 'READONLY');
    expect(
      readonly.capabilities.every((c: any) => c.access === 'none'),
    ).toBe(true);
  });
});
