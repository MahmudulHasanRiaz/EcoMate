import {
  Inject,
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import {
  getTenantContext,
  requireTenantId,
} from '../tenancy/tenant-context';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { WarehousesDrizzleRepository } from './warehouses-drizzle.repository';
import { CreateWarehouseDto } from './dto/create-warehouse.dto';
import { UpdateWarehouseDto } from './dto/update-warehouse.dto';
import { CreateBinLocationDto } from './dto/create-bin-location.dto';
import { UpdateBinLocationDto } from './dto/update-bin-location.dto';
import {
  CreateZoneDto,
  UpdateZoneDto,
  CreateRackDto,
  UpdateRackDto,
  CreateShelfDto,
  UpdateShelfDto,
} from './dto/hierarchy.dto';

@Injectable()
export class WarehousesService {
  private readonly drizzleReads?: WarehousesDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional so existing
   * tests and any boot without those modules keep working on the
   * Prisma path (fail-to-Prisma). WarehousesModule imports both;
   * construction never connects (lazy pool), so flag-off boot is
   * unchanged.
   */
  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional() @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new WarehousesDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (T2-prep, designations pattern): the
   * closure-flag system is the only enable path — 'warehouses.reads'
   * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_WAREHOUSES_READS
   * (+ optional tenant cohort), gated by the DRIZZLE_DATABASE_ENABLED
   * master switch. Anything else — flags unwired, default off, master
   * off, cohort mismatch — is the Prisma path. Rollback is flipping
   * the closure flag off.
   *
   * Packet14-E expands the read flip to findAllBins/
   * listBinLocations/listZones/listRacks/listShelves and the
   * zone/rack/shelf guard reads. Writes have their own closure
   * ('warehouses.writes', drizzleWrite below, packet18a) including
   * their slug/code/name/existence/delete-guard pre-checks (§3.6
   * conversion unit = tx/call closure). PINNED on Prisma even when
   * writes are enabled (stock-adjacent): updateBinLocation
   * (warehouse move) and deleteBinLocation (physical-inventory /
   * reservation guards).
   *
   * The cohort check uses the tenant from request context when one
   * is present (cohort configured + no tenant = off, per closure-flag
   * semantics); requireTenantId() runs only once Drizzle is selected,
   * for the query itself, so the Prisma path never gains a tenant-
   * context requirement it did not have. Enabled but no
   * DatabaseService wired is a misconfiguration and throws — silently
   * serving Prisma would mask it, and a Drizzle error likewise
   * surfaces instead of falling back.
   */
  private drizzleRead(): {
    repository: WarehousesDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('warehouses.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "warehouses.reads" is enabled but DatabaseService ' +
          'is not wired into WarehousesModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet18a, categories pattern):
   * 'warehouses.writes' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_WAREHOUSES_WRITES (+ optional _TENANTS cohort),
   * gated by DRIZZLE_DATABASE_ENABLED. Default off = Prisma;
   * rollback is flipping the flag off. Registry entry + env
   * companions land in the packet18 integration packet (not touched
   * here; the ClosureKey cast goes away then) — until registered,
   * production warns + fails to Prisma and dev/test throw on the
   * unknown key. Flags-unwired short-circuits first.
   */
  private drizzleWrite(): {
    repository: WarehousesDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled('warehouses.writes' as ClosureKey, tenantId)
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "warehouses.writes" is enabled but DatabaseService ' +
          'is not wired into WarehousesModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }


  /**
   * Packet35-B 'warehouses.bin-manage' selection (flag OFF until
   * coordinator registers it + env companions). Context-less
   * callers stay Prisma; enabled-but-unwired throws.
   */
  private drizzleBinManage() {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (!tenantId) return null;
    if (
      !this.flags.isClosureEnabled(
        'warehouses.bin-manage' as ClosureKey,
        tenantId,
      )
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "warehouses.bin-manage" is enabled but ' +
          'DatabaseService is not wired into WarehousesModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId };
  }

  /** P2025 from a write leg -> the module's NotFound (Prisma parity). */
  private async writeOr404<T>(label: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if ((err as { code?: string } | null)?.code === 'P2025') {
        throw new NotFoundException(`${label} not found`);
      }
      throw err;
    }
  }

  async findAll(type?: string) {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findAll(drizzle.tenantId, type);
    }
    // Packet40-B shadow dual-read (warehouses.reads): Prisma live
    // truth; Drizzle detached compare only. OFF = direct Prisma.
    const prismaRead = () => {
      const where: any = {};
      if (type) {
        where.type = type;
        where.isActive = true;
      }
      return this.prisma.warehouse.findMany({
        where,
        orderBy: { name: 'asc' },
        include: {
          _count: {
            select: { binLocations: true },
          },
        },
      });
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'warehouses.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.findAll(tenantId, type) : null,
      ) ?? prismaRead()
    );
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.warehouse.findFirst({
        where: { id },
        include: {
          binLocations: { orderBy: { code: 'asc' } },
        },
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const warehouse = drizzle
      ? await drizzle.repository.findOne(drizzle.tenantId, id)
      : await (shadowReadOrNull(
          this.shadow,
          'warehouses.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findOne(tenantId, id) : null,
        ) ?? prismaRead());
    if (!warehouse) {
      throw new NotFoundException('Warehouse not found');
    }
    return warehouse;
  }

  async create(dto: CreateWarehouseDto) {
    const slug =
      dto.slug ||
      dto.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '');
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.createWarehouse(drizzle.tenantId, {
        ...dto,
        slug,
      });
    }
    const existing = await this.prisma.warehouse.findFirst({
      where: { slug },
    });
    if (existing) {
      throw new ConflictException('Warehouse slug already exists');
    }
    return this.prisma.warehouse.create({
      data: {
        ...dto,
        slug,
      },
    });
  }

  async update(id: string, dto: UpdateWarehouseDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return this.writeOr404('Warehouse', () =>
        drizzle.repository.updateWarehouse(drizzle.tenantId, id, dto),
      );
    }
    await this.findOne(id);
    if (dto.slug) {
      const existing = await this.prisma.warehouse.findFirst({
        where: { slug: dto.slug },
      });
      if (existing && existing.id !== id) {
        throw new ConflictException('Warehouse slug already exists');
      }
    }
    return this.prisma.warehouse.update({
      where: { id },
      data: dto,
    });
  }

  async remove(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        return await drizzle.repository.removeWarehouse(drizzle.tenantId, id);
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (code === 'P2025') {
          throw new NotFoundException('Warehouse not found');
        }
        if (code === 'P2003' || code === 'P2014') {
          throw new BadRequestException(
            'Warehouse is in use — stock, bins or history reference it — and cannot be deleted',
          );
        }
        throw err;
      }
    }
    await this.findOne(id);
    try {
      return await this.prisma.warehouse.delete({
        where: { id },
      });
    } catch (err) {
      // A warehouse that stock, bins or history still reference cannot be
      // deleted — surface that as a clear 400 instead of leaking the raw
      // Prisma FK error to the admin (2026-11-02 audit: deleting a
      // referenced warehouse surfaced a bare "Referenced record not
      // found", which reads like a bug, not a rule).
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        (err.code === 'P2003' ||
          err.code === 'P2014' ||
          /foreign key|constraint/i.test(err.message))
      ) {
        throw new BadRequestException(
          'Warehouse is in use — stock, bins or history reference it — and cannot be deleted',
        );
      }
      throw err;
    }
  }

  /* ── Bin Locations ── */

  async findAllBins(warehouseId?: string, search?: string, isActive?: string, zoneId?: string, rackId?: string, shelfId?: string) {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findAllBins(drizzle.tenantId, {
        warehouseId, search, isActive, zoneId, rackId, shelfId,
      });
    }
    const where: any = {};
    if (warehouseId) where.warehouseId = warehouseId;
    if (search) {
      where.code = { contains: search, mode: 'insensitive' };
    }
    if (isActive !== undefined) {
      where.isActive = isActive === 'true';
    }
    if (zoneId) where.zoneId = zoneId;
    if (rackId) where.rackId = rackId;
    if (shelfId) where.shelfId = shelfId;
    return this.prisma.binLocation.findMany({
      where,
      // Hierarchy relations included (2026-11-02 audit): both bin UIs
      // render zone/rack/shelf names from the payload — without the
      // relations those columns were permanently "-".
      include: {
        warehouse: { select: { id: true, name: true } },
        zone: { select: { id: true, name: true } },
        rack: { select: { id: true, name: true } },
        shelf: { select: { id: true, name: true } },
      },
      orderBy: { code: 'asc' },
    });
  }

  async listBinLocations(warehouseId: string) {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.listBinLocations(drizzle.tenantId, warehouseId);
    }
    return this.prisma.binLocation.findMany({
      where: { warehouseId },
      include: {
        zone: { select: { id: true, name: true } },
        rack: { select: { id: true, name: true } },
        shelf: { select: { id: true, name: true } },
      },
      orderBy: { code: 'asc' },
    });
  }

  async createBinLocation(warehouseId: string, dto: CreateBinLocationDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.createBinLocation(
        drizzle.tenantId,
        warehouseId,
        dto,
      );
    }
    const existing = await this.prisma.binLocation.findFirst({
      where: {  warehouseId, code: dto.code  },
    });
    if (existing) {
      throw new ConflictException('Bin code already exists in this warehouse');
    }
    if (dto.shelfId && !dto.rackId) {
      throw new ConflictException('shelfId requires rackId');
    }
    if (dto.rackId && !dto.zoneId) {
      throw new ConflictException('rackId requires zoneId');
    }
    return this.prisma.binLocation.create({
      data: {
        code: dto.code,
        warehouseId,
        // '' from form selects means "none" — never write it as an FK.
        zoneId: dto.zoneId || null,
        rackId: dto.rackId || null,
        shelfId: dto.shelfId || null,
      },
    });
  }

  // PINNED on Prisma (packet18a): stock-adjacent warehouse move of a
  // bin that physical-inventory/reservation rows may reference.
  // 'warehouses.writes' does NOT flip this method (test-pinned).
  async updateBinLocation(binId: string, dto: UpdateBinLocationDto) {
    const drizzle = this.drizzleBinManage();
    if (drizzle) {
      return drizzle.repository.updateBinLocation(
        drizzle.tenantId, binId, dto,
      );
    }
    // Packet65-G shadow (OFF): bin-row probe dual-read
    // compare only (exact Prisma probe unchanged); bin
    // move/delete + stock guards never dual-executed.
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    const prismaLeg = () =>
      this.prisma.binLocation.findFirst({
        where: { id: binId },
      });
    const bin =
      (await shadowReadOrNull(
        this.shadow,
        'warehouses.bin-manage',
        tenantId,
        prismaLeg,
        repo && tenantId ? () => repo.findBinById(tenantId, binId) : null,
      )) ?? (await prismaLeg());
    if (!bin) throw new NotFoundException('Bin location not found');

    // Warehouse move (2026-11-03): the route stays nested under the CURRENT
    // warehouse, but the DTO may carry a different warehouseId — the admin
    // bin-edit form has always had a Warehouse select whose value was
    // silently dropped (the DTO had no such field), so the edit looked
    // inert. A move re-homes the bin; its zone/rack/shelf belong to the OLD
    // warehouse's hierarchy and are cleared unless the DTO supplies
    // replacements that validate against the NEW warehouse.
    const moving = !!dto.warehouseId && dto.warehouseId !== bin.warehouseId;
    const targetWarehouseId = moving ? dto.warehouseId! : bin.warehouseId;
    if (moving) {
      const target = await this.prisma.warehouse.findFirst({
        where: { id: targetWarehouseId },
      });
      if (!target) throw new NotFoundException('Target warehouse not found');
    }

    // Duplicate-code guard — checked against the warehouse the bin will END
    // UP in: a move can collide on an unchanged code, and a rename can
    // collide in the target warehouse.
    const nextCode = dto.code ?? bin.code;
    if ((dto.code && dto.code !== bin.code) || moving) {
      const dup = await this.prisma.binLocation.findFirst({
        where: {
           warehouseId: targetWarehouseId, code: nextCode ,
        },
      });
      if (dup && dup.id !== binId) {
        throw new ConflictException('Bin code already in use');
      }
    }

    let zoneId: string | null;
    let rackId: string | null;
    let shelfId: string | null;

    if (moving) {
      // Only DTO-supplied hierarchy survives a move, and only if it belongs
      // to the target warehouse — an old-warehouse zone id written onto a
      // bin in the new warehouse would corrupt the hierarchy.
      zoneId = dto.zoneId || null;
      rackId = dto.rackId || null;
      shelfId = dto.shelfId || null;
      if (zoneId) {
        const zone = await this.prisma.zone.findFirst({
          where: { id: zoneId },
          select: { warehouseId: true },
        });
        if (!zone || zone.warehouseId !== targetWarehouseId) {
          throw new ConflictException('Zone does not belong to the target warehouse');
        }
      }
      if (rackId) {
        const rack = await this.prisma.rack.findFirst({
          where: { id: rackId },
          select: { zoneId: true, zone: { select: { warehouseId: true } } },
        });
        if (!rack || rack.zone.warehouseId !== targetWarehouseId) {
          throw new ConflictException('Rack does not belong to the target warehouse');
        }
        if (zoneId && rack.zoneId !== zoneId) {
          throw new ConflictException('Rack does not belong to the selected zone');
        }
      }
      if (shelfId) {
        const shelf = await this.prisma.shelf.findFirst({
          where: { id: shelfId },
          select: {
            rackId: true,
            rack: { select: { zoneId: true, zone: { select: { warehouseId: true } } } },
          },
        });
        if (!shelf || shelf.rack.zone.warehouseId !== targetWarehouseId) {
          throw new ConflictException('Shelf does not belong to the target warehouse');
        }
        if (rackId && shelf.rackId !== rackId) {
          throw new ConflictException('Shelf does not belong to the selected rack');
        }
      }
      if (shelfId && !rackId) {
        throw new ConflictException('shelfId requires rackId');
      }
      if (rackId && !zoneId) {
        throw new ConflictException('rackId requires zoneId');
      }
    } else {
      // '' from form selects means "clear this level" — normalize to null
      // before it can reach a Prisma FK field (2026-11-02 audit: the admin
      // edit path sent raw '' values the create path already mapped away).
      zoneId = dto.zoneId !== undefined ? dto.zoneId || null : bin.zoneId;
      rackId = dto.rackId !== undefined ? dto.rackId || null : bin.rackId;
      shelfId = dto.shelfId !== undefined ? dto.shelfId || null : bin.shelfId;
      if (shelfId && !rackId) {
        throw new ConflictException('shelfId requires rackId');
      }
      if (rackId && !zoneId) {
        throw new ConflictException('rackId requires zoneId');
      }
      if (dto.zoneId !== undefined && dto.zoneId !== bin.zoneId) {
        rackId = null;
        shelfId = null;
      }
      if (dto.rackId !== undefined && dto.rackId !== bin.rackId) {
        shelfId = null;
      }
    }

    return this.prisma.binLocation.update({
      where: { id: binId },
      data: {
        ...(dto.code !== undefined && { code: dto.code }),
        ...(moving && { warehouseId: targetWarehouseId }),
        ...(dto.isActive !== undefined && { isActive: dto.isActive }),
        zoneId: zoneId ?? null,
        rackId: rackId ?? null,
        shelfId: shelfId ?? null,
      },
    });
  }

  // Packet35-B: 'warehouses.bin-manage' flips this method;
  // 'warehouses.writes' alone does NOT (test-pinned).
  async deleteBinLocation(binId: string) {
    const drizzle = this.drizzleBinManage();
    if (drizzle) {
      return drizzle.repository.deleteBinLocation(drizzle.tenantId, binId);
    }
    const bin = await this.prisma.binLocation.findFirst({
      where: { id: binId },
      include: {
        physicalInventories: { select: { id: true }, take: 1 },
        reservationAllocations: { select: { id: true }, take: 1 },
        products: { select: { id: true }, take: 1 },
        variants: { select: { id: true }, take: 1 },
      },
    });
    if (!bin) throw new NotFoundException('Bin location not found');
    if (bin.physicalInventories.length > 0) {
      throw new ConflictException('Cannot delete bin location with physical inventory records');
    }
    if (bin.reservationAllocations.length > 0) {
      throw new ConflictException('Cannot delete bin location with active reservation allocations');
    }
    if (bin.products.length > 0) {
      throw new ConflictException('Cannot delete bin location set as default bin for products');
    }
    if (bin.variants.length > 0) {
      throw new ConflictException('Cannot delete bin location set as bin for variants');
    }
    return this.prisma.binLocation.delete({ where: { id: binId } });
  }


  /* Packet14-E guard-read selection: same closure, Prisma fallback
   * byte-identical when off. Writes below stay on Prisma. */
  private async zoneGuardById(id: string) {
    const d = this.drizzleRead();
    return d ? d.repository.zoneById(d.tenantId, id)
      : this.prisma.zone.findFirst({ where: { id } });
  }
  private async zoneGuardByName(warehouseId: string, name: string) {
    const d = this.drizzleRead();
    return d ? d.repository.zoneByWarehouseName(d.tenantId, warehouseId, name)
      : this.prisma.zone.findFirst({ where: { warehouseId, name } });
  }
  private async rackGuardById(id: string) {
    const d = this.drizzleRead();
    return d ? d.repository.rackById(d.tenantId, id)
      : this.prisma.rack.findFirst({ where: { id } });
  }
  private async rackGuardByName(zoneId: string, name: string) {
    const d = this.drizzleRead();
    return d ? d.repository.rackByZoneName(d.tenantId, zoneId, name)
      : this.prisma.rack.findFirst({ where: { zoneId, name } });
  }
  private async shelfGuardById(id: string) {
    const d = this.drizzleRead();
    return d ? d.repository.shelfById(d.tenantId, id)
      : this.prisma.shelf.findFirst({ where: { id } });
  }
  private async shelfGuardByName(rackId: string, name: string) {
    const d = this.drizzleRead();
    return d ? d.repository.shelfByRackName(d.tenantId, rackId, name)
      : this.prisma.shelf.findFirst({ where: { rackId, name } });
  }

  /* ── Zone CRUD ── */

  async listZones(warehouseId: string) {
    const drizzle = this.drizzleRead();
    if (drizzle) return drizzle.repository.listZones(drizzle.tenantId, warehouseId);
    return this.prisma.zone.findMany({
      where: { warehouseId },
      include: { racks: { include: { shelves: { include: { bins: true } } } } },
      orderBy: { name: 'asc' },
    });
  }

  async createZone(warehouseId: string, dto: CreateZoneDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.createZone(drizzle.tenantId, warehouseId, dto);
    }
    const existing = await this.zoneGuardByName(warehouseId, dto.name);
    if (existing) throw new ConflictException('Zone name already exists in this warehouse');
    return this.prisma.zone.create({
      data: { warehouseId, name: dto.name, isActive: dto.isActive ?? true },
    });
  }

  async updateZone(zoneId: string, dto: UpdateZoneDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return this.writeOr404('Zone', () =>
        drizzle.repository.updateZone(drizzle.tenantId, zoneId, dto),
      );
    }
    const zone = await this.zoneGuardById(zoneId);
    if (!zone) throw new NotFoundException('Zone not found');
    if (dto.name && dto.name !== zone.name) {
      const dup = await this.zoneGuardByName(zone.warehouseId, dto.name);
      if (dup) throw new ConflictException('Zone name already in use');
    }
    return this.prisma.zone.update({ where: { id: zoneId }, data: dto });
  }

  async deleteZone(zoneId: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return this.writeOr404('Zone', () =>
        drizzle.repository.deleteZone(drizzle.tenantId, zoneId),
      );
    }
    const drizzleZone = this.drizzleRead();
    const zone = drizzleZone
      ? await drizzleZone.repository.zoneDeleteGuard(drizzleZone.tenantId, zoneId)
      : await this.prisma.zone.findFirst({
          where: { id: zoneId },
          include: {
            racks: { select: { id: true } },
            bins: { select: { id: true } },
          },
        });
    if (!zone) throw new NotFoundException('Zone not found');
    if (zone.racks.length > 0) {
      throw new ConflictException('Cannot delete zone with existing racks');
    }
    if (zone.bins.length > 0) {
      throw new ConflictException('Cannot delete zone with assigned bins');
    }
    return this.prisma.zone.delete({ where: { id: zoneId } });
  }

  /* ── Rack CRUD ── */

  async listRacks(zoneId: string) {
    const drizzle = this.drizzleRead();
    if (drizzle) return drizzle.repository.listRacks(drizzle.tenantId, zoneId);
    return this.prisma.rack.findMany({
      where: { zoneId },
      include: { shelves: { include: { bins: true } } },
      orderBy: { name: 'asc' },
    });
  }

  async createRack(dto: CreateRackDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.createRack(drizzle.tenantId, {
        ...dto,
        zoneId: dto.zoneId!,
      });
    }
    const zone = await this.zoneGuardById(dto.zoneId!);
    if (!zone) throw new NotFoundException('Zone not found');
    const existing = await this.rackGuardByName(dto.zoneId!, dto.name);
    if (existing) throw new ConflictException('Rack name already exists in this zone');
    return this.prisma.rack.create({
      data: { zoneId: dto.zoneId!, name: dto.name, isActive: dto.isActive ?? true },
    });
  }

  async updateRack(rackId: string, dto: UpdateRackDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return this.writeOr404('Rack', () =>
        drizzle.repository.updateRack(drizzle.tenantId, rackId, dto),
      );
    }
    const rack = await this.rackGuardById(rackId);
    if (!rack) throw new NotFoundException('Rack not found');
    if (dto.name && dto.name !== rack.name) {
      const dup = await this.rackGuardByName(rack.zoneId, dto.name);
      if (dup) throw new ConflictException('Rack name already in use');
    }
    const updateData: any = {};
    if (dto.name !== undefined) updateData.name = dto.name;
    if (dto.isActive !== undefined) updateData.isActive = dto.isActive;
    if (dto.zoneId !== undefined) updateData.zoneId = dto.zoneId;
    return this.prisma.rack.update({ where: { id: rackId }, data: updateData });
  }

  async deleteRack(rackId: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return this.writeOr404('Rack', () =>
        drizzle.repository.deleteRack(drizzle.tenantId, rackId),
      );
    }
    const drizzleRack = this.drizzleRead();
    const rack = drizzleRack
      ? await drizzleRack.repository.rackDeleteGuard(drizzleRack.tenantId, rackId)
      : await this.prisma.rack.findFirst({
          where: { id: rackId },
          include: {
            shelves: { select: { id: true } },
            bins: { select: { id: true } },
          },
        });
    if (!rack) throw new NotFoundException('Rack not found');
    if (rack.shelves.length > 0) {
      throw new ConflictException('Cannot delete rack with existing shelves');
    }
    if (rack.bins.length > 0) {
      throw new ConflictException('Cannot delete rack with assigned bins');
    }
    return this.prisma.rack.delete({ where: { id: rackId } });
  }

  /* ── Shelf CRUD ── */

  async listShelves(rackId: string) {
    const drizzle = this.drizzleRead();
    if (drizzle) return drizzle.repository.listShelves(drizzle.tenantId, rackId);
    return this.prisma.shelf.findMany({
      where: { rackId },
      include: { bins: true },
      orderBy: { name: 'asc' },
    });
  }

  async createShelf(dto: CreateShelfDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.createShelf(drizzle.tenantId, {
        ...dto,
        rackId: dto.rackId!,
      });
    }
    const rack = await this.rackGuardById(dto.rackId!);
    if (!rack) throw new NotFoundException('Rack not found');
    const existing = await this.shelfGuardByName(dto.rackId!, dto.name);
    if (existing) throw new ConflictException('Shelf name already exists in this rack');
    return this.prisma.shelf.create({
      data: { rackId: dto.rackId!, name: dto.name, isActive: dto.isActive ?? true },
    });
  }

  async updateShelf(shelfId: string, dto: UpdateShelfDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return this.writeOr404('Shelf', () =>
        drizzle.repository.updateShelf(drizzle.tenantId, shelfId, dto),
      );
    }
    const shelf = await this.shelfGuardById(shelfId);
    if (!shelf) throw new NotFoundException('Shelf not found');
    if (dto.name && dto.name !== shelf.name) {
      const dup = await this.shelfGuardByName(shelf.rackId, dto.name);
      if (dup) throw new ConflictException('Shelf name already in use');
    }
    const updateData: any = {};
    if (dto.name !== undefined) updateData.name = dto.name;
    if (dto.isActive !== undefined) updateData.isActive = dto.isActive;
    if (dto.rackId !== undefined) updateData.rackId = dto.rackId;
    return this.prisma.shelf.update({ where: { id: shelfId }, data: updateData });
  }

  async deleteShelf(shelfId: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return this.writeOr404('Shelf', () =>
        drizzle.repository.deleteShelf(drizzle.tenantId, shelfId),
      );
    }
    const drizzleShelf = this.drizzleRead();
    const shelf = drizzleShelf
      ? await drizzleShelf.repository.shelfDeleteGuard(drizzleShelf.tenantId, shelfId)
      : await this.prisma.shelf.findFirst({
          where: { id: shelfId },
          include: { bins: { select: { id: true } } },
        });
    if (!shelf) throw new NotFoundException('Shelf not found');
    if (shelf.bins.length > 0) {
      throw new ConflictException('Cannot delete shelf with assigned bins');
    }
    return this.prisma.shelf.delete({ where: { id: shelfId } });
  }
}
