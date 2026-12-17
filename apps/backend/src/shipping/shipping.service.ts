import {
  Inject,
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { notifyBridgeConfigChanged } from '../stores/bridge-notify';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { ShippingDrizzleRepository } from './shipping-drizzle.repository';
import {
  CreateShippingOptionDto,
  UpdateShippingOptionDto,
  CreateShippingZoneGroupDto,
  UpdateShippingZoneGroupDto,
} from './dto/shipping.dto';

@Injectable()
export class ShippingService {
  private readonly drizzleReads?: ShippingDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional so existing
   * tests and any boot without those modules keep working on the
   * Prisma path (fail-to-Prisma). ShippingModule imports both;
   * construction never connects (lazy pool), so flag-off boot is
   * unchanged. moduleRef stays second (pre-existing injection).
   */
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly moduleRef?: ModuleRef,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional() @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new ShippingDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet3, brands pattern): the
   * closure-flag system is the only enable path — 'shipping.reads'
   * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_SHIPPING_READS
   * (+ optional tenant cohort), gated by the DRIZZLE_DATABASE_ENABLED
   * master switch. Anything else — flags unwired, default off, master
   * off, cohort mismatch — is the Prisma path. Rollback is flipping
   * the closure flag off.
   *
   * Both ShippingOption and ShippingZoneGroup are tenant-scoped
   * (tenant_id UUID NOT NULL, FORCE RLS — see
   * shipping-drizzle.repository.ts), so withTenant is correct for
   * all four reads; neither table is global.
   *
   * The cohort check uses the tenant from request context when one
   * is present (cohort configured + no tenant = off, per closure-flag
   * semantics); requireTenantId() runs only once Drizzle is selected,
   * for the query itself, so the Prisma path never gains a tenant-
   * context requirement it did not have. Enabled but no
   * DatabaseService wired is a misconfiguration and throws — silently
   * serving Prisma would mask it, and a Drizzle error likewise
   * surfaces instead of falling back. Writes: shipping.writes.
   */
  private drizzleRead(): {
    repository: ShippingDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('shipping.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "shipping.reads" is enabled but DatabaseService ' +
          'is not wired into ShippingModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet17-E, designations pattern):
   * 'shipping.writes' via DRIZZLE_CLOSURES / cohort, gated by
   * DRIZZLE_DATABASE_ENABLED. Default off = Prisma; rollback is
   * flipping the flag off. Registry entry + env companions land in
   * the packet17 integration packet (not touched here; the
   * ClosureKey cast goes away then) — until registered, production
   * warns + fails to Prisma and dev/test throw on the unknown key.
   * Flags-unwired short-circuits before tenant context is touched.
   */
  private drizzleWrite(): {
    repository: ShippingDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled('shipping.writes' as ClosureKey, tenantId)
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "shipping.writes" is enabled but DatabaseService ' +
          'is not wired into ShippingModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  // ---- Shipping Options ----
  async findAllOptions() {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findAllOptions(drizzle.tenantId);
    }
    // Packet42-G shadow dual-read (shipping.reads), OFF = Prisma.
    const prismaRead = () =>
      this.prisma.shippingOption.findMany({
        orderBy: { sortOrder: 'asc' },
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'shipping.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.findAllOptions(tenantId) : null,
      ) ?? prismaRead()
    );
  }

  async findActiveOptions() {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findActiveOptions(drizzle.tenantId);
    }
    // Packet42-G shadow dual-read (shipping.reads), OFF = Prisma.
    const prismaRead = () =>
      this.prisma.shippingOption.findMany({
        where: { isActive: true },
      orderBy: { sortOrder: 'asc' },
    });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'shipping.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.findActiveOptions(tenantId) : null,
      ) ?? prismaRead()
    );
  }

  async createOption(dto: CreateShippingOptionDto) {
    const drizzle = this.drizzleWrite();
    const result = drizzle
      ? await drizzle.repository.createOption(drizzle.tenantId, { ...dto })
      : await this.prisma.shippingOption.create({ data: dto });
    notifyBridgeConfigChanged(this.moduleRef);
    return result;
  }

  async updateOption(id: string, dto: UpdateShippingOptionDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      let result;
      try {
        result = await drizzle.repository.updateOption(drizzle.tenantId, id, {
          ...dto,
        });
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2025') {
          throw new NotFoundException('Shipping option not found');
        }
        throw err;
      }
      notifyBridgeConfigChanged(this.moduleRef);
      return result;
    }
    const existing = await this.prisma.shippingOption.findFirst({
      where: { id },
    });
    if (!existing) throw new NotFoundException('Shipping option not found');
    const result = await this.prisma.shippingOption.update({
      where: { id },
      data: dto,
    });
    notifyBridgeConfigChanged(this.moduleRef);
    return result;
  }

  async deleteOption(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      let result;
      try {
        result = await drizzle.repository.deleteOption(drizzle.tenantId, id);
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2025') {
          throw new NotFoundException('Shipping option not found');
        }
        throw err;
      }
      notifyBridgeConfigChanged(this.moduleRef);
      return result;
    }
    const existing = await this.prisma.shippingOption.findFirst({
      where: { id },
    });
    if (!existing) throw new NotFoundException('Shipping option not found');
    const ordersUsing = await this.prisma.order.count({
      where: { selectedShippingOptionId: id },
    });
    if (ordersUsing > 0) {
      throw new ConflictException(
        'Cannot delete: shipping option is in use by active orders',
      );
    }
    const result = await this.prisma.shippingOption.delete({ where: { id } });
    notifyBridgeConfigChanged(this.moduleRef);
    return result;
  }

  // ---- Zone Groups ----
  async findAllZoneGroups() {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findAllZoneGroups(drizzle.tenantId);
    }
    // Packet42-G shadow dual-read (shipping.reads), OFF = Prisma.
    const prismaRead = () =>
      this.prisma.shippingZoneGroup.findMany({
        orderBy: { createdAt: 'desc' },
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'shipping.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.findAllZoneGroups(tenantId) : null,
      ) ?? prismaRead()
    );
  }

  async findActiveZoneGroups() {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findActiveZoneGroups(drizzle.tenantId);
    }
    // Packet42-G shadow dual-read (shipping.reads), OFF = Prisma.
    const prismaRead = () =>
      this.prisma.shippingZoneGroup.findMany({
        where: { isActive: true },
      orderBy: { createdAt: 'desc' },
    });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'shipping.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.findActiveZoneGroups(tenantId) : null,
      ) ?? prismaRead()
    );
  }

  async createZoneGroup(dto: CreateShippingZoneGroupDto) {
    if (
      dto.type === 'custom_amount' &&
      (dto.amount == null || dto.amount < 0)
    ) {
      throw new BadRequestException(
        'Amount is required for custom_amount zones',
      );
    }
    const data = {
      label: dto.label,
      type: dto.type,
      amount: dto.type === 'custom_amount' ? dto.amount : null,
      districts: dto.districts,
      isActive: dto.isActive,
    };
    const drizzle = this.drizzleWrite();
    let result;
    if (drizzle) {
      result = await drizzle.repository.createZoneGroup(drizzle.tenantId, data);
    } else {
      await this.checkDistrictOverlap(dto.districts);
      result = await this.prisma.shippingZoneGroup.create({ data });
    }
    notifyBridgeConfigChanged(this.moduleRef);
    return result;
  }

  async updateZoneGroup(id: string, dto: UpdateShippingZoneGroupDto) {
    // Pure resolution shared by both paths; existing.amount is a
    // Prisma.Decimal on both (read mapping), bound back as exact text.
    const resolve = (existing: {
      type: string;
      amount: unknown;
    }): Record<string, unknown> => {
      const resolvedType = dto.type ?? existing.type;
      const resolvedAmount =
        resolvedType === 'no_delivery'
          ? null
          : dto.type === 'custom_amount' && dto.amount != null
            ? dto.amount
            : dto.amount !== undefined
              ? dto.amount
              : existing.amount;
      if (resolvedType === 'custom_amount' && resolvedAmount == null) {
        throw new BadRequestException(
          'Amount is required for custom_amount zones',
        );
      }
      return {
        ...(dto.label !== undefined && { label: dto.label }),
        ...(dto.type !== undefined && { type: dto.type }),
        ...(dto.isActive !== undefined && { isActive: dto.isActive }),
        ...(dto.districts !== undefined && { districts: dto.districts }),
        amount: resolvedAmount,
      };
    };

    const drizzle = this.drizzleWrite();
    if (drizzle) {
      let result;
      try {
        result = await drizzle.repository.updateZoneGroup(
          drizzle.tenantId,
          id,
          { ...dto },
          resolve,
        );
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2025') {
          throw new NotFoundException('Zone group not found');
        }
        throw err;
      }
      notifyBridgeConfigChanged(this.moduleRef);
      return result;
    }

    const existing = await this.prisma.shippingZoneGroup.findFirst({
      where: { id },
    });
    if (!existing) throw new NotFoundException('Zone group not found');

    if (dto.districts) {
      await this.checkDistrictOverlap(dto.districts, id);
    }

    const result = await this.prisma.shippingZoneGroup.update({
      where: { id },
      data: resolve(existing) as never,
    });
    notifyBridgeConfigChanged(this.moduleRef);
    return result;
  }

  async deleteZoneGroup(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      let result;
      try {
        result = await drizzle.repository.deleteZoneGroup(drizzle.tenantId, id);
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2025') {
          throw new NotFoundException('Zone group not found');
        }
        throw err;
      }
      notifyBridgeConfigChanged(this.moduleRef);
      return result;
    }
    const existing = await this.prisma.shippingZoneGroup.findFirst({
      where: { id },
    });
    if (!existing) throw new NotFoundException('Zone group not found');

    const result = await this.prisma.shippingZoneGroup.delete({
      where: { id },
    });
    notifyBridgeConfigChanged(this.moduleRef);
    return result;
  }

  private async checkDistrictOverlap(districts: string[], excludeId?: string) {
    if (!districts.length) return;
    const existing = await this.prisma.shippingZoneGroup.findMany({
        where: excludeId ? { id: { not: excludeId } } : undefined,
      select: { id: true, label: true, districts: true },
    });
    for (const group of existing) {
      const groupDistricts = group.districts as string[];
      const overlap = districts.filter((d) => groupDistricts.includes(d));
      if (overlap.length > 0) {
        throw new ConflictException(
          `Districts [${overlap.join(', ')}] already assigned to zone "${group.label || group.id}"`,
        );
      }
    }
  }
}
