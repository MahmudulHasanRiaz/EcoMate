// Phase 3 central-auth cutover — CentralSessionAuthGuard.
// The CentralAuthClient is mocked (its own HTTP behaviour is covered by
// central-auth.client.spec.ts); the guard's decisions are covered here.
import {
  ForbiddenException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { CentralSessionAuthGuard } from './central-session-auth.guard';
import { CentralAuthClient } from '../../auth/central-auth.client';
import { PrismaService } from '../../prisma/prisma.service';
import { getAllPermissions } from '../permissions/registry';
import { getTenantContext, runWithTenant } from '../../tenancy/tenant-context';

describe('CentralSessionAuthGuard', () => {
  let guard: CentralSessionAuthGuard;
  let centralAuth: jest.Mocked<CentralAuthClient>;
  let prisma: any;
  let reflector: { getAllAndOverride: jest.Mock };

  const TENANT_ID = 'tenant-1';
  const CENTRAL_USER_ID = 'central-user-1';

  const sessionFor = (overrides: Record<string, unknown> = {}) => ({
    session: {
      id: 'sess-1',
      userId: CENTRAL_USER_ID,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      activeOrganizationId: null,
      impersonatedBy: null,
      ...((overrides.session as Record<string, unknown>) ?? {}),
    },
    user: {
      id: CENTRAL_USER_ID,
      email: 'owner@example.com',
      emailVerified: true,
      name: 'Owner One',
      role: 'user',
      ...(overrides.user as Record<string, unknown>),
    },
  });

  const makeContext = (opts: {
    cookie?: string;
    host?: string;
    isPublic?: boolean;
  } = {}) => {
    reflector.getAllAndOverride.mockReturnValue(!!opts.isPublic);
    const request: any = {
      headers: {
        ...(opts.cookie ? { cookie: opts.cookie } : {}),
        ...(opts.host ? { host: opts.host } : {}),
      },
    };
    const context = {
      getHandler: () => ({}),
      getClass: () => ({}),
      switchToHttp: () => ({ getRequest: () => request }),
    } as any;
    return { context, request };
  };

  const profileFor = (role: string, extra: Record<string, unknown> = {}) => ({
    id: `profile-${role}`,
    firstName: 'Test',
    lastName: 'User',
    username: `test-${role}`,
    email: 'owner@example.com',
    phoneNumber: '',
    password: '',
    role,
    status: 'active',
    lockoutUntil: null,
    betterAuthUserId: CENTRAL_USER_ID,
    ...extra,
  });

  beforeEach(() => {
    reflector = { getAllAndOverride: jest.fn(() => false) };
    centralAuth = {
      getSession: jest.fn(),
      listOrganizations: jest.fn(),
      getOrganizationMember: jest.fn().mockResolvedValue(null),
      resolveTenantIdForOrg: jest.fn(() => TENANT_ID),
    } as unknown as jest.Mocked<CentralAuthClient>;
    prisma = {
      userProfile: { findFirst: jest.fn(), create: jest.fn() },
      userSettings: { create: jest.fn() },
      customerProfile: {
        upsert: jest.fn().mockResolvedValue({ id: 'customer-profile-1' }),
      },
      // Identity collapse: overrides live on user_permission_overrides,
      // keyed by the central user id (tenant betterAuthUser row deleted).
      userPermissionOverride: { findFirst: jest.fn() },
      employee: { findFirst: jest.fn() },
    };
    prisma.userPermissionOverride.findFirst.mockResolvedValue({
      overridePermissions: [],
      deniedPermissions: [],
    });
    prisma.employee.findFirst.mockResolvedValue(null);
    guard = new CentralSessionAuthGuard(
      reflector as unknown as Reflector,
      prisma as unknown as PrismaService,
      centralAuth,
    );
  });

  const run = async (opts: {
    cookie?: string;
    host?: string;
    isPublic?: boolean;
    tenant?: Record<string, unknown>;
  } = {}) => {
    const { context, request } = makeContext(opts);
    const tenant = {
      tenantId: TENANT_ID,
      slug: 'acme',
      canonicalHost: 'tenant1.faah.net',
      ...(opts.tenant ?? {}),
    };
    const result = await runWithTenant(tenant as any, () =>
      guard.canActivate(context),
    );
    return { result, request };
  };

  const cookie = '__Secure-better-auth.session_token=tok-1';

  it('staff profile + org member → allowed, loader permissions, session attached', async () => {
    centralAuth.getSession.mockResolvedValue(sessionFor() as any);
    prisma.userProfile.findFirst.mockResolvedValue(profileFor('admin'));
    centralAuth.getOrganizationMember.mockResolvedValue('admin');

    const { result, request } = await run({ cookie });
    expect(result).toBe(true);
    expect(request.user.userId).toBe('profile-admin');
    expect(request.user.permissions).toEqual(getAllPermissions());
    expect(request.user.betterAuthSession).toBeDefined();
    expect(request.user.impersonated).toBe(false);
    expect(centralAuth.getOrganizationMember).toHaveBeenCalledWith(
      cookie,
      'tenant1.faah.net',
      TENANT_ID,
      CENTRAL_USER_ID,
    );
    expect(prisma.customerProfile.upsert).not.toHaveBeenCalled();
  });

  it.each([
    ['superadmin', 'owner'],
    ['admin', 'admin'],
    ['cashier', 'cashier'],
    ['packing_assistant', 'packing_assistant'],
    ['employee', 'employee'],
  ])('role matrix: %s staff member is allowed', async (role, orgRole) => {
    centralAuth.getSession.mockResolvedValue(sessionFor() as any);
    prisma.userProfile.findFirst.mockResolvedValue(profileFor(role));
    centralAuth.getOrganizationMember.mockResolvedValue(orgRole);

    const { result, request } = await run({ cookie });
    expect(result).toBe(true);
    expect(request.user.role).toBe(role);
  });

  it('customer profile → allowed without consuming membership result, CustomerProfile linked', async () => {
    centralAuth.getSession.mockResolvedValue(sessionFor() as any);
    prisma.userProfile.findFirst.mockResolvedValue(profileFor('customer'));

    const { result, request } = await run({ cookie });
    expect(result).toBe(true);
    expect(request.user.permissions).toEqual([]);
    expect(centralAuth.getOrganizationMember).toHaveBeenCalledWith(
      cookie,
      'tenant1.faah.net',
      TENANT_ID,
      CENTRAL_USER_ID,
    );
    expect(prisma.customerProfile.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          tenantId_betterAuthUserId: {
            tenantId: TENANT_ID,
            betterAuthUserId: CENTRAL_USER_ID,
          },
        },
      }),
    );
  });

  it('staff profile but NOT a member of the host org → 403', async () => {
    centralAuth.getSession.mockResolvedValue(sessionFor() as any);
    prisma.userProfile.findFirst.mockResolvedValue(profileFor('admin'));
    centralAuth.getOrganizationMember.mockResolvedValue(null);
    // Identity collapse: the profile stores no role, so the revoked-staff
    // signal is an Employee row (or moduleAccess marks) — a bare profile
    // with neither is a genuine customer, not a revoked staff member.
    prisma.employee.findFirst.mockResolvedValue({ id: 'emp-1' });

    try {
      await run({ cookie });
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as ForbiddenException).getResponse()).toEqual(
        expect.objectContaining({
          code: 'ORG_NOT_MEMBER',
          message: 'You are not a member of this organization',
        }),
      );
    }
    expect(prisma.customerProfile.upsert).not.toHaveBeenCalled();
  });

  it('no profile + host org in list → staff auto-create with the mapped role', async () => {
    centralAuth.getSession.mockResolvedValue(sessionFor() as any);
    prisma.userProfile.findFirst
      .mockResolvedValueOnce(null) // profile lookup
      .mockResolvedValueOnce(null); // username uniqueness loop
    centralAuth.listOrganizations.mockResolvedValue([
      { id: TENANT_ID, slug: 'acme' },
    ]);
    centralAuth.getOrganizationMember.mockResolvedValue('owner');
    prisma.userProfile.create.mockImplementation(async ({ data }: any) => ({
      id: 'profile-new',
      ...data,
      status: 'active',
      lockoutUntil: null,
    }));

    const { result, request } = await run({ cookie });
    expect(result).toBe(true);
    // Identity collapse: the profile stores NO role — the role lives in
    // org membership and is resolved on every request. The create only
    // links the central id.
    expect(prisma.userProfile.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          betterAuthUserId: CENTRAL_USER_ID,
          firstName: 'Owner',
          lastName: 'One',
        }),
      }),
    );
    expect(
      (prisma.userProfile.create as jest.Mock).mock.calls[0][0].data,
    ).not.toHaveProperty('role');
    expect(prisma.userSettings.create).toHaveBeenCalledWith({
      data: { userId: 'profile-new' },
    });
    // Staff auto-create does NOT create a CustomerProfile.
    expect(prisma.customerProfile.upsert).not.toHaveBeenCalled();
    expect(request.user.role).toBe('superadmin');
  });

  it('no profile + org list non-empty but host org absent → 403 (staff of another tenant)', async () => {
    centralAuth.getSession.mockResolvedValue(sessionFor() as any);
    prisma.userProfile.findFirst.mockResolvedValue(null);
    centralAuth.listOrganizations.mockResolvedValue([
      { id: 'other-tenant', slug: 'other' },
    ]);

    await expect(run({ cookie })).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.userProfile.create).not.toHaveBeenCalled();
  });

  it('no profile + empty org list → customer auto-create + CustomerProfile', async () => {
    centralAuth.getSession.mockResolvedValue(sessionFor() as any);
    prisma.userProfile.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);
    centralAuth.listOrganizations.mockResolvedValue([]);
    prisma.userProfile.create.mockImplementation(async ({ data }: any) => ({
      id: 'profile-new-customer',
      ...data,
      status: 'active',
      lockoutUntil: null,
    }));

    const { result, request } = await run({ cookie });
    expect(result).toBe(true);
    // Identity collapse: the profile stores NO role — a customer is
    // simply a profile with no org membership.
    expect(prisma.userProfile.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          betterAuthUserId: CENTRAL_USER_ID,
          firstName: 'Owner',
          lastName: 'One',
        }),
      }),
    );
    expect(
      (prisma.userProfile.create as jest.Mock).mock.calls[0][0].data,
    ).not.toHaveProperty('role');
    expect(prisma.customerProfile.upsert).toHaveBeenCalled();
    expect(request.user.role).toBe('customer');
  });

  it('no profile + unknown org role → 401 fail-closed', async () => {
    centralAuth.getSession.mockResolvedValue(sessionFor() as any);
    prisma.userProfile.findFirst.mockResolvedValue(null);
    centralAuth.listOrganizations.mockResolvedValue([
      { id: TENANT_ID, slug: 'acme' },
    ]);
    centralAuth.getOrganizationMember.mockResolvedValue('wizard');

    await expect(run({ cookie })).rejects.toBeInstanceOf(UnauthorizedException);
    expect(prisma.userProfile.create).not.toHaveBeenCalled();
  });

  it('impersonated session maps impersonatedBy → imp/impActor = CENTRAL USER ID (not email)', async () => {
    centralAuth.getSession.mockResolvedValue(
      sessionFor({ session: { impersonatedBy: 'central-admin-9' } }) as any,
    );
    prisma.userProfile.findFirst.mockResolvedValue(profileFor('superadmin'));
    centralAuth.getOrganizationMember.mockResolvedValue('owner');

    const { context, request } = makeContext({ cookie });
    await runWithTenant(
      { tenantId: TENANT_ID, slug: 'acme', canonicalHost: 'tenant1.faah.net' } as any,
      async () => {
        const result = await guard.canActivate(context);
        expect(result).toBe(true);
        expect(getTenantContext()?.impersonation).toEqual({
          impersonated: true,
          actor: 'central-admin-9',
        });
      },
    );
    expect(request.user.impersonated).toBe(true);
    expect(request.user.impersonationActor).toBe('central-admin-9');
  });

  it('activeOrganizationId is NOT a gate: active org A + member of host org B → allowed', async () => {
    centralAuth.getSession.mockResolvedValue(
      sessionFor({ session: { activeOrganizationId: 'other-org' } }) as any,
    );
    prisma.userProfile.findFirst.mockResolvedValue(profileFor('admin'));
    centralAuth.getOrganizationMember.mockResolvedValue('admin');

    const { result } = await run({ cookie });
    expect(result).toBe(true);
  });

  it('no session on a protected route → 401', async () => {
    centralAuth.getSession.mockResolvedValue(null);
    await expect(run({ cookie })).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('no session on a public route → passes without a user', async () => {
    centralAuth.getSession.mockResolvedValue(null);
    const { result, request } = await run({ isPublic: true });
    expect(result).toBe(true);
    expect(request.user).toBeUndefined();
  });

  it('auth-service outage fails CLOSED on protected routes (503), public routes pass', async () => {
    centralAuth.getSession.mockRejectedValue(
      new ServiceUnavailableException('Central auth service unavailable'),
    );
    await expect(run({ cookie })).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    const { result } = await run({ isPublic: true });
    expect(result).toBe(true);
  });

  it('loader error denies fail-closed (401)', async () => {
    centralAuth.getSession.mockResolvedValue(sessionFor() as any);
    prisma.userProfile.findFirst.mockResolvedValue(profileFor('admin'));
    centralAuth.getOrganizationMember.mockResolvedValue('admin');
    prisma.userPermissionOverride.findFirst.mockRejectedValue(new Error('db down'));

    await expect(run({ cookie })).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('inactive profile → 401', async () => {
    centralAuth.getSession.mockResolvedValue(sessionFor() as any);
    centralAuth.getOrganizationMember.mockResolvedValue('admin');

    prisma.userProfile.findFirst.mockResolvedValue(
      profileFor('admin', { status: 'suspended' }),
    );
    await expect(run({ cookie })).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('lockout is NOT enforced any more (identity collapse: no password, no failed-login tracking)', async () => {
    // The old lockoutUntil column is deleted with the password. A
    // profile carrying a stale lockout value (e.g. a hand-built mock)
    // must not 401 — the field no longer exists on the row.
    centralAuth.getSession.mockResolvedValue(sessionFor() as any);
    centralAuth.getOrganizationMember.mockResolvedValue('admin');

    prisma.userProfile.findFirst.mockResolvedValue(
      profileFor('admin', { lockoutUntil: new Date(Date.now() + 600_000) }),
    );
    const { result } = await run({ cookie });
    expect(result).toBe(true);
  });

  it('public route with a valid session still attaches the user', async () => {
    centralAuth.getSession.mockResolvedValue(sessionFor() as any);
    prisma.userProfile.findFirst.mockResolvedValue(profileFor('admin'));
    centralAuth.getOrganizationMember.mockResolvedValue('admin');

    const { result, request } = await run({ cookie, isPublic: true });
    expect(result).toBe(true);
    expect(request.user.userId).toBe('profile-admin');
  });
});
