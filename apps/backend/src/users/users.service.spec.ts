import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException, ConflictException } from '@nestjs/common';
import { UsersService } from './users.service';
import { PrismaService } from '../prisma/prisma.service';
import { UserRole } from '@prisma/client';

jest.mock('bcryptjs', () => ({
  hash: jest.fn().mockResolvedValue('$2a$12$hashedpassword'),
  compare: jest.fn().mockResolvedValue(true),
}));

jest.mock('../better-auth/prisma', () => ({
  baPrisma: {
    betterAuthUser: {
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    betterAuthAccount: {
      create: jest.fn(),
      updateMany: jest.fn(),
      delete: jest.fn(),
    },
    betterAuthSession: {
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
  },
}));

import * as bcrypt from 'bcryptjs';
import { baPrisma } from '../better-auth/prisma';

describe('UsersService', () => {
  let service: UsersService;
  let prisma: PrismaService;

  const mockUser = {
    id: 'user-id-1',
    firstName: 'John',
    lastName: 'Doe',
    username: 'johndoe',
    email: 'john@example.com',
    phoneNumber: '+8801712345678',
    password: '$2a$12$hashedpassword',
    status: 'active',
    role: 'customer',
    createdAt: new Date('2025-01-01'),
    updatedAt: new Date('2025-01-01'),
  };

  const mockUserResponse = {
    id: 'user-id-1',
    firstName: 'John',
    lastName: 'Doe',
    username: 'johndoe',
    email: 'john@example.com',
    phoneNumber: '+8801712345678',
    status: 'active',
    role: 'customer',
    createdAt: new Date('2025-01-01'),
    updatedAt: new Date('2025-01-01'),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UsersService,
        {
          provide: PrismaService,
          useValue: {
            $transaction: jest
              .fn()
              .mockImplementation(async (cb) => cb(prisma)),
            userProfile: {
              findMany: jest.fn(),
              findFirst: jest.fn(),
              findUnique: jest.fn(),
              create: jest.fn(),
              update: jest.fn(),
              updateMany: jest.fn(),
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
      ],
    }).compile();

    service = module.get<UsersService>(UsersService);
    prisma = module.get<PrismaService>(PrismaService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('findAll', () => {
    it('should return paginated users', async () => {
      (prisma.userProfile.findMany as jest.Mock).mockResolvedValue([
        mockUserResponse,
      ]);
      (prisma.userProfile.count as jest.Mock).mockResolvedValue(1);

      const result = await service.findAll({ page: 1, perPage: 10 });

      expect(prisma.userProfile.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ skip: 0, take: 10 }),
      );
      expect(prisma.userProfile.count).toHaveBeenCalled();
      expect(result.data).toHaveLength(1);
      expect(result.meta).toEqual({
        total: 1,
        page: 1,
        perPage: 10,
        totalPages: 1,
      });
    });

    it('should filter by search term across name, username, and email', async () => {
      (prisma.userProfile.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.userProfile.count as jest.Mock).mockResolvedValue(0);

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

    it('should filter by status and role', async () => {
      (prisma.userProfile.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.userProfile.count as jest.Mock).mockResolvedValue(0);

      await service.findAll({ status: 'active', role: 'customer' });

      expect(prisma.userProfile.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { status: 'active', role: 'customer' },
        }),
      );
    });

    it('should use default sort by createdAt desc', async () => {
      (prisma.userProfile.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.userProfile.count as jest.Mock).mockResolvedValue(0);

      await service.findAll({});

      expect(prisma.userProfile.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: { createdAt: 'desc' } }),
      );
    });

    it('should handle custom sorting', async () => {
      (prisma.userProfile.findMany as jest.Mock).mockResolvedValue([
        mockUserResponse,
      ]);
      (prisma.userProfile.count as jest.Mock).mockResolvedValue(1);

      await service.findAll({ sort: 'email', order: 'asc' });

      expect(prisma.userProfile.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: { email: 'asc' } }),
      );
    });

    it('should handle second page correctly', async () => {
      (prisma.userProfile.findMany as jest.Mock).mockResolvedValue([
        mockUserResponse,
      ]);
      (prisma.userProfile.count as jest.Mock).mockResolvedValue(11);

      await service.findAll({ page: 2, perPage: 10 });

      expect(prisma.userProfile.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ skip: 10, take: 10 }),
      );
    });
  });

  describe('findOne', () => {
    it('should return a user by id', async () => {
      (prisma.userProfile.findFirst as jest.Mock).mockResolvedValue(
        mockUserResponse,
      );

      const result = await service.findOne('user-id-1');

      expect(prisma.userProfile.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'user-id-1' } }),
      );
      expect(result).not.toHaveProperty('password');
      expect(result.id).toBe('user-id-1');
    });

    it('should throw NotFoundException if user not found', async () => {
      (prisma.userProfile.findFirst as jest.Mock).mockResolvedValue(null);

      await expect(service.findOne('nonexistent-id')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('create', () => {
    const createDto = {
      firstName: 'Jane',
      lastName: 'Smith',
      username: 'janesmith',
      email: 'jane@example.com',
      phoneNumber: '01798765432',
      password: 'securepassword',
      role: UserRole.admin,
    };

    it('should create a user successfully', async () => {
      (prisma.userProfile.findFirst as jest.Mock).mockResolvedValue(null);
      (prisma.userProfile.create as jest.Mock).mockResolvedValue({
        id: 'user-id-2',
        firstName: 'Jane',
        lastName: 'Smith',
        username: 'janesmith',
        email: 'jane@example.com',
        phoneNumber: '+8801798765432',
        status: 'active',
        role: UserRole.admin,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      (prisma.userSettings.create as jest.Mock).mockResolvedValue({
        id: 'settings-2',
        userId: 'user-id-2',
      });

      const result = await service.create(createDto);

      expect(prisma.userProfile.findFirst).toHaveBeenCalledWith({
        where: {
          OR: [{ email: createDto.email }, { username: createDto.username }],
        },
      });
      expect(bcrypt.hash).toHaveBeenCalledWith(createDto.password, 12);
      expect(prisma.userProfile.create).toHaveBeenCalled();
      expect(prisma.userSettings.create).toHaveBeenCalledWith({
        data: { userId: 'user-id-2' },
      });
      expect(result).not.toHaveProperty('password');
    });

    it('should throw ConflictException if email or username exists', async () => {
      (prisma.userProfile.findFirst as jest.Mock).mockResolvedValue(mockUser);

      await expect(service.create(createDto)).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.userProfile.create).not.toHaveBeenCalled();
    });

    it('ignores override_permissions on create (custom access is HR-only now, via Employee Management)', async () => {
      (prisma.userProfile.findFirst as jest.Mock).mockResolvedValue(null);
      (prisma.userProfile.create as jest.Mock).mockResolvedValue({
        ...mockUserResponse,
        id: 'user-id-3',
      });
      (prisma.userSettings.create as jest.Mock).mockResolvedValue({
        id: 'settings-3',
        userId: 'user-id-3',
      });
      (baPrisma.betterAuthUser.create as jest.Mock).mockResolvedValue({
        id: 'ba-3',
      });
      (prisma.userProfile.update as jest.Mock).mockResolvedValue(
        mockUserResponse,
      );

      await service.create({
        ...createDto,
        username: 'janesmith3',
        email: 'jane3@example.com',
        override_permissions: ['view_orders'],
      } as any);

      const createData = (baPrisma.betterAuthUser.create as jest.Mock).mock
        .calls[0][0].data;
      expect(createData).not.toHaveProperty('override_permissions');
    });

    it('should omit override_permissions from BA create when not provided', async () => {
      (prisma.userProfile.findFirst as jest.Mock).mockResolvedValue(null);
      (prisma.userProfile.create as jest.Mock).mockResolvedValue({
        ...mockUserResponse,
        id: 'user-id-4',
      });
      (prisma.userSettings.create as jest.Mock).mockResolvedValue({
        id: 'settings-4',
        userId: 'user-id-4',
      });
      (baPrisma.betterAuthUser.create as jest.Mock).mockResolvedValue({
        id: 'ba-4',
      });

      await service.create({
        ...createDto,
        username: 'janesmith4',
        email: 'jane4@example.com',
      });

      const createData = (baPrisma.betterAuthUser.create as jest.Mock).mock
        .calls[0][0].data;
      expect(createData).not.toHaveProperty('override_permissions');
    });
  });

  describe('update', () => {
    const updateDto = {
      firstName: 'Johnny',
      email: 'johnny@example.com',
    };

    it('should update a user successfully', async () => {
      (prisma.userProfile.findFirst as jest.Mock)
        .mockResolvedValueOnce(mockUserResponse)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);
      (prisma.userProfile.update as jest.Mock).mockResolvedValue({
        ...mockUserResponse,
        firstName: 'Johnny',
        email: 'johnny@example.com',
      });

      const result = await service.update('user-id-1', updateDto);

      expect(prisma.userProfile.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'user-id-1' } }),
      );
      expect(result.firstName).toBe('Johnny');
      expect(result.email).toBe('johnny@example.com');
    });

    it('should throw NotFoundException if user not found', async () => {
      (prisma.userProfile.findFirst as jest.Mock).mockResolvedValue(null);

      await expect(service.update('nonexistent-id', updateDto)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should throw ConflictException if new email is already taken', async () => {
      (prisma.userProfile.findFirst as jest.Mock)
        .mockResolvedValueOnce(mockUserResponse)
        .mockResolvedValueOnce({
          id: 'other-user',
          email: 'johnny@example.com',
        });

      await expect(
        service.update('user-id-1', { email: 'johnny@example.com' }),
      ).rejects.toThrow(ConflictException);
    });

    it('should throw ConflictException if new username is already taken', async () => {
      (prisma.userProfile.findFirst as jest.Mock)
        .mockResolvedValueOnce(mockUserResponse)
        .mockResolvedValueOnce({ id: 'other-user', username: 'takenuser' });

      await expect(
        service.update('user-id-1', { username: 'takenuser' }),
      ).rejects.toThrow(ConflictException);
    });

    it('should hash password when updating password', async () => {
      (prisma.userProfile.findFirst as jest.Mock)
        .mockResolvedValueOnce(mockUserResponse)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);
      (bcrypt.hash as jest.Mock).mockResolvedValueOnce('$2a$12$newhashed');
      (prisma.userProfile.update as jest.Mock).mockResolvedValue(
        mockUserResponse,
      );

      await service.update('user-id-1', { password: 'newpassword123' });

      expect(bcrypt.hash).toHaveBeenCalledWith('newpassword123', 12);
    });

    it('should omit status, role, password from the data if not provided', async () => {
      (prisma.userProfile.findFirst as jest.Mock)
        .mockResolvedValueOnce(mockUserResponse)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);
      (prisma.userProfile.update as jest.Mock).mockResolvedValue(
        mockUserResponse,
      );

      await service.update('user-id-1', { firstName: 'Johnny' });

      const updateCall = (prisma.userProfile.update as jest.Mock).mock
        .calls[0][0];
      expect(updateCall.data).not.toHaveProperty('password');
      expect(updateCall.data).not.toHaveProperty('status');
      expect(updateCall.data).not.toHaveProperty('role');
    });

    it('ignores override_permissions on update (custom access is HR-only now, via Employee Management)', async () => {
      (prisma.userProfile.findFirst as jest.Mock)
        .mockResolvedValueOnce({
          ...mockUserResponse,
          betterAuthUserId: 'ba-1',
        })
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);
      (prisma.userProfile.update as jest.Mock).mockResolvedValue(
        mockUserResponse,
      );

      await service.update('user-id-1', {
        override_permissions: ['view_orders', 'view_products'],
      } as any);

      // The DTO carries only override_permissions, which user update now
      // ignores entirely — so no BA write happens at all.
      expect(baPrisma.betterAuthUser.update).not.toHaveBeenCalled();
    });

    it('update with undefined override_permissions leaves BA user unchanged (no BA write)', async () => {
      (prisma.userProfile.findFirst as jest.Mock)
        .mockResolvedValueOnce({
          ...mockUserResponse,
          betterAuthUserId: 'ba-1',
        });
      (prisma.userProfile.update as jest.Mock).mockResolvedValue(
        mockUserResponse,
      );

      await service.update('user-id-1', { status: 'inactive' });

      expect(baPrisma.betterAuthUser.update).not.toHaveBeenCalled();
    });
  });

  describe('remove', () => {
    it('should delete a user successfully', async () => {
      (prisma.userProfile.findFirst as jest.Mock).mockResolvedValue(
        mockUserResponse,
      );
      (prisma.userProfile.delete as jest.Mock).mockResolvedValue(
        mockUserResponse,
      );

      const result = await service.remove('user-id-1');

      expect(prisma.userProfile.delete).toHaveBeenCalledWith({
        where: { id: 'user-id-1' },
      });
      expect(result).toEqual({ message: 'User deleted successfully' });
    });

    it('should throw NotFoundException if user not found', async () => {
      (prisma.userProfile.findFirst as jest.Mock).mockResolvedValue(null);

      await expect(service.remove('nonexistent-id')).rejects.toThrow(
        NotFoundException,
      );
      expect(prisma.userProfile.delete).not.toHaveBeenCalled();
    });
  });

  describe('bulkDelete', () => {
    it('should delete multiple users', async () => {
      const ids = ['user-id-1', 'user-id-2', 'user-id-3'];
      (prisma.userProfile.findMany as jest.Mock).mockResolvedValue([
        { id: 'user-id-1', betterAuthUserId: 'ba-1', role: 'customer' },
        { id: 'user-id-2', betterAuthUserId: 'ba-2', role: 'customer' },
        { id: 'user-id-3', betterAuthUserId: null, role: 'customer' },
      ]);
      (prisma.userProfile.deleteMany as jest.Mock).mockResolvedValue({
        count: 3,
      });

      const result = await service.bulkDelete(ids);

      expect(prisma.userProfile.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: ids } },
      });
      expect(result).toEqual({ message: '3 users deleted successfully' });
    });

    it('should handle empty array without error', async () => {
      (prisma.userProfile.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.userProfile.deleteMany as jest.Mock).mockResolvedValue({
        count: 0,
      });

      const result = await service.bulkDelete([]);

      expect(result).toEqual({ message: '0 users deleted successfully' });
    });
  });

  describe('bulkUpdateStatus', () => {
    it('deactivates each user through the deactivate flow', async () => {
      const ids = ['user-id-1', 'user-id-2'];
      (prisma.userProfile.findFirst as jest.Mock).mockImplementation(
        async ({ where }: any) => ({
          ...mockUserResponse,
          id: where.id,
          role: 'employee',
          status: 'active',
          betterAuthUserId: null,
        }),
      );
      (prisma.userProfile.update as jest.Mock).mockImplementation(
        async ({ where, data }: any) => ({
          ...mockUserResponse,
          id: where.id,
          role: 'employee',
          status: data.status,
        }),
      );

      const result = await service.bulkUpdateStatus(ids, 'inactive', {
        userId: 'admin-1',
        role: 'admin',
      });

      expect(result.updated).toBe(2);
      expect(result.failures).toEqual([]);
      expect(prisma.userProfile.update).toHaveBeenCalledWith({
        where: { id: 'user-id-1' },
        data: { status: 'inactive' },
      });
    });

    it('reports per-user failures without stopping the rest', async () => {
      (prisma.userProfile.findFirst as jest.Mock).mockImplementation(
        async ({ where }: any) => ({
          ...mockUserResponse,
          id: where.id,
          role: where.id === 'owner-1' ? 'superadmin' : 'employee',
          status: 'active',
          betterAuthUserId: null,
        }),
      );
      (prisma.userProfile.update as jest.Mock).mockResolvedValue(
        mockUserResponse,
      );

      const result = await service.bulkUpdateStatus(
        ['owner-1', 'user-id-2'],
        'inactive',
        { userId: 'admin-1', role: 'admin' },
      );

      expect(result.updated).toBe(1);
      expect(result.failures).toHaveLength(1);
      expect(result.failures[0].id).toBe('owner-1');
    });
  });

  describe('deactivate/reactivate', () => {
    const staff = {
      ...mockUserResponse,
      id: 'staff-1',
      role: 'employee',
      status: 'active',
      moduleAccess: ['packing'],
      betterAuthUserId: 'ba-1',
    };

    it('deactivate: inactive + handover + legacy sessions revoked, role/marks kept', async () => {
      (prisma.userProfile.findFirst as jest.Mock)
        .mockResolvedValueOnce(staff)
        .mockResolvedValueOnce({ ...staff, status: 'inactive' });
      (prisma.packingLock.deleteMany as jest.Mock).mockResolvedValue({
        count: 2,
      });
      (prisma.order.updateMany as jest.Mock).mockResolvedValue({ count: 3 });

      const result = await service.deactivate('staff-1', {
        userId: 'admin-1',
        role: 'admin',
      });

      expect(result.status).toBe('inactive');
      expect(result.role).toBe('employee');
      expect(result.moduleAccess).toEqual(['packing']);
      expect(result.handover).toEqual({
        packingLocksReleased: 2,
        editLocksReleased: 0,
        ordersUnassigned: 3,
      });
      expect(prisma.order.updateMany).toHaveBeenCalledWith({
        where: { assignedToId: 'staff-1', status: { isFinal: false } },
        data: { assignedToId: null, assignedAt: null },
      });
      expect(baPrisma.betterAuthSession.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'ba-1' },
      });
      expect(prisma.userProfile.delete).not.toHaveBeenCalled();
    });

    it('deactivate: open POS session blocks', async () => {
      (prisma.userProfile.findFirst as jest.Mock).mockResolvedValue(staff);
      (prisma.posSession.count as jest.Mock).mockResolvedValue(1);

      await expect(
        service.deactivate('staff-1', { userId: 'admin-1', role: 'admin' }),
      ).rejects.toThrow(ConflictException);
      expect(prisma.userProfile.update).not.toHaveBeenCalled();
    });

    it('deactivate: admin cannot deactivate owner; last owner protected', async () => {
      const owner = { ...staff, id: 'owner-1', role: 'superadmin' };
      (prisma.userProfile.findFirst as jest.Mock).mockResolvedValue(owner);

      await expect(
        service.deactivate('owner-1', { userId: 'admin-1', role: 'admin' }),
      ).rejects.toThrow('Only an owner can deactivate another owner');

      (prisma.userProfile.count as jest.Mock).mockResolvedValue(1);
      await expect(
        service.deactivate('owner-1', {
          userId: 'owner-2',
          role: 'superadmin',
        }),
      ).rejects.toThrow('The last active owner cannot be deactivated');
    });

    it('deactivate: self and customer rejected', async () => {
      (prisma.userProfile.findFirst as jest.Mock).mockResolvedValue(staff);
      await expect(
        service.deactivate('staff-1', { userId: 'staff-1', role: 'admin' }),
      ).rejects.toThrow('You cannot deactivate yourself');

      (prisma.userProfile.findFirst as jest.Mock).mockResolvedValue({
        ...staff,
        role: 'customer',
      });
      await expect(
        service.deactivate('staff-1', { userId: 'admin-1', role: 'admin' }),
      ).rejects.toThrow('Customers are not staff');
    });

    it('reactivate: restores active with role/marks intact', async () => {
      const inactive = { ...staff, status: 'inactive' };
      (prisma.userProfile.findFirst as jest.Mock).mockResolvedValue(inactive);
      (prisma.userProfile.update as jest.Mock).mockResolvedValue({
        ...inactive,
        status: 'active',
      });

      const result = await service.reactivate('staff-1');

      expect(result.status).toBe('active');
      expect(result.moduleAccess).toEqual(['packing']);
      expect(prisma.userProfile.update).toHaveBeenCalledWith({
        where: { id: 'staff-1' },
        data: { status: 'active' },
      });
    });

    it('remove: staff hard-delete blocked', async () => {
      (prisma.userProfile.findFirst as jest.Mock).mockResolvedValue(staff);
      await expect(service.remove('staff-1')).rejects.toThrow(
        'Staff users cannot be deleted',
      );
      expect(prisma.userProfile.delete).not.toHaveBeenCalled();
    });
  });
});

describe('UsersService module-access marks (multi-app plan §4)', () => {
  const baseDto = {
    firstName: 'Pack',
    lastName: 'Er',
    username: 'packer1',
    email: 'packer@example.com',
    phoneNumber: '+8801712345678',
    password: 'secret123',
    role: 'employee' as UserRole,
    moduleAccess: ['packing'],
  };

  function makeService(hasEmployeeManagement: boolean) {
    const prisma: any = {
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
      userProfile: {
        findFirst: jest.fn(async () => null),
        create: jest.fn(async ({ data }: any) => ({ id: 'u1', ...data })),
        update: jest.fn(async ({ data }: any) => ({ id: 'u1', ...data })),
      },
      userSettings: { create: jest.fn(async () => ({})) },
    };
    const featureFlags: any = {
      canUse: jest.fn(
        (key: string) => key === 'admin_employees' && hasEmployeeManagement,
      ),
    };
    return {
      prisma,
      service: new UsersService(prisma, undefined, featureFlags),
    };
  }

  it('create: employee with packing mark persists moduleAccess (no HR)', async () => {
    const { prisma, service } = makeService(false);
    await service.create(baseDto as any);
    expect(prisma.userProfile.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ moduleAccess: ['packing'] }),
      }),
    );
  });

  it('create: marks rejected when tenant has employee management', async () => {
    const { service } = makeService(true);
    await expect(service.create(baseDto as any)).rejects.toThrow(
      /employee management is enabled/,
    );
  });

  it('create: marks rejected for non-employee role', async () => {
    const { service } = makeService(false);
    await expect(
      service.create({ ...baseDto, role: 'admin' } as any),
    ).rejects.toThrow(/only be assigned to the employee role/);
  });

  it('update: role change away from employee clears marks', async () => {
    const { prisma, service } = makeService(false);
    prisma.userProfile.findFirst = jest.fn(async () => ({
      id: 'u1',
      email: baseDto.email,
      username: baseDto.username,
      role: 'employee',
      moduleAccess: ['packing'],
      betterAuthUserId: null,
    }));
    await service.update('u1', { role: 'admin' } as any);
    expect(prisma.userProfile.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ moduleAccess: [] }),
      }),
    );
  });
});
