import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
import { DATABASE_SERVICE } from '../../database/database.module';
installTenantContext();
import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { ShipmentService } from '../shipment.service';
import { PrismaService } from '../../prisma/prisma.service';
import {
  SHIPMENT_STATUSES,
  getAllowedTransitions,
  isValidTransition,
} from '../dto/shipment.dto';

describe('ShipmentService', () => {
  let service: ShipmentService;
  let prisma: {
    order: { findFirst: jest.Mock };
    shipment: {
      findMany: jest.Mock;
      count: jest.Mock;
      findFirst: jest.Mock;
      upsert: jest.Mock;
    };
  };

  const baseShipment = {
    id: 'shipment-1',
    orderId: 'order-1',
    trackingNo: 'TRK-1',
    courier: 'steadfast',
    status: 'pending',
    createdAt: new Date('2026-12-01'),
    updatedAt: new Date('2026-12-01'),
    order: { id: 'order-1', displayId: 'ORD-261201-0001', customer: null, items: [] },
  };

  beforeEach(async () => {
    prisma = {
      order: { findFirst: jest.fn() },
      shipment: {
        findMany: jest.fn(),
        count: jest.fn(),
        findFirst: jest.fn(),
        upsert: jest.fn(),
      },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [...(() => { const __p = attachSqlFake(prisma); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(), ShipmentService],
    }).compile();

    service = module.get<ShipmentService>(ShipmentService);
  });

  describe('transition table (single source of truth)', () => {
    it('allows only pending -> shipped|cancelled', () => {
      expect(getAllowedTransitions('pending')).toEqual(['shipped', 'cancelled']);
      expect(isValidTransition('pending', 'shipped')).toBe(true);
      expect(isValidTransition('pending', 'cancelled')).toBe(true);
      expect(isValidTransition('pending', 'delivered')).toBe(false);
      expect(isValidTransition('pending', 'pending')).toBe(false);
    });

    it('allows only shipped -> delivered|cancelled', () => {
      expect(getAllowedTransitions('shipped')).toEqual(['delivered', 'cancelled']);
      expect(isValidTransition('shipped', 'delivered')).toBe(true);
      expect(isValidTransition('shipped', 'cancelled')).toBe(true);
      expect(isValidTransition('shipped', 'shipped')).toBe(false);
      expect(isValidTransition('shipped', 'pending')).toBe(false);
    });

    it('treats delivered and cancelled as terminal', () => {
      expect(getAllowedTransitions('delivered')).toEqual([]);
      expect(getAllowedTransitions('cancelled')).toEqual([]);
      expect(isValidTransition('delivered', 'pending')).toBe(false);
      expect(isValidTransition('delivered', 'delivered')).toBe(false);
      expect(isValidTransition('cancelled', 'shipped')).toBe(false);
    });

    it('covers every declared status in the table', () => {
      for (const status of SHIPMENT_STATUSES) {
        expect(() => getAllowedTransitions(status)).not.toThrow();
      }
    });

    it('yields an empty list for unknown/empty statuses', () => {
      expect(getAllowedTransitions('in_transit')).toEqual([]);
      expect(getAllowedTransitions('returned')).toEqual([]);
      expect(getAllowedTransitions(null)).toEqual([]);
      expect(getAllowedTransitions(undefined)).toEqual([]);
    });
  });

  describe('findAll', () => {
    it('returns allowedTransitions per shipment derived from its status', async () => {
      prisma.shipment.findMany.mockResolvedValue([
        { ...baseShipment },
        { ...baseShipment, id: 'shipment-2', status: 'shipped' },
        { ...baseShipment, id: 'shipment-3', status: 'delivered' },
      ]);
      prisma.shipment.count.mockResolvedValue(3);

      const result = await service.findAll({});
      expect(result.data.map((s: any) => s.allowedTransitions)).toEqual([
        ['shipped', 'cancelled'],
        ['delivered', 'cancelled'],
        [],
      ]);
      expect(result.meta).toEqual({
        total: 3,
        page: 1,
        perPage: 10,
        totalPages: 1,
      });
    });
  });

  describe('findByOrderId', () => {
    it('returns allowedTransitions with the shipment', async () => {
      prisma.shipment.findFirst.mockResolvedValue({ ...baseShipment });

      const result = await service.findByOrderId('order-1');
      expect(result.allowedTransitions).toEqual(['shipped', 'cancelled']);
    });

    it('throws NotFound when no shipment exists for the order', async () => {
      prisma.shipment.findFirst.mockResolvedValue(null);
      await expect(service.findByOrderId('order-404')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('createOrUpdate (update path)', () => {
    it('accepts a valid transition and returns allowedTransitions for the new status', async () => {
      prisma.order.findFirst.mockResolvedValue({ id: 'order-1', trashedAt: null });
      prisma.shipment.findFirst.mockResolvedValue({ ...baseShipment, status: 'pending' });
      prisma.shipment.upsert.mockResolvedValue({ ...baseShipment, status: 'shipped' });

      const result = await service.createOrUpdate('order-1', { status: 'shipped' });
      expect(prisma.shipment.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: { status: 'shipped' },
        }),
      );
      expect(result.allowedTransitions).toEqual(['delivered', 'cancelled']);
    });

    it('rejects an invalid transition with 400', async () => {
      prisma.order.findFirst.mockResolvedValue({ id: 'order-1', trashedAt: null });
      prisma.shipment.findFirst.mockResolvedValue({ ...baseShipment, status: 'pending' });

      await expect(
        service.createOrUpdate('order-1', { status: 'delivered' }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.shipment.upsert).not.toHaveBeenCalled();
    });

    it('rejects a same-status resubmission with 400 (no self-loop)', async () => {
      prisma.order.findFirst.mockResolvedValue({ id: 'order-1', trashedAt: null });
      prisma.shipment.findFirst.mockResolvedValue({ ...baseShipment, status: 'shipped' });

      await expect(
        service.createOrUpdate('order-1', { status: 'shipped' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('updates tracking/courier without status and keeps transitions of current status', async () => {
      prisma.order.findFirst.mockResolvedValue({ id: 'order-1', trashedAt: null });
      prisma.shipment.findFirst.mockResolvedValue({ ...baseShipment, status: 'pending' });
      prisma.shipment.upsert.mockResolvedValue({
        ...baseShipment,
        trackingNo: 'TRK-2',
      });

      const result = await service.createOrUpdate('order-1', {
        trackingNo: 'TRK-2',
        courier: 'redx',
      });
      expect(prisma.shipment.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: { trackingNo: 'TRK-2', courier: 'redx' },
        }),
      );
      expect(result.allowedTransitions).toEqual(['shipped', 'cancelled']);
    });

    it('rejects transitions from an unknown legacy status', async () => {
      prisma.order.findFirst.mockResolvedValue({ id: 'order-1', trashedAt: null });
      prisma.shipment.findFirst.mockResolvedValue({
        ...baseShipment,
        status: 'in_transit',
      });

      await expect(
        service.createOrUpdate('order-1', { status: 'delivered' }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('createOrUpdate (create path unchanged)', () => {
    it('creates a shipment with the requested initial status when none exists', async () => {
      prisma.order.findFirst.mockResolvedValue({ id: 'order-1', trashedAt: null });
      prisma.shipment.findFirst.mockResolvedValue(null);
      prisma.shipment.upsert.mockResolvedValue({ ...baseShipment, trackingNo: 'TRK-9' });

      const result = await service.createOrUpdate('order-1', {
        trackingNo: 'TRK-9',
        courier: 'steadfast',
        status: 'pending',
      });
      expect(prisma.shipment.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ orderId: 'order-1', trackingNo: 'TRK-9', courier: 'steadfast', status: 'pending' }),
        }),
      );
      expect(result.allowedTransitions).toEqual(['shipped', 'cancelled']);
    });

    it('allows any declared status as the initial status on create', async () => {
      prisma.order.findFirst.mockResolvedValue({ id: 'order-1', trashedAt: null });
      prisma.shipment.findFirst.mockResolvedValue(null);
      prisma.shipment.upsert.mockResolvedValue({
        ...baseShipment,
        status: 'delivered',
      });

      await service.createOrUpdate('order-1', { status: 'delivered' });
      expect(prisma.shipment.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ create: expect.objectContaining({ orderId: 'order-1', status: 'delivered' }) }),
      );
    });

    it('throws NotFound when the order does not exist or is trashed', async () => {
      prisma.order.findFirst.mockResolvedValue(null);
      await expect(
        service.createOrUpdate('order-404', { status: 'shipped' }),
      ).rejects.toThrow(NotFoundException);
      expect(prisma.shipment.upsert).not.toHaveBeenCalled();
    });
  });
});
