// Identity collapse (2026-12-07): the tenant DB stores no password and
// no role. Role comes from central org membership (read back via the
// bulk/single internal calls) and is an INPUT to create/update. Passwords
// live on the central user only — no bcrypt, no tenant BA rows, no
// refresh-token purge anywhere in this service.
import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { UsersService } from './users.service';
import { PrismaService } from '../prisma/prisma.service';
import { CentralAuthClient } from '../auth/central-auth.client';
import { FeatureFlagsService } from '@ecomate/feature-flags';

describe('UsersService (identity collapse)', () => {
  let service: UsersService;
  let prisma: any;
  let centralAuth: any;

  const mockUser = {
    id: 'user-id-1',
    firstName: 'John',
    lastName: 'Doe',
    username: 'johndoe',
    email: 'john@example.com',
    phoneNumber: '+8801712345678',
    status: 'active',
    betterAuthUserId: 'central-1',
    moduleAccess: [],
    createdAt: new Date('2025-01-01'),
    updatedAt: new Date('2025-01-01'),
  };

  const memberList = (
    members: Array<{ userId: string; role: string }>,
  ) => members;

  beforeEach(async () => {
    centralAuth = {
      createCentralUser: jest.fn().mockResolvedValue({ id: 'central-1' }),
      updateCentralUser: jest.fn().mockResolvedValue(undefined),
      deleteCentralUser: jest.fn().mockResolvedValue(undefined),
      getCentralUserById: jest.fn(),
      getCentralUserByEmail: jest.fn(),
      searchCentralUsers: jest.fn(),
      getMemberRoleInternal: jest.fn().mockResolvedValue(null),
      listOrganizationMembersInternal: jest.fn().mockResolvedValue([]),
      resolveTenantIdForOrg: jest.fn(() => 'tenant-1'),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UsersService,
        {
          provide: PrismaService,
          useValue: {
            $transaction: jest
              .fn()
              .mockImplementation(async (cb: any) => cb(prisma)),
            userProfile: {
              findMany: jest.fn(),
              findFirst: jest.fn(),
              create: jest.fn(),
              update: jest.fn(),
              delete: jest.fn(),
              deleteMany: jest.fn(),
              count: jest.fn(),
            },
            userSettings: {
              create: jest.fn(),
              upsert: jest.fn(),
              findFirst: jest.fn(),
            },
            posSession: { count: jest.fn().mockResolvedValue(0) },
            packingLock: {
              deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
            },
            orderEditLock: {
              deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
            },
            order: {
              updateMany: jest.fn().mockResolvedValue({ count: 0 }),
            },
          },
        },
        { provide: CentralAuthClient, useValue: centralAuth },
        {
          provide: FeatureFlagsService,
          useValue: { canUse: jest.fn(() => false) },
        },
      ],
    }).compile();

    service = module.get<UsersService>(UsersService);
    prisma = module.get<PrismaService>(PrismaService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('findAll', () => {
    it('returns paginated users with roles from the bulk membership call', async () => {
      centralAuth.listOrganizationMembersInternal.mockResolvedValue(
        memberList([{ userId: 'central-1', role: 'admin' }]),
      );
      prisma.userProfile.findMany.mockResolvedValue([mockUser]);
      prisma.userProfile.count.mockResolvedValue(1);

      const result = await service.findAll({ page: 1, perPage: 10 });

      expect(result.data).toHaveLength(1);
      expect(result.data[0]).not.toHaveProperty('betterAuthUserId');
      expect(result.data[0].role).toBe('admin');
      expect(result.meta).toEqual({
        total: 1,
        page: 1,
        perPage: 10,
        totalPages: 1,
      });
    });

    it('non-members read as customer', async () => {
      prisma.userProfile.findMany.mockResolvedValue([mockUser]);
      prisma.userProfile.count.mockResolvedValue(1);

      const result = await service.findAll({ page: 1, perPage: 10 });
      expect(result.data[0].role).toBe('customer');
    });

    it('filters by search term across name, username, and email', async () => {
      prisma.userProfile.findMany.mockResolvedValue([]);
      prisma.userProfile.count.mockResolvedValue(0);

      await service.findAll({ search: 'john', page: 1, perPage: 10 });

      expect(prisma.userProfile.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            OR: [
              { firstName: { contains: 'john', mode: 'insensitive' } },
              { lastName: { contains: 'john', mode: 'insensitive' } },
              { username: { contains: 'john', mode: 'insensitive' } },
              { email: { contains: 'john', mode: 'insensitive' } },
            ],
          },
        }),
      );
    });

    it('role=customer filters by membership exclusion (notIn member ids)', async () => {
      centralAuth.listOrganizationMembersInternal.mockResolvedValue(
        memberList([{ userId: 'central-9', role: 'admin' }]),
      );
      prisma.userProfile.findMany.mockResolvedValue([]);
      prisma.userProfile.count.mockResolvedValue(0);

      await service.findAll({ status: 'active', role: 'customer' });

      expect(prisma.userProfile.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: 'active',
            betterAuthUserId: { notIn: ['central-9'] },
          }),
        }),
      );
    });

    it('role=admin filters by the admin member ids', async () => {
      centralAuth.listOrganizationMembersInternal.mockResolvedValue(
        memberList([
          { userId: 'central-1', role: 'admin' },
          { userId: 'central-2', role: 'employee' },
        ]),
      );
      prisma.userProfile.findMany.mockResolvedValue([]);
      prisma.userProfile.count.mockResolvedValue(0);

      await service.findAll({ role: 'admin' });

      expect(prisma.userProfile.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            betterAuthUserId: { in: ['central-1'] },
          }),
        }),
      );
    });

    it('role=all_except_customer filters by all member ids', async () => {
      centralAuth.listOrganizationMembersInternal.mockResolvedValue(
        memberList([
          { userId: 'central-1', role: 'admin' },
          { userId: 'central-2', role: 'employee' },
        ]),
      );
      prisma.userProfile.findMany.mockResolvedValue([]);
      prisma.userProfile.count.mockResolvedValue(0);

      await service.findAll({ role: 'all_except_customer' });

      expect(prisma.userProfile.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            betterAuthUserId: { in: ['central-1', 'central-2'] },
          }),
        }),
      );
    });

    it('sort=role falls back to createdAt (role is no longer a column)', async () => {
      prisma.userProfile.findMany.mockResolvedValue([]);
      prisma.userProfile.count.mockResolvedValue(0);

      await service.findAll({ sort: 'role', order: 'asc' });

      expect(prisma.userProfile.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: { createdAt: 'asc' } }),
      );
    });
  });

  describe('findByEmail / findOne', () => {
    it('findOne resolves the role from membership', async () => {
      prisma.userProfile.findFirst.mockResolvedValue(mockUser);
      centralAuth.getMemberRoleInternal.mockResolvedValue('owner');

      const result = await service.findOne('user-id-1');
      expect(result.role).toBe('superadmin');
      expect(result).not.toHaveProperty('betterAuthUserId');
      expect(centralAuth.getMemberRoleInternal).toHaveBeenCalledWith(
        'tenant-1',
        'central-1',
      );
    });

    it('findOne reads a non-member as customer', async () => {
      prisma.userProfile.findFirst.mockResolvedValue(mockUser);
      centralAuth.getMemberRoleInternal.mockResolvedValue(null);

      const result = await service.findOne('user-id-1');
      expect(result.role).toBe('customer');
    });

    it('findOne throws 404 when missing', async () => {
      prisma.userProfile.findFirst.mockResolvedValue(null);
      await expect(service.findOne('nope')).rejects.toThrow(NotFoundException);
    });

    it('findByEmail throws 404 when missing', async () => {
      prisma.userProfile.findFirst.mockResolvedValue(null);
      await expect(service.findByEmail('nobody@example.com')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('create', () => {
    const createDto: any = {
      firstName: 'John',
      lastName: 'Doe',
      username: 'johndoe',
      email: 'john@example.com',
      phoneNumber: '+8801712345678',
      password: 'securepassword',
      role: 'admin',
    };

    it('creates the central user first, then the linked profile (no password stored)', async () => {
      prisma.userProfile.findFirst.mockResolvedValue(null);
      prisma.userProfile.create.mockResolvedValue({ ...mockUser, id: 'user-id-1' });
      prisma.userSettings.create.mockResolvedValue({});

      const result = await service.create(createDto);

      expect(centralAuth.createCentralUser).toHaveBeenCalledWith(
        expect.objectContaining({
          email: 'john@example.com',
          name: 'John Doe',
          password: 'securepassword',
          organizationId: 'tenant-1',
          orgRole: 'admin',
        }),
      );
      const createData = prisma.userProfile.create.mock.calls[0][0].data;
      expect(createData).not.toHaveProperty('password');
      expect(createData).not.toHaveProperty('role');
      expect(createData.betterAuthUserId).toBe('central-1');
      expect(result.role).toBe('admin');
    });

    it('a customer create grants no membership (orgRole null)', async () => {
      prisma.userProfile.findFirst.mockResolvedValue(null);
      prisma.userProfile.create.mockResolvedValue({ ...mockUser });
      prisma.userSettings.create.mockResolvedValue({});

      await service.create({ ...createDto, role: 'customer' });

      expect(centralAuth.createCentralUser).toHaveBeenCalledWith(
        expect.not.objectContaining({ organizationId: expect.anything() }),
      );
    });

    it('throws ConflictException when email/username exists', async () => {
      prisma.userProfile.findFirst.mockResolvedValue(mockUser);
      await expect(service.create(createDto)).rejects.toThrow(ConflictException);
      expect(centralAuth.createCentralUser).not.toHaveBeenCalled();
    });

    it('throws BadRequestException for an invalid phone', async () => {
      prisma.userProfile.findFirst.mockResolvedValue(null);
      await expect(
        service.create({ ...createDto, phoneNumber: 'abc' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('a central email_exists surfaces as 409', async () => {
      prisma.userProfile.findFirst.mockResolvedValue(null);
      centralAuth.createCentralUser.mockRejectedValue(
        new Error('email_exists: already registered'),
      );
      await expect(service.create(createDto)).rejects.toThrow(ConflictException);
    });

    it('rolls the central user back (saga) when the profile tx fails', async () => {
      prisma.userProfile.findFirst.mockResolvedValue(null);
      prisma.userProfile.create.mockRejectedValue(new Error('db down'));

      await expect(service.create(createDto)).rejects.toThrow('db down');
      expect(centralAuth.deleteCentralUser).toHaveBeenCalledWith('central-1');
    });
  });

  describe('update', () => {
    it('syncs name/email/password/role to central and returns the new role', async () => {
      prisma.userProfile.findFirst
        .mockResolvedValueOnce(mockUser) // the user being updated
        .mockResolvedValueOnce(null); // email not taken by anyone else
      prisma.userProfile.update.mockResolvedValue({
        ...mockUser,
        firstName: 'Jane',
        email: 'jane@example.com',
      });

      const result = await service.update('user-id-1', {
        firstName: 'Jane',
        email: 'jane@example.com',
        password: 'newpassword123',
        role: 'admin',
      } as any);

      expect(centralAuth.updateCentralUser).toHaveBeenCalledWith(
        'central-1',
        expect.objectContaining({
          name: 'Jane Doe',
          email: 'jane@example.com',
          password: 'newpassword123',
          organizationId: 'tenant-1',
          orgRole: 'admin',
        }),
      );
      expect(prisma.userProfile.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'user-id-1' },
          data: expect.not.objectContaining({ password: expect.anything() }),
        }),
      );
      expect(result.role).toBe('admin');
    });

    it('a role change to customer removes the membership (orgRole null)', async () => {
      prisma.userProfile.findFirst.mockResolvedValue(mockUser);
      centralAuth.getMemberRoleInternal.mockResolvedValue('admin');
      prisma.userProfile.update.mockResolvedValue({ ...mockUser });

      await service.update('user-id-1', { role: 'customer' } as any);

      expect(centralAuth.updateCentralUser).toHaveBeenCalledWith(
        'central-1',
        expect.objectContaining({ organizationId: 'tenant-1', orgRole: null }),
      );
    });

    it('throws 404 when missing, 409 on email/username clash', async () => {
      prisma.userProfile.findFirst.mockResolvedValue(null);
      await expect(service.update('nope', {} as any)).rejects.toThrow(
        NotFoundException,
      );

      prisma.userProfile.findFirst
        .mockResolvedValueOnce(mockUser)
        .mockResolvedValueOnce({ id: 'other' });
      await expect(
        service.update('user-id-1', { email: 'taken@example.com' } as any),
      ).rejects.toThrow(ConflictException);
    });

    it('a staff status flip must go through deactivate/reactivate', async () => {
      prisma.userProfile.findFirst.mockResolvedValue(mockUser);
      centralAuth.getMemberRoleInternal.mockResolvedValue('admin');

      await expect(
        service.update('user-id-1', { status: 'inactive' } as any),
      ).rejects.toThrow('Use the deactivate/reactivate actions');
    });

    it('a central sync failure never fails the update (warn-and-swallow)', async () => {
      prisma.userProfile.findFirst.mockResolvedValue(mockUser);
      prisma.userProfile.update.mockResolvedValue({
        ...mockUser,
        firstName: 'Jane',
      });
      centralAuth.updateCentralUser.mockRejectedValue(new Error('central down'));

      const result = await service.update('user-id-1', {
        firstName: 'Jane',
      } as any);
      expect(result.firstName).toBe('Jane');
    });
  });

  describe('deactivate', () => {
    const staff = { ...mockUser, status: 'active' };

    it('deactivates staff: handover + status inactive + membership removed', async () => {
      prisma.userProfile.findFirst
        .mockResolvedValueOnce(staff)
        .mockResolvedValueOnce({ ...staff, status: 'inactive' });
      centralAuth.getMemberRoleInternal.mockResolvedValue('employee');
      prisma.packingLock.deleteMany.mockResolvedValue({ count: 2 });
      prisma.orderEditLock.deleteMany.mockResolvedValue({ count: 1 });
      prisma.order.updateMany.mockResolvedValue({ count: 3 });

      const result = await service.deactivate('user-id-1', {
        userId: 'admin-1',
        role: 'admin',
      });

      expect(result.status).toBe('inactive');
      expect(result.role).toBe('employee');
      expect(result.handover).toEqual({
        packingLocksReleased: 2,
        editLocksReleased: 1,
        ordersUnassigned: 3,
      });
      expect(centralAuth.updateCentralUser).toHaveBeenCalledWith(
        'central-1',
        { organizationId: 'tenant-1', orgRole: null },
      );
    });

    it('refuses customers, self-deactivation, and non-owner deactivating an owner', async () => {
      prisma.userProfile.findFirst.mockResolvedValue(staff);
      centralAuth.getMemberRoleInternal.mockResolvedValue(null);
      await expect(service.deactivate('user-id-1')).rejects.toThrow(
        'Customers are not staff',
      );

      centralAuth.getMemberRoleInternal.mockResolvedValue('employee');
      await expect(
        service.deactivate('user-id-1', { userId: 'user-id-1' }),
      ).rejects.toThrow('You cannot deactivate yourself');

      centralAuth.getMemberRoleInternal.mockResolvedValue('owner');
      await expect(
        service.deactivate('user-id-1', { userId: 'admin-1', role: 'admin' }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('refuses the last active owner', async () => {
      prisma.userProfile.findFirst.mockResolvedValue(staff);
      centralAuth.getMemberRoleInternal.mockResolvedValue('owner');
      centralAuth.listOrganizationMembersInternal.mockResolvedValue(
        memberList([{ userId: 'central-1', role: 'owner' }]),
      );
      prisma.userProfile.count.mockResolvedValue(1);

      await expect(
        service.deactivate('user-id-1', { userId: 'admin-1', role: 'superadmin' }),
      ).rejects.toThrow('The last active owner cannot be deactivated');
    });

    it('blocks deactivation with an open POS session', async () => {
      prisma.userProfile.findFirst.mockResolvedValue(staff);
      centralAuth.getMemberRoleInternal.mockResolvedValue('employee');
      prisma.posSession.count.mockResolvedValue(1);

      await expect(service.deactivate('user-id-1')).rejects.toThrow(
        'open POS session',
      );
    });

    it('already-inactive staff returns an empty handover without touching central', async () => {
      prisma.userProfile.findFirst.mockResolvedValue({
        ...staff,
        status: 'inactive',
      });
      centralAuth.getMemberRoleInternal.mockResolvedValue('employee');

      const result = await service.deactivate('user-id-1');
      expect(result.handover).toEqual({
        packingLocksReleased: 0,
        editLocksReleased: 0,
        ordersUnassigned: 0,
      });
      expect(centralAuth.updateCentralUser).not.toHaveBeenCalled();
    });
  });

  describe('reactivate', () => {
    it('restores the membership with the caller-supplied role and flips status active', async () => {
      prisma.userProfile.findFirst.mockResolvedValue({
        ...mockUser,
        status: 'inactive',
      });
      prisma.userProfile.update.mockResolvedValue({
        ...mockUser,
        status: 'active',
      });

      const result = await service.reactivate('user-id-1', 'admin');

      expect(centralAuth.updateCentralUser).toHaveBeenCalledWith(
        'central-1',
        { organizationId: 'tenant-1', orgRole: 'admin' },
      );
      expect(result.status).toBe('active');
      expect(result.role).toBe('admin');
    });

    it('fails closed without a role when no membership is left', async () => {
      // Identity collapse: the profile stores no role, so with no
      // central link at all there is nothing to fall back to.
      prisma.userProfile.findFirst.mockResolvedValue({
        ...mockUser,
        betterAuthUserId: null,
        status: 'inactive',
      });

      await expect(service.reactivate('user-id-1')).rejects.toThrow(
        'A role is required to reactivate',
      );
      expect(prisma.userProfile.update).not.toHaveBeenCalled();
    });

    it('falls back to a still-present membership when no role is passed', async () => {
      prisma.userProfile.findFirst.mockResolvedValue({
        ...mockUser,
        status: 'inactive',
      });
      centralAuth.getMemberRoleInternal.mockResolvedValue('employee');
      prisma.userProfile.update.mockResolvedValue({
        ...mockUser,
        status: 'active',
      });

      const result = await service.reactivate('user-id-1');
      expect(result.role).toBe('employee');
      expect(centralAuth.updateCentralUser).toHaveBeenCalledWith(
        'central-1',
        { organizationId: 'tenant-1', orgRole: 'employee' },
      );
    });

    it('refuses customers and non-inactive statuses', async () => {
      prisma.userProfile.findFirst.mockResolvedValue({
        ...mockUser,
        status: 'inactive',
      });
      centralAuth.getMemberRoleInternal.mockResolvedValue(null);
      await expect(service.reactivate('user-id-1', 'customer')).rejects.toThrow(
        'Customers are not staff',
      );

      prisma.userProfile.findFirst.mockResolvedValue({
        ...mockUser,
        status: 'suspended',
      });
      await expect(service.reactivate('user-id-1', 'admin')).rejects.toThrow(
        'Only deactivated users can be reactivated',
      );
    });
  });

  describe('remove / bulkDelete / bulkUpdateStatus', () => {
    it('remove deletes a customer centrally + locally; staff cannot be deleted', async () => {
      prisma.userProfile.findFirst.mockResolvedValue(mockUser);
      centralAuth.getMemberRoleInternal.mockResolvedValue(null);
      prisma.userProfile.delete.mockResolvedValue(mockUser);

      const result = await service.remove('user-id-1');
      expect(result).toEqual({ message: 'User deleted successfully' });
      expect(centralAuth.deleteCentralUser).toHaveBeenCalledWith('central-1');
      expect(prisma.userProfile.delete).toHaveBeenCalledWith({
        where: { id: 'user-id-1' },
      });

      centralAuth.getMemberRoleInternal.mockResolvedValue('admin');
      await expect(service.remove('user-id-1')).rejects.toThrow(
        'Staff users cannot be deleted',
      );
    });

    it('bulkDelete refuses when any selected user is staff', async () => {
      prisma.userProfile.findMany.mockResolvedValue([
        { id: 'user-id-1', betterAuthUserId: 'central-1' },
        { id: 'user-id-2', betterAuthUserId: null },
      ]);
      centralAuth.listOrganizationMembersInternal.mockResolvedValue(
        memberList([{ userId: 'central-1', role: 'admin' }]),
      );

      await expect(
        service.bulkDelete(['user-id-1', 'user-id-2']),
      ).rejects.toThrow('Staff users cannot be deleted');
      expect(prisma.userProfile.deleteMany).not.toHaveBeenCalled();
    });

    it('bulkDelete deletes customers and reports the count', async () => {
      prisma.userProfile.findMany.mockResolvedValue([
        { id: 'user-id-2', betterAuthUserId: null },
      ]);
      prisma.userProfile.deleteMany.mockResolvedValue({ count: 1 });

      const result = await service.bulkDelete(['user-id-2']);
      expect(result.message).toBe('1 users deleted successfully');
    });

    it('bulkUpdateStatus validates the status and reports per-user failures', async () => {
      await expect(
        service.bulkUpdateStatus(['user-id-1'], 'suspended'),
      ).rejects.toThrow(BadRequestException);

      prisma.userProfile.findFirst
        .mockResolvedValueOnce({ ...mockUser, status: 'inactive' })
        .mockResolvedValueOnce(null);
      centralAuth.getMemberRoleInternal.mockResolvedValue('employee');
      prisma.userProfile.update.mockResolvedValue({
        ...mockUser,
        status: 'active',
      });

      const result = await service.bulkUpdateStatus(
        ['user-id-1', 'missing'],
        'active',
        undefined,
        { 'user-id-1': 'employee' },
      );
      expect(result.updated).toBe(1);
      expect(result.failures).toHaveLength(1);
      expect(result.failures[0].id).toBe('missing');
    });
  });
});
