import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Patch,
  Param,
  Query,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { Public } from '../common/decorators/public.decorator';
import { MediaService } from '../media/media.service';
import { SkipSubscription } from '../tenancy/skip-subscription.decorator';
import { SkipTenant } from '../tenancy/skip-tenant.decorator';
import { runWithTenant } from '../tenancy/tenant-context';
import { InternalMediaMoveDto } from './dto/internal-media-move.dto';
import { InternalMediaQueryDto } from './dto/internal-media-query.dto';
import { InternalMediaRenameDto } from './dto/internal-media-rename.dto';
import { PlatformServiceTokenGuard } from './platform-service-token.guard';

/**
 * Platform → tenant media read/manage for the console library.
 *
 * The platform is the operator for every tenant it owns, so this
 * endpoint is service-token guarded and scoped to the explicit tenant
 * id + slug supplied by the control plane (same pattern as
 * InternalUsageController). Reads are operator-scoped; writes are the
 * platform operator acting on the tenant's library and are audit-logged
 * on the platform side (platform-api TenantMediaService).
 *
 * Move IS offered here and is a logical move (folder column only —
 * the URL never changes, so attached files keep working). Rename is
 * physical (storage object + URL change, extension kept) and is
 * refused while the file is attached. Upload is deliberately NOT
 * offered: as the platform operator there is no tenant user to
 * attribute it to, and storage limits are enforced in the tenant's
 * own admin — uploads stay there.
 */
@Controller('internal/media')
export class InternalMediaController {
  constructor(private readonly media: MediaService) {}

  /**
   * The DTO validators run under the global ValidationPipe in production,
   * but the service-token guard is the trust boundary here — refuse a
   * missing tenant before touching the database even if validation is
   * bypassed (same shape as InternalUsageController).
   */
  private requireTenant(query: InternalMediaQueryDto): void {
    if (!query?.tenantId || !query?.slug) {
      throw new BadRequestException('tenantId and slug are required');
    }
  }

  @Public()
  @SkipTenant()
  @SkipSubscription()
  @UseGuards(PlatformServiceTokenGuard)
  @Get()
  async list(@Query() query: InternalMediaQueryDto) {
    this.requireTenant(query);
    return runWithTenant(
      { tenantId: query.tenantId, slug: query.slug, status: 'active' },
      () =>
        this.media.listForOperator(query.tenantId, {
          search: query.q,
          type: query.type,
          category: query.category,
          folder: query.folder,
          page: query.page,
          perPage: query.perPage,
        }),
    );
  }

  // NOTE: 'folders' must be declared BEFORE ':id' or it matches the
  // :id route.
  @Public()
  @SkipTenant()
  @SkipSubscription()
  @UseGuards(PlatformServiceTokenGuard)
  @Get('folders')
  async folders(@Query() query: InternalMediaQueryDto) {
    this.requireTenant(query);
    return runWithTenant(
      { tenantId: query.tenantId, slug: query.slug, status: 'active' },
      () => this.media.foldersForOperator(query.tenantId),
    );
  }

  @Public()
  @SkipTenant()
  @SkipSubscription()
  @UseGuards(PlatformServiceTokenGuard)
  @Get(':id')
  async detail(
    @Param('id') id: string,
    @Query() query: InternalMediaQueryDto,
  ) {
    this.requireTenant(query);
    return runWithTenant(
      { tenantId: query.tenantId, slug: query.slug, status: 'active' },
      () => this.media.detailForOperator(query.tenantId, id),
    );
  }

  @Public()
  @SkipTenant()
  @SkipSubscription()
  @UseGuards(PlatformServiceTokenGuard)
  @Get(':id/content')
  async content(
    @Param('id') id: string,
    @Query() query: InternalMediaQueryDto,
  ) {
    this.requireTenant(query);
    const { bytes, mimeType, filename } = await runWithTenant(
      { tenantId: query.tenantId, slug: query.slug, status: 'active' },
      () => this.media.contentForOperator(id),
    );
    const safeName = filename.replace(/["\\\r\n]/g, '_').slice(0, 200);
    return new StreamableFile(bytes, {
      type: mimeType,
      disposition: `inline; filename="${safeName}"`,
      length: bytes.byteLength,
    });
  }

  @Public()
  @SkipTenant()
  @SkipSubscription()
  @UseGuards(PlatformServiceTokenGuard)
  @Patch(':id/move')
  async move(
    @Param('id') id: string,
    @Query() query: InternalMediaQueryDto,
    @Body() dto: InternalMediaMoveDto,
  ) {
    this.requireTenant(query);
    return runWithTenant(
      { tenantId: query.tenantId, slug: query.slug, status: 'active' },
      () => this.media.moveForOperator(query.tenantId, id, dto.folder),
    );
  }

  @Public()
  @SkipTenant()
  @SkipSubscription()
  @UseGuards(PlatformServiceTokenGuard)
  @Patch(':id/rename')
  async rename(
    @Param('id') id: string,
    @Query() query: InternalMediaQueryDto,
    @Body() dto: InternalMediaRenameDto,
  ) {
    this.requireTenant(query);
    return runWithTenant(
      { tenantId: query.tenantId, slug: query.slug, status: 'active' },
      () => this.media.renameForOperator(query.tenantId, id, dto.filename),
    );
  }

  @Public()
  @SkipTenant()
  @SkipSubscription()
  @UseGuards(PlatformServiceTokenGuard)
  @Delete(':id')
  async remove(
    @Param('id') id: string,
    @Query() query: InternalMediaQueryDto & { force?: string },
  ) {
    this.requireTenant(query);
    return runWithTenant(
      { tenantId: query.tenantId, slug: query.slug, status: 'active' },
      () => this.media.remove(id, query.force === 'true' || query.force === '1'),
    );
  }
}
