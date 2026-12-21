import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { IsIn, IsInt, IsOptional, IsString } from 'class-validator';
import { RequiresFeature } from '@ecomate/feature-flags';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { TenantMigrationService } from './tenant-migration.service';
import { MigrationDataPlaneService } from './migration-data-plane.service';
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


class PassphraseDto {
  @IsString()
  passphrase: string;

  @IsOptional()
  @IsIn(['replace', 'merge'])
  mode?: 'replace' | 'merge';
}

class UploadChunkDto {
  @IsInt()
  index: number;

  @IsInt()
  totalBytes: number;

  @IsString()
  sha256: string;

  @IsString()
  dataBase64: string;
}

class DeltaFetchDto {
  @IsString()
  since: string;

  @IsString()
  passphrase: string;
}

class DeltaApplyDto {
  @IsString()
  packageBase64: string;

  @IsString()
  passphrase: string;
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
  constructor(
    private readonly service: TenantMigrationService,
    private readonly dataPlane: MigrationDataPlaneService,
  ) {}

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

  @Post(':id/export')
  exportPackage(@Param('id') id: string, @Body() dto: PassphraseDto) {
    return this.dataPlane.exportPackage(id, dto.passphrase);
  }

  @Get(':id/package/chunks/:index')
  packageChunk(@Param('id') id: string, @Param('index') index: string) {
    return this.dataPlane.packageChunk(id, Number(index));
  }

  @Post(':id/upload/chunks')
  uploadChunk(@Param('id') id: string, @Body() dto: UploadChunkDto) {
    return this.dataPlane.uploadChunk(
      id,
      dto.index,
      dto.totalBytes,
      dto.sha256,
      dto.dataBase64,
    );
  }

  @Get(':id/upload')
  uploadStatus(@Param('id') id: string) {
    return this.dataPlane.uploadStatus(id);
  }

  @Post(':id/import')
  importPackage(@Param('id') id: string, @Body() dto: PassphraseDto) {
    return this.dataPlane.importPackage(id, dto.passphrase, dto.mode);
  }

  @Post(':id/rollback')
  rollback(@Param('id') id: string) {
    return this.dataPlane.rollback(id);
  }

  @Post(':id/delta/start')
  deltaStart(@Param('id') id: string) {
    return this.dataPlane.startDeltaCapture(id);
  }

  @Post(':id/delta/stop')
  deltaStop(@Param('id') id: string) {
    return this.dataPlane.stopDeltaCapture(id);
  }

  @Post(':id/delta/fetch')
  deltaFetch(@Param('id') id: string, @Body() dto: DeltaFetchDto) {
    return this.dataPlane.fetchDelta(id, dto.since, dto.passphrase);
  }

  @Post(':id/delta/apply')
  deltaApply(@Param('id') id: string, @Body() dto: DeltaApplyDto) {
    return this.dataPlane.applyDelta(id, dto.packageBase64, dto.passphrase);
  }

  @Post(':id/cutover')
  cutover(@Param('id') id: string) {
    return this.dataPlane.cutover(id);
  }
}
