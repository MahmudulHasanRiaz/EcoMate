import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  ParseUUIDPipe,
  BadRequestException,
} from '@nestjs/common';
import { RequiresFeature } from '@ecomate/feature-flags';
import { Roles } from '../common/decorators/roles.decorator';
import {
  Permissions,
  PermissionsAny,
} from '../common/decorators/permissions.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { MarketingPlatformsService } from './marketing-platforms.service';
import { MarketingConnectionsService } from './marketing-connections.service';
import { MarketingSyncService } from './marketing-sync.service';
import { MarketingAttributionService } from './marketing-attribution.service';
import { MarketingOAuthAppsClient } from './oauth/marketing-oauth-apps.client';
import {
  CreateConnectionDto,
  UpdateConnectionDto,
  AddAdAccountDto,
  DiscoverAdAccountsDto,
  UpdateAdAccountDto,
  AttributionRebuildDto,
  UpdateCampaignDto,
  SetCampaignAliasesDto,
} from './dto/marketing.dto';

@Roles('superadmin', 'admin', 'employee')
@Controller('marketing')
@RequiresFeature('marketing_attribution')
export class MarketingController {
  constructor(
    private readonly platforms: MarketingPlatformsService,
    private readonly connections: MarketingConnectionsService,
    private readonly sync: MarketingSyncService,
    private readonly attribution: MarketingAttributionService,
    private readonly oauthApps: MarketingOAuthAppsClient,
  ) {}

  @Get('platforms')
  @PermissionsAny('view_marketing', 'manage_marketing')
  async listPlatforms() {
    const [platforms, availability] = await Promise.all([
      this.platforms.list(),
      this.oauthApps.availability(),
    ]);
    const configured = new Map(
      availability.map((a) => [a.provider, a.configured]),
    );
    // oauthEnabled (admin contract): per-platform, independently
    // config-gated; false/absent hides that platform's connect UI.
    return platforms.map((platform: any) => ({
      ...platform,
      oauthEnabled: configured.get(platform.slug) ?? false,
    }));
  }

  @Get('connections')
  @PermissionsAny('view_marketing', 'manage_marketing')
  listConnections(
    @Query('includeDisconnected') includeDisconnected?: string,
  ) {
    return this.connections.list(includeDisconnected === 'true');
  }

  @Post('connections')
  @Permissions('manage_marketing')
  createConnection(
    @Body() dto: CreateConnectionDto,
    @CurrentUser() user?: any,
  ) {
    return this.connections.create(dto, user?.sub);
  }

  @Get('connections/:id')
  @PermissionsAny('view_marketing', 'manage_marketing')
  getConnection(@Param('id', ParseUUIDPipe) id: string) {
    return this.connections.findOne(id);
  }

  @Put('connections/:id')
  @Permissions('manage_marketing')
  updateConnection(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateConnectionDto,
    @CurrentUser() user?: any,
  ) {
    return this.connections.update(id, dto, user?.sub);
  }

  @Post('connections/:id/disconnect')
  @Permissions('manage_marketing')
  disconnectConnection(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user?: any,
  ) {
    return this.connections.disconnect(id, user?.sub);
  }

  @Post('connections/:id/refresh')
  @Permissions('manage_marketing')
  async refreshConnection(@Param('id', ParseUUIDPipe) id: string) {
    const refreshed = await this.connections.refreshLongLivedToken(id);
    if (!refreshed) return null;
    // refreshLongLivedToken returns the internal row for
    // withTokenRefresh; never expose encrypted token fields over HTTP.
    const { accessTokenEnc, refreshTokenEnc, ...rest } = refreshed as any;
    return rest;
  }

  @Delete('connections/:id')
  @Permissions('manage_marketing')
  removeConnection(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user?: any,
  ) {
    return this.connections.remove(id, user?.sub);
  }

  @Get('ad-accounts')
  @PermissionsAny('view_marketing', 'manage_marketing')
  listAdAccounts(
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
    @Query('connectionId') connectionId?: string,
    @Query('includeInactive') includeInactive?: string,
    @Query('includeDisconnected') includeDisconnected?: string,
  ) {
    const p = this.parsePage(page, perPage);
    return this.connections.listAdAccountsPaginated(
      p.page,
      p.perPage,
      connectionId,
      includeInactive === 'true' || includeDisconnected === 'true',
    );
  }

  @Post('ad-accounts')
  @Permissions('manage_marketing')
  addAdAccount(
    @Body() dto: AddAdAccountDto,
    @CurrentUser() user?: any,
  ) {
    return this.connections.addAdAccount(dto, user?.sub);
  }

  @Post('ad-accounts/discover')
  @Permissions('manage_marketing')
  discoverAdAccounts(
    @Body() dto: DiscoverAdAccountsDto,
    @CurrentUser() user?: any,
  ) {
    return this.connections.discoverAdAccounts(dto, user?.sub);
  }

  @Get('ad-accounts/:id')
  @PermissionsAny('view_marketing', 'manage_marketing')
  getAdAccount(@Param('id', ParseUUIDPipe) id: string) {
    return this.connections.getAdAccount(id);
  }

  @Put('ad-accounts/:id')
  @Permissions('manage_marketing')
  updateAdAccount(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAdAccountDto,
  ) {
    return this.connections.updateAdAccount(id, dto);
  }

  @Post('ad-accounts/:id/sync')
  @Permissions('manage_marketing')
  syncAdAccount(@Param('id', ParseUUIDPipe) id: string) {
    return this.sync.syncAdAccount(id);
  }

  @Post('ad-accounts/:id/refresh')
  @Permissions('manage_marketing')
  refreshAdAccount(@Param('id', ParseUUIDPipe) id: string) {
    return this.sync.syncAdAccount(id, true);
  }

  @Post('ad-accounts/:id/disconnect')
  @Permissions('manage_marketing')
  disconnectAdAccount(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user?: any,
  ) {
    return this.connections.disconnectAdAccount(id, user?.sub);
  }

  @Delete('ad-accounts/:id')
  @Permissions('manage_marketing')
  removeAdAccount(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user?: any,
  ) {
    return this.connections.removeAdAccount(id, user?.sub);
  }

  @Get('campaigns')
  @PermissionsAny('view_marketing', 'manage_marketing')
  listCampaigns(
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
    @Query('adAccountId') adAccountId?: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
  ) {
    const p = this.parsePage(page, perPage);
    return this.connections.listCampaigns(
      p.page,
      p.perPage,
      adAccountId,
      status,
      search,
      fromDate,
      toDate,
    );
  }

  @Get('campaigns/:id')
  @PermissionsAny('view_marketing', 'manage_marketing')
  getCampaign(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
  ) {
    return this.connections.getCampaign(id, fromDate, toDate);
  }

  @Put('campaigns/:id')
  @Permissions('manage_marketing')
  updateCampaign(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCampaignDto,
  ) {
    return this.connections.updateCampaign(id, dto);
  }

  @Post('campaigns/:id/pause')
  @Permissions('manage_marketing')
  pauseCampaign(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user?: any,
  ) {
    return this.connections.pauseCampaign(id, user?.sub);
  }

  @Post('campaigns/:id/resume')
  @Permissions('manage_marketing')
  resumeCampaign(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user?: any,
  ) {
    return this.connections.resumeCampaign(id, user?.sub);
  }

  @Get('insights')
  @PermissionsAny('view_marketing', 'manage_marketing')
  listInsights(
    @Query('campaignId') campaignId?: string,
    @Query('adAccountId') adAccountId?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
  ) {
    const p = this.parsePage(page, perPage);
    return this.connections.listInsights(
      campaignId,
      adAccountId,
      fromDate,
      toDate,
      p.page,
      p.perPage,
    );
  }

  @Get('sessions')
  @PermissionsAny('view_marketing', 'manage_marketing')
  listSessions(
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
    @Query('utmCampaign') utmCampaign?: string,
  ) {
    const p = this.parsePage(page, perPage);
    return this.attribution.listSessions(p.page, p.perPage, utmCampaign);
  }

  @Get('attributions')
  @PermissionsAny('view_marketing', 'manage_marketing')
  listAttributions(
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
    @Query('campaignId') campaignId?: string,
  ) {
    const p = this.parsePage(page, perPage);
    return this.attribution.listAttributions(p.page, p.perPage, campaignId);
  }

  @Post('attribution/rebuild')
  @Permissions('manage_marketing')
  rebuildAttribution(
    @Body() dto: AttributionRebuildDto,
    @CurrentUser() user?: any,
  ) {
    return this.attribution.rebuildMissing(dto.fromDate, dto.toDate);
  }

  /**
   * utm_campaign → campaign aliases. Real utm values are hand-typed slugs that
   * rarely equal the ad platform's campaign name, so matching needs an explicit
   * operator mapping instead of guessing.
   */
  @Get('campaign-aliases')
  @PermissionsAny('view_marketing', 'manage_marketing')
  listCampaignAliases() {
    return this.attribution.listCampaignAliases();
  }

  @Put('campaign-aliases')
  @Permissions('manage_marketing')
  setCampaignAliases(@Body() dto: SetCampaignAliasesDto) {
    return this.attribution.setCampaignAliases(dto.aliases);
  }

  @Get('audit')
  @PermissionsAny('view_marketing', 'manage_marketing')
  listAudit(
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
  ) {
    const p = this.parsePage(page, perPage);
    return this.connections.listAudit(p.page, p.perPage);
  }

  private parsePage(page?: string, perPage?: string) {
    const p = page ? parseInt(page, 10) : 1;
    const pp = perPage ? parseInt(perPage, 10) : 20;
    if (isNaN(p) || p < 1) throw new BadRequestException('Invalid page');
    if (isNaN(pp) || pp < 1) throw new BadRequestException('Invalid perPage');
    return { page: p, perPage: pp };
  }
}