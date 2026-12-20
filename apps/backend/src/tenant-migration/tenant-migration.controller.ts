import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { IsIn, IsInt, IsOptional, IsString } from 'class-validator';
import { RequiresFeature } from '@ecomate/feature-flags';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { TenantMigrationService } from './tenant-migration.service';
import { MIGRATION_FEATURE_KEY } from './migration-protocol';

class CreateMigrationDto {
  @IsIn(['export', 'import'])
  direction: 'export' | 'import';

  @IsOptional()
  @IsIn(['replace', 'merge'])
  mode?: 'replace' | 'merge';

  @IsOptional()
  @IsIn(['online', 'file'])
  transport?: 'online' | 'file';

  @IsOptional()
  @IsInt()
  validityHours?: number;
}

class ExtendLinkDto {
  @IsInt()
  validityHours: number;
}

class ClaimDto {
  @IsString()
  token: string;
}

/**
 * Store migration beside Backup. Default locked in every plan/package
 * (`store_migration` is granted to no plan by default); unlock is a
 * per-subscription grant/override. Only the tenant Super Admin may run
 * any of it — plain admin is deliberately not enough (Boss 2026-12-21).
 */
@RequiresFeature(MIGRATION_FEATURE_KEY)
@Roles('superadmin')
@Controller('tenant-migration')
export class TenantMigrationController {
  constructor(private readonly service: TenantMigrationService) {}

  @Get()
  list() {
    return this.service.list();
  }

  @Post()
  create(@Body() dto: CreateMigrationDto, @CurrentUser() user: any) {
    return this.service.create(dto, user);
  }

  @Post('links/:id/extend')
  extend(@Param('id') id: string, @Body() dto: ExtendLinkDto) {
    return this.service.extendLink(id, dto.validityHours);
  }

  @Post('links/:id/revoke')
  revoke(@Param('id') id: string) {
    return this.service.revokeLink(id);
  }

  @Post('claim')
  claim(@Body() dto: ClaimDto) {
    return this.service.claim(dto.token);
  }
}
