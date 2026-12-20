import { Inject, Injectable, NotFoundException, BadRequestException, Optional } from '@nestjs/common';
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
import { SHADOW_COMPARE, type ShadowCompareService } from '../database/shadow';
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
  } {
    const tenantId = getTenantContext()?.tenantId;
    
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
  } {
    
    const tenantId = getTenantContext()?.tenantId;
    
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
    
    const tenantId = getTenantContext()?.tenantId;
    if (!tenantId) throw new Error('Tenant context required for Drizzle path');
    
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
    {
      return drizzle.repository.findAll(drizzle.tenantId, type);
    }
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const warehouse = (await drizzle.repository.findOne(drizzle.tenantId, id));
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
    {
      return drizzle.repository.createWarehouse(drizzle.tenantId, {
        ...dto,
        slug,
      });
    }
  }

  async update(id: string, dto: UpdateWarehouseDto) {
    const drizzle = this.drizzleWrite();
    {
      return this.writeOr404('Warehouse', () =>
        drizzle.repository.updateWarehouse(drizzle.tenantId, id, dto),
      );
    }
  }

  async remove(id: string) {
    const drizzle = this.drizzleWrite();
    {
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
  }

  /* ── Bin Locations ── */

  async findAllBins(warehouseId?: string, search?: string, isActive?: string, zoneId?: string, rackId?: string, shelfId?: string) {
    const drizzle = this.drizzleRead();
    {
      return drizzle.repository.findAllBins(drizzle.tenantId, {
        warehouseId, search, isActive, zoneId, rackId, shelfId,
      });
    }
  }

  async listBinLocations(warehouseId: string) {
    const drizzle = this.drizzleRead();
    {
      return drizzle.repository.listBinLocations(drizzle.tenantId, warehouseId);
    }
  }

  async createBinLocation(warehouseId: string, dto: CreateBinLocationDto) {
    const drizzle = this.drizzleWrite();
    {
      return drizzle.repository.createBinLocation(
        drizzle.tenantId,
        warehouseId,
        dto,
      );
    }
  }

  // PINNED on Prisma (packet18a): stock-adjacent warehouse move of a
  // bin that physical-inventory/reservation rows may reference.
  // 'warehouses.writes' does NOT flip this method (test-pinned).
  async updateBinLocation(binId: string, dto: UpdateBinLocationDto) {
    const drizzle = this.drizzleBinManage();
    {
      return drizzle.repository.updateBinLocation(
        drizzle.tenantId, binId, dto,
      );
    }
  }

  // Packet35-B: 'warehouses.bin-manage' flips this method;
  // 'warehouses.writes' alone does NOT (test-pinned).
  async deleteBinLocation(binId: string) {
    const drizzle = this.drizzleBinManage();
    {
      return drizzle.repository.deleteBinLocation(drizzle.tenantId, binId);
    }
  }


  /* Packet14-E guard-read selection: same closure, Prisma fallback
   * byte-identical when off. Writes below stay on Prisma. */
  
  
  
  
  
  

  /* ── Zone CRUD ── */

  async listZones(warehouseId: string) {
    const drizzle = this.drizzleRead();
    return drizzle.repository.listZones(drizzle.tenantId, warehouseId);
  }

  async createZone(warehouseId: string, dto: CreateZoneDto) {
    const drizzle = this.drizzleWrite();
    {
      return drizzle.repository.createZone(drizzle.tenantId, warehouseId, dto);
    }
  }

  async updateZone(zoneId: string, dto: UpdateZoneDto) {
    const drizzle = this.drizzleWrite();
    {
      return this.writeOr404('Zone', () =>
        drizzle.repository.updateZone(drizzle.tenantId, zoneId, dto),
      );
    }
  }

  async deleteZone(zoneId: string) {
    const drizzle = this.drizzleWrite();
    {
      return this.writeOr404('Zone', () =>
        drizzle.repository.deleteZone(drizzle.tenantId, zoneId),
      );
    }
  }

  /* ── Rack CRUD ── */

  async listRacks(zoneId: string) {
    const drizzle = this.drizzleRead();
    return drizzle.repository.listRacks(drizzle.tenantId, zoneId);
  }

  async createRack(dto: CreateRackDto) {
    const drizzle = this.drizzleWrite();
    {
      return drizzle.repository.createRack(drizzle.tenantId, {
        ...dto,
        zoneId: dto.zoneId!,
      });
    }
  }

  async updateRack(rackId: string, dto: UpdateRackDto) {
    const drizzle = this.drizzleWrite();
    {
      return this.writeOr404('Rack', () =>
        drizzle.repository.updateRack(drizzle.tenantId, rackId, dto),
      );
    }
  }

  async deleteRack(rackId: string) {
    const drizzle = this.drizzleWrite();
    {
      return this.writeOr404('Rack', () =>
        drizzle.repository.deleteRack(drizzle.tenantId, rackId),
      );
    }
  }

  /* ── Shelf CRUD ── */

  async listShelves(rackId: string) {
    const drizzle = this.drizzleRead();
    return drizzle.repository.listShelves(drizzle.tenantId, rackId);
  }

  async createShelf(dto: CreateShelfDto) {
    const drizzle = this.drizzleWrite();
    {
      return drizzle.repository.createShelf(drizzle.tenantId, {
        ...dto,
        rackId: dto.rackId!,
      });
    }
  }

  async updateShelf(shelfId: string, dto: UpdateShelfDto) {
    const drizzle = this.drizzleWrite();
    {
      return this.writeOr404('Shelf', () =>
        drizzle.repository.updateShelf(drizzle.tenantId, shelfId, dto),
      );
    }
  }

  async deleteShelf(shelfId: string) {
    const drizzle = this.drizzleWrite();
    {
      return this.writeOr404('Shelf', () =>
        drizzle.repository.deleteShelf(drizzle.tenantId, shelfId),
      );
    }
  }
}
