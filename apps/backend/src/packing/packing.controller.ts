import {
  Controller,
  Get,
  Post,
  Delete,
  Param,
  Query,
  Body,
} from '@nestjs/common';
import { RequiresFeature } from '@ecomate/feature-flags';
import { PackingService } from './packing.service';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { RevenueWrite } from '../tenancy/revenue-write.decorator';
import {
  HoldOrderDto,
  MarkDoneDto,
  PackingQueueQueryDto,
  ScanOrderDto,
} from './dto/packing.dto';

// The `admin_packing` plan feature was declared in the plan feature catalogue but
// never enforced — the workspace was reachable by role alone.
@RequiresFeature('admin_packing')
@Controller('packing')
export class PackingController {
  constructor(private readonly svc: PackingService) {}

  @Roles('packing_assistant', 'admin', 'superadmin')
  @Get('queue')
  async getQueue(@Query() query: PackingQueueQueryDto) {
    return this.svc.getQueue(query.search);
  }

  @Roles('packing_assistant', 'admin', 'superadmin')
  @Get('queue/:id')
  async openOrder(@Param('id') id: string, @CurrentUser() user: any) {
    return this.svc.openOrder(id, user.userId);
  }

  /**
   * Full detail for one order, in the same envelope as the queue. Lets a packer
   * open an order that falls beyond the capped queue page without it being
   * reported as "not ready for packing".
   */
  @Roles('packing_assistant', 'admin', 'superadmin')
  @Get('queue/:id/detail')
  async getOrderDetail(@Param('id') id: string) {
    return this.svc.getOrderDetail(id);
  }

  @Roles('packing_assistant', 'admin', 'superadmin')
  @RevenueWrite()
  @Post('queue/:id/scan')
  async scanOrder(
    @Param('id') id: string,
    @Body() dto: ScanOrderDto,
    @CurrentUser() user: any,
  ) {
    return this.svc.scanOrder(id, user.userId, dto.code);
  }

  @Roles('packing_assistant', 'admin', 'superadmin')
  @RevenueWrite()
  @Post('queue/:id/done')
  async markDone(
    @Param('id') id: string,
    @Body() dto: MarkDoneDto,
    @CurrentUser() user: any,
  ) {
    return this.svc.markDone(id, user.userId, dto.verificationMode);
  }

  @Roles('packing_assistant', 'admin', 'superadmin')
  @RevenueWrite()
  @Post('queue/:id/hold')
  async markHold(
    @Param('id') id: string,
    @Body() dto: HoldOrderDto,
    @CurrentUser() user: any,
  ) {
    return this.svc.markHold(id, user.userId, dto.reason, dto.notes);
  }
  @Roles('packing_assistant', 'admin', 'superadmin')
  @Delete('queue/:id/lock')
  async releaseLock(@Param('id') id: string, @CurrentUser() user: any) {
    return this.svc.releaseLock(id, user.userId);
  }
  @Roles('admin', 'superadmin')
  @Get('locks')
  async getActiveLocks() {
    return this.svc.getActiveLocks();
  }

  @Roles('packing_assistant', 'admin', 'superadmin')
  @Get('stats')
  async getStats(@CurrentUser() user: any, @Query('all') all?: string) {
    if (all && (user.role === 'admin' || user.role === 'superadmin')) {
      return this.svc.getStats();
    }
    return this.svc.getStats(user.userId);
  }

  @Roles('packing_assistant', 'admin', 'superadmin')
  @Get('check/:code')
  async checkOrderStatus(@Param('code') code: string) {
    return this.svc.checkOrderStatus(code);
  }

  /**
   * A packing_assistant may now read history — but only their own: the
   * query value is ignored and packerId is forced to the caller.
   * `packerId=me` is accepted as an alias for self (any role).
   */
  @Roles('packing_assistant', 'admin', 'superadmin')
  @Get('history')
  async getHistory(
    @Query('packerId') packerId: string | undefined,
    @CurrentUser() user: any,
  ) {
    if (user.role === 'packing_assistant') {
      return this.svc.getHistory(user.userId);
    }
    return this.svc.getHistory(
      packerId === 'me' ? user.userId : packerId,
    );
  }
}
