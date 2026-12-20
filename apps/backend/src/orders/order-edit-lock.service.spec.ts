import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
import { DATABASE_SERVICE } from '../database/database.module';
installTenantContext();
import { Test } from '@nestjs/testing';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { OrderEditLockService } from './order-edit-lock.service';
import { PrismaService } from '../prisma/prisma.service';

describe('OrderEditLockService', () => {
  let service: OrderEditLockService;
  let prisma: any;

  const liveLock = {
    orderId: 'order-1',
    userId: 'user-a',
    acquiredAt: new Date(),
    heartbeatAt: new Date(),
    expiresAt: new Date(Date.now() + 60_000),
  };
  const expiredLock = {
    ...liveLock,
    expiresAt: new Date(Date.now() - 5_000),
  };

  const mockPrisma = () => ({
    orderEditLock: {
      create: jest.fn().mockResolvedValue(liveLock),
      findFirst: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      upsert: jest.fn(),
    },
    order: {
      findFirst: jest.fn().mockResolvedValue({ id: 'order-1' }),
      update: jest.fn().mockResolvedValue({}),
    },
    // SQL display-name lookup reads the User table.
    user: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'user-a',
        firstName: 'Ayesha',
        lastName: 'Khan',
      }),
    },
  });

  beforeEach(async () => {
    prisma = mockPrisma();
    const moduleRef = await Test.createTestingModule({
      providers: [
        OrderEditLockService,
        ...(() => { const __p = attachSqlFake(prisma); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
      ],
    }).compile();
    service = moduleRef.get(OrderEditLockService);
  });

  it('acquires a free lock', async () => {
    prisma.orderEditLock.findFirst.mockResolvedValue(null);
    prisma.orderEditLock.create.mockResolvedValue(liveLock);

    const result = await service.acquire('order-1', 'user-a');
    expect(result.acquired).toBe(true);
    if (result.acquired) expect(result.lock.userId).toBe('user-a');
  });

  it('re-acquires (refreshes) when the caller already owns the lock', async () => {
    prisma.orderEditLock.findFirst.mockResolvedValue(liveLock);
    prisma.orderEditLock.upsert.mockResolvedValue({
      ...liveLock,
      heartbeatAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    });

    const result = await service.acquire('order-1', 'user-a');
    expect(result.acquired).toBe(true);
    // Refresh goes through upsert (find-or-create — no P2025 on races).
    expect(prisma.orderEditLock.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orderId: 'order-1' },
        create: expect.objectContaining({ userId: 'user-a' }),
      }),
    );
    expect(prisma.orderEditLock.create).not.toHaveBeenCalled();
  });

  it('returns heldBy without throwing when another user holds a live lock', async () => {
    prisma.orderEditLock.findFirst.mockResolvedValue(liveLock);

    const result = await service.acquire('order-1', 'user-b');
    expect(result.acquired).toBe(false);
    if (!result.acquired) {
      expect(result.heldBy.userId).toBe('user-a');
      expect(result.heldBy.userName).toBe('Ayesha Khan');
    }
    expect(prisma.orderEditLock.update).not.toHaveBeenCalled();
    expect(prisma.orderEditLock.upsert).not.toHaveBeenCalled();
    expect(prisma.orderEditLock.create).not.toHaveBeenCalled();
  });

  it('takes over an expired lock via upsert and audits the takeover', async () => {
    prisma.orderEditLock.findFirst.mockResolvedValue(expiredLock);
    prisma.orderEditLock.upsert.mockResolvedValue({
      ...expiredLock,
      userId: 'user-b',
      heartbeatAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    });
    prisma.order.findFirst.mockResolvedValue({
      id: 'order-1',
      timeline: [],
    });

    const result = await service.acquire('order-1', 'user-b');
    expect(result.acquired).toBe(true);
    expect(prisma.orderEditLock.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orderId: 'order-1' },
        create: expect.objectContaining({ userId: 'user-b' }),
      }),
    );
    // Audit entry appended to the order timeline.
    const timelineUpdate = prisma.order.update.mock.calls[0][0];
    expect(timelineUpdate.data.timeline[0].type).toBe('edit_lock');
  });

  it('returns heldBy when a create races with another holder (no error log)', async () => {
    // Read sees nothing; the create loses the unique race; the re-read sees
    // the other holder's live lock → conflict, and the benign race is never
    // logged as an error.
    prisma.orderEditLock.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(liveLock);
    prisma.orderEditLock.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '5.0.0',
      }),
    );
    const errorSpy = jest
      .spyOn((service as any).logger, 'error')
      .mockImplementation(() => undefined);

    const result = await service.acquire('order-1', 'user-b');
    expect(result.acquired).toBe(false);
    if (!result.acquired) expect(result.heldBy.userId).toBe('user-a');
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('recovers via upsert when the raced lock was released before the re-read', async () => {
    prisma.orderEditLock.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);
    prisma.orderEditLock.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '5.0.0',
      }),
    );
    prisma.orderEditLock.upsert.mockResolvedValue({
      ...liveLock,
      userId: 'user-b',
    });
    const errorSpy = jest
      .spyOn((service as any).logger, 'error')
      .mockImplementation(() => undefined);

    const result = await service.acquire('order-1', 'user-b');
    expect(result.acquired).toBe(true);
    expect(prisma.orderEditLock.upsert).toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('throws NotFound when the order does not exist', async () => {
    prisma.order.findFirst.mockResolvedValue(null);
    await expect(service.acquire('nope', 'user-a')).rejects.toThrow(
      NotFoundException,
    );
  });

  it('renews the TTL on heartbeat for the owner', async () => {
    prisma.orderEditLock.findFirst.mockResolvedValue(liveLock);
    prisma.orderEditLock.update.mockResolvedValue({
      ...liveLock,
      expiresAt: new Date(Date.now() + 60_000),
    });

    const result = await service.heartbeat('order-1', 'user-a');
    expect(result.ok).toBe(true);
    expect(prisma.orderEditLock.update).toHaveBeenCalled();
  });

  it('reports ownership loss on heartbeat from a non-holder', async () => {
    prisma.orderEditLock.findFirst.mockResolvedValue(liveLock);
    const result = await service.heartbeat('order-1', 'user-b');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.heldBy.userId).toBe('user-a');
  });

  it('release succeeds for the holder and deletes the row', async () => {
    prisma.orderEditLock.findFirst.mockResolvedValue(liveLock);
    prisma.orderEditLock.delete.mockResolvedValue(liveLock);

    const result = await service.release('order-1', 'user-a');
    expect(result.released).toBe(true);
    expect(prisma.orderEditLock.delete).toHaveBeenCalledWith({
      where: { orderId: 'order-1' },
    });
  });

  it('release refuses when another user holds the lock', async () => {
    prisma.orderEditLock.findFirst.mockResolvedValue(liveLock);
    await expect(service.release('order-1', 'user-b')).rejects.toThrow(
      ConflictException,
    );
    expect(prisma.orderEditLock.delete).not.toHaveBeenCalled();
  });

  it('override takes the lock regardless of the current holder', async () => {
    prisma.order.findFirst.mockResolvedValue({
      id: 'order-1',
      timeline: [],
    });
    prisma.orderEditLock.findFirst.mockResolvedValue(liveLock);
    prisma.orderEditLock.upsert.mockResolvedValue({
      ...liveLock,
      userId: 'user-b',
      heartbeatAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    });

    const lock = await service.override('order-1', 'user-b');
    expect(lock.userId).toBe('user-b');
    expect(prisma.orderEditLock.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orderId: 'order-1' },
        create: expect.objectContaining({ userId: 'user-b' }),
      }),
    );
    const timelineUpdate = prisma.order.update.mock.calls[0][0];
    expect(timelineUpdate.data.timeline[0].note).toContain('overridden');
    expect(timelineUpdate.data.timeline[0].note).toContain('previous holder');
  });

  it('getLock returns null when the lock is expired', async () => {
    prisma.orderEditLock.findFirst.mockResolvedValue(expiredLock);
    const lock = await service.getLock('order-1');
    expect(lock).toBeNull();
  });
});
