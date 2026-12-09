/**
 * Marketing entity operations (Boss 2026-12-09): campaign/ad-set/ad
 * on-off, spend by date range per level, product assignment per level
 * with auto-detect suggestions. Gating matches MarketingController
 * (same roles + marketing_attribution feature).
 *
 *   POST   /marketing/campaigns/:id/status   { status: ACTIVE|PAUSED }
 *   POST   /marketing/ad-sets/:id/status
 *   POST   /marketing/ads/:id/status
 *   POST   /marketing/{ad-sets|ads}/:id/pause|resume (admin aliases)
 *   PUT    /marketing/{campaigns|ad-sets|ads}/:id/product { productId|null }
 *          (singular admin-cell assignment; multi via /products)
 *   GET    /marketing/spend?level=campaign|adset|ad&fromDate&toDate&adAccountId
 *   GET    /marketing/{campaigns|ad-sets|ads}/:id/products
 *   POST   /marketing/{campaigns|ad-sets|ads}/:id/products { productIds[] }
 *   DELETE /marketing/{campaigns|ad-sets|ads}/:id/products/:productId
 *   GET    /marketing/{campaigns|ad-sets|ads}/:id/products/suggestions
 *   POST   /marketing/{campaigns|ad-sets|ads}/:id/products/auto-assign
 */
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { RequiresFeature } from '@ecomate/feature-flags';
import { Roles } from '../common/decorators/roles.decorator';
import {
  Permissions,
  PermissionsAny,
} from '../common/decorators/permissions.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import {
  MarketingEntitiesService,
  type MarketingEntityLevel,
} from './marketing-entities.service';
import {
  AssignProductsDto,
  AssignSingleProductDto,
  SetEntityStatusDto,
} from './dto/marketing.dto';

@Roles('superadmin', 'admin', 'employee')
@Controller('marketing')
@RequiresFeature('marketing_attribution')
export class MarketingEntitiesController {
  constructor(private readonly entities: MarketingEntitiesService) {}

  // ── On / off ────────────────────────────────────────────────────────

  @Post('campaigns/:id/status')
  @Permissions('manage_marketing')
  campaignStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetEntityStatusDto,
    @CurrentUser() user?: any,
  ) {
    return this.entities.setEntityStatus('campaign', id, dto.status, user?.sub);
  }

  @Post('ad-sets/:id/status')
  @Permissions('manage_marketing')
  adSetStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetEntityStatusDto,
    @CurrentUser() user?: any,
  ) {
    return this.entities.setEntityStatus('adset', id, dto.status, user?.sub);
  }

  @Post('ads/:id/status')
  @Permissions('manage_marketing')
  adStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetEntityStatusDto,
    @CurrentUser() user?: any,
  ) {
    return this.entities.setEntityStatus('ad', id, dto.status, user?.sub);
  }

  // ── Spend ───────────────────────────────────────────────────────────

  @Get('spend')
  @PermissionsAny('view_marketing', 'manage_marketing')
  spend(
    @Query('level') level?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('adAccountId') adAccountId?: string,
  ) {
    return this.entities.spendByLevel(
      this.requireLevel(level ?? 'campaign'),
      fromDate,
      toDate,
      adAccountId,
    );
  }

  // ── Product assignment ──────────────────────────────────────────────

  @Get('campaigns/:id/products')
  @PermissionsAny('view_marketing', 'manage_marketing')
  campaignProducts(@Param('id', ParseUUIDPipe) id: string) {
    return this.entities.listAssignments('campaign', id);
  }

  @Get('ad-sets/:id/products')
  @PermissionsAny('view_marketing', 'manage_marketing')
  adSetProducts(@Param('id', ParseUUIDPipe) id: string) {
    return this.entities.listAssignments('adset', id);
  }

  @Get('ads/:id/products')
  @PermissionsAny('view_marketing', 'manage_marketing')
  adProducts(@Param('id', ParseUUIDPipe) id: string) {
    return this.entities.listAssignments('ad', id);
  }

  @Post('campaigns/:id/products')
  @Permissions('manage_marketing')
  assignCampaignProducts(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AssignProductsDto,
    @CurrentUser() user?: any,
  ) {
    return this.entities.assignProducts('campaign', id, dto.productIds, user?.sub);
  }

  @Post('ad-sets/:id/products')
  @Permissions('manage_marketing')
  assignAdSetProducts(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AssignProductsDto,
    @CurrentUser() user?: any,
  ) {
    return this.entities.assignProducts('adset', id, dto.productIds, user?.sub);
  }

  @Post('ads/:id/products')
  @Permissions('manage_marketing')
  assignAdProducts(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AssignProductsDto,
    @CurrentUser() user?: any,
  ) {
    return this.entities.assignProducts('ad', id, dto.productIds, user?.sub);
  }

  @Delete('campaigns/:id/products/:productId')
  @Permissions('manage_marketing')
  unassignCampaignProduct(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('productId', ParseUUIDPipe) productId: string,
    @CurrentUser() user?: any,
  ) {
    return this.entities.unassignProduct('campaign', id, productId, user?.sub);
  }

  @Delete('ad-sets/:id/products/:productId')
  @Permissions('manage_marketing')
  unassignAdSetProduct(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('productId', ParseUUIDPipe) productId: string,
    @CurrentUser() user?: any,
  ) {
    return this.entities.unassignProduct('adset', id, productId, user?.sub);
  }

  @Delete('ads/:id/products/:productId')
  @Permissions('manage_marketing')
  unassignAdProduct(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('productId', ParseUUIDPipe) productId: string,
    @CurrentUser() user?: any,
  ) {
    return this.entities.unassignProduct('ad', id, productId, user?.sub);
  }

  @Get('campaigns/:id/products/suggestions')
  @PermissionsAny('view_marketing', 'manage_marketing')
  campaignSuggestions(@Param('id', ParseUUIDPipe) id: string) {
    return this.entities.suggestProducts('campaign', id);
  }

  @Get('ad-sets/:id/products/suggestions')
  @PermissionsAny('view_marketing', 'manage_marketing')
  adSetSuggestions(@Param('id', ParseUUIDPipe) id: string) {
    return this.entities.suggestProducts('adset', id);
  }

  @Get('ads/:id/products/suggestions')
  @PermissionsAny('view_marketing', 'manage_marketing')
  adSuggestions(@Param('id', ParseUUIDPipe) id: string) {
    return this.entities.suggestProducts('ad', id);
  }

  @Post('campaigns/:id/products/auto-assign')
  @Permissions('manage_marketing')
  campaignAutoAssign(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user?: any,
  ) {
    return this.entities.autoAssignProducts('campaign', id, user?.sub);
  }

  @Post('ad-sets/:id/products/auto-assign')
  @Permissions('manage_marketing')
  adSetAutoAssign(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user?: any,
  ) {
    return this.entities.autoAssignProducts('adset', id, user?.sub);
  }

  @Post('ads/:id/products/auto-assign')
  @Permissions('manage_marketing')
  adAutoAssign(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user?: any,
  ) {
    return this.entities.autoAssignProducts('ad', id, user?.sub);
  }

  // ── Admin aliases (reconciled 2026-12-09) ───────────────────────────

  @Post('ad-sets/:id/pause')
  @Permissions('manage_marketing')
  adSetPause(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user?: any,
  ) {
    return this.entities.setEntityStatus('adset', id, 'PAUSED', user?.sub);
  }

  @Post('ad-sets/:id/resume')
  @Permissions('manage_marketing')
  adSetResume(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user?: any,
  ) {
    return this.entities.setEntityStatus('adset', id, 'ACTIVE', user?.sub);
  }

  @Post('ads/:id/pause')
  @Permissions('manage_marketing')
  adPause(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user?: any) {
    return this.entities.setEntityStatus('ad', id, 'PAUSED', user?.sub);
  }

  @Post('ads/:id/resume')
  @Permissions('manage_marketing')
  adResume(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user?: any) {
    return this.entities.setEntityStatus('ad', id, 'ACTIVE', user?.sub);
  }

  @Put('campaigns/:id/product')
  @Permissions('manage_marketing')
  setCampaignProduct(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AssignSingleProductDto,
    @CurrentUser() user?: any,
  ) {
    return this.entities.setSingleAssignment(
      'campaign',
      id,
      dto.productId ?? null,
      user?.sub,
    );
  }

  @Put('ad-sets/:id/product')
  @Permissions('manage_marketing')
  setAdSetProduct(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AssignSingleProductDto,
    @CurrentUser() user?: any,
  ) {
    return this.entities.setSingleAssignment(
      'adset',
      id,
      dto.productId ?? null,
      user?.sub,
    );
  }

  @Put('ads/:id/product')
  @Permissions('manage_marketing')
  setAdProduct(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AssignSingleProductDto,
    @CurrentUser() user?: any,
  ) {
    return this.entities.setSingleAssignment(
      'ad',
      id,
      dto.productId ?? null,
      user?.sub,
    );
  }

  private requireLevel(level: string): MarketingEntityLevel {
    if (level === 'campaign' || level === 'adset' || level === 'ad') {
      return level;
    }
    throw new BadRequestException(
      `Invalid level "${level}". Use campaign, adset or ad.`,
    );
  }
}
