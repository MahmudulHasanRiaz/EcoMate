import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
import { DATABASE_SERVICE } from '../database/database.module';
installTenantContext();
// Identity collapse (2026-12-07): the tenant backend is no longer an
// identity authority. register / login / adminLogin / refresh / logout /
// forgotPassword are DELETED (they lived on the central auth service
// since Phase 3) — this spec covers the remaining thin-profile surface:
// me / updateProfile / changePassword (central) / sendVerificationEmail /
// verifyEmail / computePermissionsForUser.
import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { AuthService } from './auth.service';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { CentralAuthClient } from './central-auth.client';
import { runWithTenant } from '../tenancy/tenant-context';

describe('AuthService (identity collapse)', () => {
  let service: AuthService;
  let prisma: any;
  let centralAuth: any;

  const mockUser = {
    id: 'user-id-1',
    email: 'test@example.com',
    firstName: 'John',
    lastName: 'Doe',
    username: 'johndoe',
    phoneNumber: '+8801712345678',
    emailVerified: false,
    status: 'active',
    createdAt: new Date('2025-01-01'),
    updatedAt: new Date('2025-01-01'),
    betterAuthUserId: 'central-1',
  };

  const buildModule = async (withCentral = true) => {
    centralAuth = {
      updateCentralUser: jest.fn().mockResolvedValue(undefined),
      changeCentralPassword: jest.fn().mockResolvedValue(undefined),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        ...(() => { const __p = attachSqlFake({
            userProfile: {
              findFirst: jest.fn(),
              update: jest.fn(),
            },
            employee: { findFirst: jest.fn() },
            userPermissionOverride: { findFirst: jest.fn() },
            verificationToken: {
              create: jest.fn(),
              findFirst: jest.fn(),
              update: jest.fn(),
            },
          }); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
        {
          provide: EmailService,
          useValue: {
            sendVerificationEmail: jest.fn().mockResolvedValue(undefined),
          },
        },
        ...(withCentral
          ? [{ provide: CentralAuthClient, useValue: centralAuth }]
          : []),
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
    prisma = module.get<PrismaService>(PrismaService);
  };

  beforeEach(async () => {
    await buildModule(true);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('legacy identity methods are deleted (no register/login/refresh/logout/forgotPassword)', () => {
    for (const m of [
      'register',
      'login',
      'adminLogin',
      'refresh',
      'logout',
      'forgotPassword',
      'verifyOtp',
      'resetPassword',
      'generateTokens',
    ]) {
      expect((service as any)[m]).toBeUndefined();
    }
  });

  describe('me', () => {
    it('returns the profile with the guard-resolved role (no stored role)', async () => {
      prisma.userProfile.findFirst.mockResolvedValue({
        ...mockUser,
        betterAuthUserId: 'central-1',
      });
      prisma.employee.findFirst.mockResolvedValue(null);

      const result = await service.me('user-id-1', 'admin');

      expect(JSON.stringify((prisma as any).__sqlCalls)).toContain('user-id-1');
      expect(result).not.toHaveProperty('password');
      expect(result).not.toHaveProperty('betterAuthUserId');
      expect(result.id).toBe('user-id-1');
      expect(result.role).toBe('admin');
      expect(result.isEmployee).toBe(false);
    });

    it('defaults the role to customer when the guard passes none', async () => {
      prisma.userProfile.findFirst.mockResolvedValue(mockUser);
      prisma.employee.findFirst.mockResolvedValue(null);

      const result = await service.me('user-id-1');
      expect(result.role).toBe('customer');
    });

    it('throws UnauthorizedException when the profile is missing', async () => {
      prisma.userProfile.findFirst.mockResolvedValue(null);
      await expect(service.me('nonexistent-id')).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('sets isEmployee true when an Employee record exists for the central id', async () => {
      prisma.userProfile.findFirst.mockResolvedValue(mockUser);
      prisma.employee.findFirst.mockResolvedValue({ id: 'emp-1' });

      const result = await service.me('user-id-1', 'employee');

      expect(prisma.employee.findFirst).toHaveBeenCalledWith({
        where: { betterAuthUserId: 'central-1' },
        select: { id: true },
      });
      expect(result.isEmployee).toBe(true);
    });

    it('skips the employee lookup when the profile has no central id', async () => {
      prisma.userProfile.findFirst.mockResolvedValue({
        ...mockUser,
        betterAuthUserId: null,
      });

      const result = await service.me('user-id-1');
      expect(result.isEmployee).toBe(false);
      expect(prisma.employee.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('updateProfile', () => {
    it('updates fields and syncs name/email to central', async () => {
      prisma.userProfile.findFirst
        .mockResolvedValueOnce(null) // email uniqueness check
        .mockResolvedValueOnce({ ...mockUser, betterAuthUserId: 'central-1' });
      prisma.userProfile.update.mockResolvedValue({
        ...mockUser,
        firstName: 'Jane',
        email: 'jane@example.com',
      });

      const result = await service.updateProfile('user-id-1', {
        firstName: 'Jane',
        email: 'jane@example.com',
      } as any);

      expect(result.firstName).toBe('Jane');
      expect(centralAuth.updateCentralUser).toHaveBeenCalledWith(
        'central-1',
        expect.objectContaining({
          name: 'Jane Doe',
          email: 'jane@example.com',
        }),
      );
    });

    it('throws ConflictException when the email belongs to another profile', async () => {
      prisma.userProfile.findFirst.mockResolvedValueOnce({ id: 'other-id' });

      await expect(
        service.updateProfile('user-id-1', { email: 'taken@example.com' } as any),
      ).rejects.toThrow(ConflictException);
    });

    it('throws BadRequestException for an un-normalizable phone', async () => {
      await expect(
        service.updateProfile('user-id-1', { phoneNumber: 'abc' } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws UnauthorizedException when the profile is missing', async () => {
      // No email in the dto → the email-uniqueness check is skipped, so
      // only the user lookup runs (one call, not two).
      prisma.userProfile.findFirst.mockResolvedValueOnce(null);

      await expect(
        service.updateProfile('user-id-1', { firstName: 'Jane' } as any),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('a central sync failure never fails the response (warn-and-swallow)', async () => {
      // No email in the dto → only the user lookup runs.
      prisma.userProfile.findFirst.mockResolvedValueOnce({
        ...mockUser,
        betterAuthUserId: 'central-1',
      });
      prisma.userProfile.update.mockResolvedValue({
        ...mockUser,
        firstName: 'Jane',
      });
      centralAuth.updateCentralUser.mockRejectedValue(new Error('central down'));

      const result = await service.updateProfile('user-id-1', {
        firstName: 'Jane',
      } as any);
      expect(result.firstName).toBe('Jane');
    });
  });

  describe('changePassword', () => {
    const dto = {
      currentPassword: 'oldPassword123',
      newPassword: 'newPassword456',
    };

    it('delegates to the central service and writes NOTHING locally (no bcrypt, no refresh-token purge)', async () => {
      prisma.userProfile.findFirst.mockResolvedValue(mockUser);

      const result = await service.changePassword('user-id-1', dto, {
        cookie: 'cookie-1',
        host: 'tenant1.faah.net',
      });

      expect(result).toEqual({ message: 'Password changed successfully' });
      expect(centralAuth.changeCentralPassword).toHaveBeenCalledWith(
        'cookie-1',
        'tenant1.faah.net',
        'oldPassword123',
        'newPassword456',
      );
      expect(prisma.userProfile.update).not.toHaveBeenCalled();
    });

    it('throws BadRequestException when the new password equals the current one', async () => {
      await expect(
        service.changePassword('user-id-1', {
          currentPassword: 'samepass',
          newPassword: 'samepass',
        }),
      ).rejects.toThrow('New password must be different from current password');
    });

    it('throws UnauthorizedException when the profile is missing', async () => {
      prisma.userProfile.findFirst.mockResolvedValue(null);
      await expect(service.changePassword('nonexistent-id', dto)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('fails closed with 503 when the central client is not configured', async () => {
      await buildModule(false);
      prisma.userProfile.findFirst.mockResolvedValue(mockUser);
      await expect(service.changePassword('user-id-1', dto)).rejects.toThrow(
        ServiceUnavailableException,
      );
    });
  });

  describe('sendVerificationEmail', () => {
    it('skips when the email is already verified', async () => {
      prisma.userProfile.findFirst.mockResolvedValue({
        emailVerified: true,
        email: 'test@example.com',
      });

      await service.sendVerificationEmail('user-id-1');
      expect(prisma.verificationToken.create).not.toHaveBeenCalled();
    });

    it('creates a hashed token and sends the email when unverified', async () => {
      prisma.userProfile.findFirst.mockResolvedValue({
        emailVerified: false,
        email: 'test@example.com',
      });
      prisma.verificationToken.create.mockResolvedValue({});

      await service.sendVerificationEmail('user-id-1');
      expect(prisma.verificationToken.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          email: 'test@example.com',
          type: 'EMAIL_VERIFICATION',
        }),
      });
    });
  });

  describe('verifyEmail', () => {
    it('throws BadRequestException for an unknown token', async () => {
      prisma.verificationToken.findFirst.mockResolvedValue(null);
      await expect(service.verifyEmail('000000')).rejects.toThrow(
        'Invalid or expired verification token',
      );
    });

    it('marks the profile verified, syncs central, and consumes the token', async () => {
      const matched = {
        id: 'vt-1',
        email: 'test@example.com',
        token: 'hashed',
      };
      prisma.verificationToken.findFirst.mockResolvedValue(matched);
      prisma.userProfile.update.mockResolvedValue({
        ...mockUser,
        emailVerified: true,
      });
      prisma.verificationToken.update.mockResolvedValue({});

      const result = await runWithTenant(
        { tenantId: 'tenant-1', slug: 'acme', canonicalHost: 't.faah.net' } as any,
        () => service.verifyEmail('123456'),
      );

      expect(result).toEqual({ message: 'Email verified successfully' });
      expect(prisma.userProfile.update).toHaveBeenCalledWith({
        where: expect.objectContaining({}),
        data: { emailVerified: true },
      });
      expect(centralAuth.updateCentralUser).toHaveBeenCalledWith('central-1', {
        emailVerified: true,
      });
      expect(prisma.verificationToken.update).toHaveBeenCalledWith({
        where: { id: 'vt-1' },
        data: { usedAt: expect.any(Date) },
      });
    });
  });

  describe('computePermissionsForUser', () => {
    it('delegates to the ONE loader with the guard-resolved role', async () => {
      prisma.userPermissionOverride.findFirst.mockResolvedValue({
        overridePermissions: ['view_orders'],
        deniedPermissions: [],
      });
      prisma.employee.findFirst.mockResolvedValue(null);
      prisma.userProfile.findFirst.mockResolvedValue(null);

      const perms = await service.computePermissionsForUser({
        role: 'employee',
        betterAuthUserId: 'central-1',
      });
      expect(perms).toEqual(['view_orders']);
      expect(JSON.stringify((prisma as any).__sqlCalls)).toContain('central-1');
    });
  });
});
