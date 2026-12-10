import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  StreamableFile,
} from '@nestjs/common';
import { IsBoolean, IsIn, IsOptional, IsString } from 'class-validator';
import { RequiresFeature } from '@ecomate/feature-flags';
import { Roles } from '../common/decorators/roles.decorator';
import { Public } from '../common/decorators/public.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import {
  TenantBackupService,
  type BackupScope,
} from './tenant-backup.service';

class CreateTenantBackupDto {
  @IsIn(['db_only', 'db_files'])
  scope: BackupScope;
}

class RestoreTenantBackupDto {
  @IsString()
  confirmSlug: string;

  @IsOptional()
  @IsIn(['db_only', 'db_files'])
  scope?: BackupScope;
}

class LockTenantBackupDto {
  @IsOptional()
  @IsBoolean()
  locked?: boolean;
}

/**
 * Tenant self-service backup. Every route is gated on the `db_backup`
 * plan feature and the admin/superadmin roles, except the ticket-bound
 * download: the short-lived HMAC ticket (tenant + backup bound, minted
 * by an admin above) is the credential there, following the existing
 * backup download-ticket pattern. The class-level feature gate still
 * applies to the download, so revoking the feature cuts off tickets.
 */
@RequiresFeature('db_backup')
@Controller('tenant-backup')
export class TenantBackupController {
  constructor(private readonly service: TenantBackupService) {}

  @Roles('admin', 'superadmin')
  @Post()
  create(@Body() dto: CreateTenantBackupDto, @CurrentUser() user: any) {
    return this.service.create(dto.scope, user);
  }

  @Roles('admin', 'superadmin')
  @Get()
  list() {
    return this.service.list();
  }

  // Declared before :id so `download` is not captured as an id.
  @Public()
  @Get('download')
  async download(@Query('ticket') ticket: string) {
    const { stream, filename, size } =
      await this.service.downloadByTicket(ticket);
    return new StreamableFile(stream as any, {
      type: 'application/octet-stream',
      disposition: `attachment; filename="${filename}"`,
      ...(size != null ? { length: size } : {}),
    });
  }

  @Roles('admin', 'superadmin')
  @Get(':id')
  get(@Param('id') id: string) {
    return this.service.get(id);
  }

  @Roles('admin', 'superadmin')
  @Delete(':id')
  remove(@Param('id') id: string, @CurrentUser() user: any) {
    return this.service.remove(id, user);
  }

  @Roles('admin', 'superadmin')
  @Post(':id/download-ticket')
  downloadTicket(@Param('id') id: string, @CurrentUser() user: any) {
    return this.service.createDownloadTicket(id, user);
  }

  @Roles('admin', 'superadmin')
  @Post(':id/restore')
  restore(
    @Param('id') id: string,
    @Body() dto: RestoreTenantBackupDto,
    @CurrentUser() user: any,
  ) {
    return this.service.requestRestore(id, dto, user);
  }

  @Roles('admin', 'superadmin')
  @Post(':id/lock')
  lock(
    @Param('id') id: string,
    @Body() dto: LockTenantBackupDto,
    @CurrentUser() user: any,
  ) {
    return this.service.setLocked(id, dto?.locked, user);
  }
}
