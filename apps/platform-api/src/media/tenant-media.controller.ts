import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Query,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { CurrentPlatformUser } from '../auth/current-platform-user.decorator';
import { CentralSessionAuthGuard } from '../auth/central-session-auth.guard';
import { READ_ROLES, Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { MoveTenantMediaDto } from './dto/move-tenant-media.dto';
import { RenameTenantMediaDto } from './dto/rename-tenant-media.dto';
import { TenantMediaService } from './tenant-media.service';

/**
 * Operator tenant media library. Reads follow the platform READ_ROLES
 * convention; writes are SUPERADMIN/BILLING (same as the platform
 * library). The tenant id in the path is the PLATFORM tenant id — the
 * service resolves it against the platform database first, so an
 * operator can only browse tenants the platform owns.
 *
 * There is no upload route here by design: tenant folders are the
 * tenant library's own (see the backend internal controller), and
 * uploads stay in the tenant's own admin. Bytes are served through
 * the authenticated content route below — tenant files are NOT
 * public, so the console fetches them with its operator session
 * instead of <img>-ing a public URL.
 */
@Controller('media/tenants')
@UseGuards(CentralSessionAuthGuard, RolesGuard)
export class TenantMediaController {
  constructor(private readonly tenantMedia: TenantMediaService) {}

  @Get(':tenantId')
  @Roles(...READ_ROLES)
  list(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Query('q') q?: string,
    @Query('type') type?: string,
    @Query('category') category?: string,
    @Query('folder') folder?: string,
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
  ) {
    return this.tenantMedia.list(tenantId, {
      q,
      type,
      category,
      folder,
      page: page === undefined ? undefined : Number(page),
      perPage: perPage === undefined ? undefined : Number(perPage),
    });
  }

  // NOTE: 'folders' must be declared BEFORE ':tenantId/:id' or a
  // folder listing would match the :id route.
  @Get(':tenantId/folders')
  @Roles(...READ_ROLES)
  folders(@Param('tenantId', ParseUUIDPipe) tenantId: string) {
    return this.tenantMedia.folders(tenantId);
  }

  @Get(':tenantId/:id')
  @Roles(...READ_ROLES)
  detail(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.tenantMedia.detail(tenantId, id);
  }

  @Get(':tenantId/:id/content')
  @Roles(...READ_ROLES)
  async content(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const { bytes, mimeType, filename } = await this.tenantMedia.content(
      tenantId,
      id,
    );
    const safeName = filename.replace(/["\\\r\n]/g, '_').slice(0, 200);
    return new StreamableFile(bytes, {
      type: mimeType,
      disposition: `inline; filename="${safeName}"`,
      length: bytes.byteLength,
    });
  }

  @Patch(':tenantId/:id/move')
  @Roles('SUPERADMIN', 'BILLING')
  move(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: MoveTenantMediaDto,
    @CurrentPlatformUser() user?: { id: string },
  ) {
    return this.tenantMedia.move(tenantId, id, dto.folder, user?.id);
  }

  @Patch(':tenantId/:id/rename')
  @Roles('SUPERADMIN', 'BILLING')
  rename(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RenameTenantMediaDto,
    @CurrentPlatformUser() user?: { id: string },
  ) {
    return this.tenantMedia.rename(tenantId, id, dto.filename, user?.id);
  }

  @Delete(':tenantId/:id')
  @Roles('SUPERADMIN', 'BILLING')
  async remove(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('force') force?: string,
    @CurrentPlatformUser() user?: { id: string },
  ) {
    return this.tenantMedia.delete(
      tenantId,
      id,
      force === 'true' || force === '1',
      user?.id,
    );
  }
}
