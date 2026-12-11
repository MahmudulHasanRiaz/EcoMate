import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '@prisma/client';
import {
  CreateOrUpdateShipmentDto,
  getAllowedTransitions,
  isValidTransition,
} from './dto/shipment.dto';

interface ShipmentQuery {
  page?: number;
  perPage?: number;
  search?: string;
  courier?: string;
  status?: string;
}

const orderInclude = {
  customer: {
    select: {
      id: true,
      name: true,
      email: true,
      phone: true,
    },
  },
  items: {
    include: { product: { select: { id: true, name: true, images: true } } },
  },
} satisfies Prisma.OrderInclude;

@Injectable()
export class ShipmentService {
  constructor(private readonly prisma: PrismaService) {}

  async findAll(query: ShipmentQuery) {
    const page = query.page || 1;
    const perPage = Math.min(100, Math.max(1, Math.floor(query.perPage ?? 10) || 10));
    const where: Prisma.ShipmentWhereInput = {};

    if (query.search) {
      where.OR = [
        { trackingNo: { contains: query.search, mode: 'insensitive' } },
        { orderId: { contains: query.search, mode: 'insensitive' } },
      ];
    }
    if (query.courier)
      where.courier = { contains: query.courier, mode: 'insensitive' };
    if (query.status) where.status = query.status;

    const [data, total] = await Promise.all([
      this.prisma.shipment.findMany({
        where,
        skip: (page - 1) * perPage,
        take: perPage,
        orderBy: { createdAt: 'desc' },
        include: { order: { include: orderInclude } },
      }),
      this.prisma.shipment.count({ where }),
    ]);

    return {
      data: data.map((shipment) => ({
        ...shipment,
        allowedTransitions: getAllowedTransitions(shipment.status),
      })),
      meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
    };
  }

  async findByOrderId(orderId: string) {
    const shipment = await this.prisma.shipment.findFirst({
      where: { orderId },
      include: { order: { include: orderInclude } },
    });
    if (!shipment)
      throw new NotFoundException('Shipment not found for this order');
    return { ...shipment, allowedTransitions: getAllowedTransitions(shipment.status) };
  }

  async createOrUpdate(orderId: string, dto: CreateOrUpdateShipmentDto) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, trashedAt: null },
    });
    if (!order) throw new NotFoundException('Order not found');

    const existing = await this.prisma.shipment.findFirst({
      where: { orderId },
    });

    if (dto.status && existing) {
      if (!isValidTransition(existing.status, dto.status)) {
        throw new BadRequestException(
          `Cannot transition shipment from '${existing.status}' to '${dto.status}'`,
        );
      }
    }

    const cleanDto = Object.fromEntries(
      Object.entries(dto).filter(([, v]) => v !== undefined),
    );

    const saved = await this.prisma.shipment.upsert({
      where: { orderId },
      update: cleanDto,
      create: { orderId, ...cleanDto },
      include: { order: { include: orderInclude } },
    });
    return { ...saved, allowedTransitions: getAllowedTransitions(saved.status) };
  }
}
