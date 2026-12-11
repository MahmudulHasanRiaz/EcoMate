import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
} from '@nestjs/common';
import { WarehousesService } from './warehouses.service';
import { Permissions } from '../common/decorators/permissions.decorator';
import { RequiresFeature } from '@ecomate/feature-flags';
import { RequiresLimit } from '../entitlements/requires-limit.decorator';
import { Roles } from '../common/decorators/roles.decorator';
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

/**
 * Warehouse management is the admin_warehouses plan feature. Every
 * WRITE below (warehouse, bin, zone, rack and shelf create/update/
 * delete) is feature-gated; previously only the admin sidebar hid the
 * screens and any tenant could manage warehouses through the API.
 *
 * Reads deliberately stay role-gated only: GET /warehouses (and the
 * bin/hierarchy lists) are operational dependencies of POS showroom
 * selection, packing, purchases, transfers and order flows, and a
 * single-location tenant without the feature still has its default
 * warehouse row to read. Gating reads would break those flows for
 * tenants who never bought multi-warehouse management.
 *
 * The dependency re-states admin_inventory (the catalogue parent of
 * admin_warehouses) because the FeatureGuard enforces dependencies.
 *
 * POST /warehouses additionally carries the plan's `warehouses` count
 * limit (console-configurable, absent = unlimited). Only creation is
 * refused at/over the cap — existing warehouses keep working, so a
 * tenant already over a newly set limit is grandfathered.
 */
@Controller('warehouses')
export class WarehousesController {
  constructor(private readonly svc: WarehousesService) {}

  @Roles('superadmin', 'admin', 'employee', 'cashier')
  @Get()
  findAll(@Query('type') type?: string) {
    return this.svc.findAll(type);
  }

  @Roles('superadmin', 'admin', 'employee', 'cashier')
  @Get('bin-locations')
  findAllBinLocations(
    @Query('warehouseId') warehouseId?: string,
    @Query('search') search?: string,
    @Query('isActive') isActive?: string,
    @Query('zoneId') zoneId?: string,
    @Query('rackId') rackId?: string,
    @Query('shelfId') shelfId?: string,
  ) {
    return this.svc.findAllBins(warehouseId, search, isActive, zoneId, rackId, shelfId);
  }

  @Roles('superadmin', 'admin', 'employee', 'cashier')
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.svc.findOne(id);
  }

  @RequiresFeature('admin_warehouses', 'admin_inventory')
  @RequiresLimit('warehouses')
  @Post()
  @Permissions('create_warehouses')
  create(@Body() dto: CreateWarehouseDto) {
    return this.svc.create(dto);
  }

  @RequiresFeature('admin_warehouses', 'admin_inventory')
  @Put(':id')
  @Permissions('edit_warehouses')
  update(@Param('id') id: string, @Body() dto: UpdateWarehouseDto) {
    return this.svc.update(id, dto);
  }

  @RequiresFeature('admin_warehouses', 'admin_inventory')
  @Delete(':id')
  @Permissions('delete_warehouses')
  remove(@Param('id') id: string) {
    return this.svc.remove(id);
  }

  /* ── Bin Locations ── */

  @Roles('superadmin', 'admin', 'employee', 'cashier')
  @Get(':id/bin-locations')
  listBinLocations(@Param('id') warehouseId: string) {
    return this.svc.listBinLocations(warehouseId);
  }

  @RequiresFeature('admin_warehouses', 'admin_inventory')
  @Post(':id/bin-locations')
  @Roles('superadmin', 'admin', 'employee')
  createBinLocation(
    @Param('id') warehouseId: string,
    @Body() dto: CreateBinLocationDto,
  ) {
    return this.svc.createBinLocation(warehouseId, dto);
  }

  @RequiresFeature('admin_warehouses', 'admin_inventory')
  @Put(':id/bin-locations/:binId')
  @Roles('superadmin', 'admin', 'employee')
  updateBinLocation(
    @Param('binId') binId: string,
    @Body() dto: UpdateBinLocationDto,
  ) {
    return this.svc.updateBinLocation(binId, dto);
  }

  @RequiresFeature('admin_warehouses', 'admin_inventory')
  @Delete(':id/bin-locations/:binId')
  @Roles('superadmin', 'admin', 'employee')
  deleteBinLocation(@Param('binId') binId: string) {
    return this.svc.deleteBinLocation(binId);
  }

  /* ── Zones ── */

  @Roles('superadmin', 'admin', 'employee', 'cashier')
  @Get(':id/zones')
  listZones(@Param('id') warehouseId: string) {
    return this.svc.listZones(warehouseId);
  }

  @RequiresFeature('admin_warehouses', 'admin_inventory')
  @Post(':id/zones')
  @Roles('superadmin', 'admin', 'employee')
  createZone(
    @Param('id') warehouseId: string,
    @Body() dto: CreateZoneDto,
  ) {
    return this.svc.createZone(warehouseId, dto);
  }

  @RequiresFeature('admin_warehouses', 'admin_inventory')
  @Put(':id/zones/:zoneId')
  @Roles('superadmin', 'admin', 'employee')
  updateZone(
    @Param('zoneId') zoneId: string,
    @Body() dto: UpdateZoneDto,
  ) {
    return this.svc.updateZone(zoneId, dto);
  }

  @RequiresFeature('admin_warehouses', 'admin_inventory')
  @Delete(':id/zones/:zoneId')
  @Roles('superadmin', 'admin', 'employee')
  deleteZone(@Param('zoneId') zoneId: string) {
    return this.svc.deleteZone(zoneId);
  }

  /* ── Racks ── */

  @Roles('superadmin', 'admin', 'employee', 'cashier')
  @Get(':id/zones/:zoneId/racks')
  listRacks(@Param('zoneId') zoneId: string) {
    return this.svc.listRacks(zoneId);
  }

  @RequiresFeature('admin_warehouses', 'admin_inventory')
  @Post(':id/zones/:zoneId/racks')
  @Roles('superadmin', 'admin', 'employee')
  createRack(
    @Param('zoneId') zoneId: string,
    @Body() dto: CreateRackDto,
  ) {
    return this.svc.createRack({ ...dto, zoneId });
  }

  @RequiresFeature('admin_warehouses', 'admin_inventory')
  @Put(':id/zones/:zoneId/racks/:rackId')
  @Roles('superadmin', 'admin', 'employee')
  updateRack(
    @Param('rackId') rackId: string,
    @Body() dto: UpdateRackDto,
  ) {
    return this.svc.updateRack(rackId, dto);
  }

  @RequiresFeature('admin_warehouses', 'admin_inventory')
  @Delete(':id/zones/:zoneId/racks/:rackId')
  @Roles('superadmin', 'admin', 'employee')
  deleteRack(@Param('rackId') rackId: string) {
    return this.svc.deleteRack(rackId);
  }

  /* ── Shelves ── */

  @Roles('superadmin', 'admin', 'employee', 'cashier')
  @Get(':id/zones/:zoneId/racks/:rackId/shelves')
  listShelves(@Param('rackId') rackId: string) {
    return this.svc.listShelves(rackId);
  }

  @RequiresFeature('admin_warehouses', 'admin_inventory')
  @Post(':id/zones/:zoneId/racks/:rackId/shelves')
  @Roles('superadmin', 'admin', 'employee')
  createShelf(
    @Param('rackId') rackId: string,
    @Body() dto: CreateShelfDto,
  ) {
    return this.svc.createShelf({ ...dto, rackId });
  }

  @RequiresFeature('admin_warehouses', 'admin_inventory')
  @Put(':id/zones/:zoneId/racks/:rackId/shelves/:shelfId')
  @Roles('superadmin', 'admin', 'employee')
  updateShelf(
    @Param('shelfId') shelfId: string,
    @Body() dto: UpdateShelfDto,
  ) {
    return this.svc.updateShelf(shelfId, dto);
  }

  @RequiresFeature('admin_warehouses', 'admin_inventory')
  @Delete(':id/zones/:zoneId/racks/:rackId/shelves/:shelfId')
  @Roles('superadmin', 'admin', 'employee')
  deleteShelf(@Param('shelfId') shelfId: string) {
    return this.svc.deleteShelf(shelfId);
  }
}
