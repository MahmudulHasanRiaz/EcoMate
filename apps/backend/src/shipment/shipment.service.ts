import { Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import type { ShipmentWhereInput } from '../database/shared-types';
import { CreateOrUpdateShipmentDto, getAllowedTransitions } from './dto/shipment.dto';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { SHADOW_COMPARE, type ShadowCompareService } from '../database/shadow';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { ShipmentDrizzleRepository } from './shipment-drizzle.repository';

interface ShipmentQuery {
  page?: number;
  perPage?: number;
  search?: string;
  courier?: string;
  status?: string;
}



@Injectable()
export class ShipmentService {
  private readonly drizzleReads?: ShipmentDrizzleRepository;

  constructor(
    private readonly prisma: PrismaService,
    // Optional (appended last) so existing tests/boot without the
    // database modules keep working on Prisma (fail-to-Prisma);
    // construction never connects (lazy pool).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new ShipmentDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet16-E, hr-schedule pattern):
   * 'shipment.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_SHIPMENT_READS (+ cohort), gated by
   * DRIZZLE_DATABASE_ENABLED. Anything else is Prisma; rollback
   * is flipping the flag off. Pure reads only
   * (findAll/findByOrderId); createOrUpdate stays Prisma pinned
   * incl. its pre-reads. Enabled but unwired throws rather
   * than silently serving Prisma. The ClosureKey cast is
   * pending the registry entry (parent packet integrates
   * registry + env pass-throughs; do not enable before then).
   */
  private drizzleRead(): {
    repository: ShipmentDrizzleRepository;
    tenantId: string;
  } {
    const tenantId = getTenantContext()?.tenantId;
    
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "shipment.reads" is enabled but ' +
          'DatabaseService is not wired into ShipmentModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet20i): 'shipment.writes'
   * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_SHIPMENT_WRITES
   * (+ cohort), gated by DRIZZLE_DATABASE_ENABLED. Covers
   * createOrUpdate only (status/config; no money/stock/
   * exactly-once/secret). Anything else is Prisma; rollback
   * is flipping the flag off. Enabled but unwired throws.
   * ClosureKey cast pending registry entry (parent packet
   * integrates registry + env; do not enable before then).
   */
  private drizzleWrite(): {
    repository: ShipmentDrizzleRepository;
    tenantId: string;
  } {
    const tenantId = getTenantContext()?.tenantId;
    
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "shipment.writes" is enabled but ' +
          'DatabaseService is not wired into ShipmentModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  async findAll(query: ShipmentQuery) {
    const page = query.page || 1;
    const perPage = Math.min(
      100,
      Math.max(1, Math.floor(query.perPage ?? 10) || 10),
    );
    const where: ShipmentWhereInput = {};

    if (query.search) {
      where.OR = [
        { trackingNo: { contains: query.search, mode: 'insensitive' } },
        { orderId: { contains: query.search, mode: 'insensitive' } },
      ];
    }
    if (query.courier)
      where.courier = { contains: query.courier, mode: 'insensitive' };
    if (query.status) where.status = query.status;

    const drizzle = this.drizzleRead();
    {
      const read = await drizzle.repository.findAllPage(drizzle.tenantId, {
        page,
        perPage,
        search: query.search,
        courier: query.courier,
        status: query.status,
      });
      return {
        data: read.data.map((shipment) => ({
          ...shipment,
          allowedTransitions: getAllowedTransitions(shipment.status as string),
        })),
        meta: {
          total: read.total,
          page,
          perPage,
          totalPages: Math.ceil(read.total / perPage),
        },
      };
    }
  }

  async findByOrderId(orderId: string) {
    const drizzle = this.drizzleRead();
    {
      const shipment = await drizzle.repository.findByOrderId(
        drizzle.tenantId,
        orderId,
      );
      if (!shipment)
        throw new NotFoundException('Shipment not found for this order');
      return {
        ...shipment,
        allowedTransitions: getAllowedTransitions(shipment.status as string),
      };
    }
  }

  async createOrUpdate(orderId: string, dto: CreateOrUpdateShipmentDto) {
    const drizzle = this.drizzleWrite();
    {
      const cleanDto = Object.fromEntries(
        Object.entries(dto).filter(([, v]) => v !== undefined),
      );
      const saved = await drizzle.repository.createOrUpdate(
        drizzle.tenantId,
        orderId,
        cleanDto,
      );
      return {
        ...saved,
        allowedTransitions: getAllowedTransitions(saved.status as string),
      };
    }
  }
}
