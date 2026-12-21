import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { CurrentPlatformUser } from '../auth/current-platform-user.decorator';
import { CentralSessionAuthGuard } from '../auth/central-session-auth.guard';
import { READ_ROLES, Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { AddOnsService } from './add-ons.service';
import {
  AttachAddOnDto,
  ConvertFeatureDto,
  CreateAddOnDto,
  DetachAddOnDto,
  UpdateAddOnDto,
  UpdateTenantAddOnPricingDto,
} from './dto/add-on.dto';

/** Add-on admin CRUD + tenant attach/detach (design §7, §10). */
@Controller()
@UseGuards(CentralSessionAuthGuard, RolesGuard)
export class AddOnsController {
  constructor(private readonly addOns: AddOnsService) {}

  @Get('add-ons')
  @Roles(...READ_ROLES)
  list(
    @Query('includeInactive') includeInactive?: string,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.addOns.list(includeInactive === 'true', user);
  }

  @Post('add-ons')
  @Roles('SUPERADMIN', 'BILLING')
  create(
    @Body() dto: CreateAddOnDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.addOns.create(dto, user?.id, user);
  }

  @Post('add-ons/from-feature')
  @Roles('SUPERADMIN', 'BILLING')
  convertFromFeature(
    @Body() dto: ConvertFeatureDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.addOns.convertFromFeature(dto, user?.id, user);
  }

  @Patch('add-ons/:id')
  @Roles('SUPERADMIN', 'BILLING')
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAddOnDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.addOns.update(id, dto, user?.id, user);
  }

  @Post('add-ons/:id/archive')
  @Roles('SUPERADMIN', 'BILLING')
  archive(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.addOns.archive(id, user?.id, user);
  }

  @Get('add-ons/:id/attached-tenants')
  @Roles(...READ_ROLES)
  attachedTenants(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.addOns.attachedTenants(id, user);
  }

  @Get('tenants/:id/add-ons')
  @Roles(...READ_ROLES)
  listAttached(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.addOns.listAttached(id, user);
  }

  @Post('tenants/:id/add-ons/:addOnId/attach')
  @Roles('SUPERADMIN', 'BILLING')
  attach(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('addOnId', ParseUUIDPipe) addOnId: string,
    @Body() dto: AttachAddOnDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.addOns.attach(id, addOnId, dto, user?.id, user);
  }

  @Post('tenants/:id/add-ons/:addOnId/confirm')
  @Roles('SUPERADMIN', 'BILLING')
  confirm(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('addOnId', ParseUUIDPipe) addOnId: string,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.addOns.confirm(id, addOnId, user?.id, user);
  }

  @Patch('tenants/:id/add-ons/:addOnId/pricing')
  @Roles('SUPERADMIN', 'BILLING')
  updateTenantPricing(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('addOnId', ParseUUIDPipe) addOnId: string,
    @Body() dto: UpdateTenantAddOnPricingDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.addOns.updateTenantPricing(id, addOnId, dto, user?.id, user);
  }

  @Delete('tenants/:id/add-ons/:addOnId')
  @Roles('SUPERADMIN', 'BILLING')
  detach(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('addOnId', ParseUUIDPipe) addOnId: string,
    @Body() dto: DetachAddOnDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.addOns.detach(id, addOnId, dto ?? {}, user?.id, user);
  }
}
