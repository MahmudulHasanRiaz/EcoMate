import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  Sse,
  Req,
} from '@nestjs/common';
import { RateLimitPolicy } from '../common/rate-limit/rate-limit-policy.decorator';

import { OrdersService } from './orders.service';
import { OrderEditLockService } from './order-edit-lock.service';
import { OrderOthersService } from './order-others.service';
import { OrdersEventService } from './orders-event.service';
import {
  CreateOrderDto,
  UpdateOrderStatusDto,
  UpdateOrderDto,
  UpdateOrderItemDto,
  CancelOrderDto,
  VerifyOrderPaymentDto,
} from './dto/order.dto';
import { StaffPartialReturnDto } from './dto/staff-partial-return.dto';
import {
  BulkOrdersDto,
  BulkStatusDto,
  BulkDispatchDto,
  BulkAssignDto,
} from './dto/bulk-order.dto';
import { SubmitPaymentProofDto } from './dto/public-order-tracking.dto';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';
import { Observable } from 'rxjs';
import { Roles } from '../common/decorators/roles.decorator';
import { Permissions } from '../common/decorators/permissions.decorator';
import { OwnScoped } from '../common/decorators/own-scoped.decorator';
import { RequiresFeature } from '@ecomate/feature-flags';
import { requireTenantId } from '../tenancy/tenant-context';
import { RevenueWrite } from '../tenancy/revenue-write.decorator';

@Controller('orders')
export class OrdersController {
  constructor(
    private readonly svc: OrdersService,
    private readonly events: OrdersEventService,
    private readonly lockSvc: OrderEditLockService,
    private readonly othersService: OrderOthersService,
  ) {}

  @Roles('superadmin', 'admin', 'employee')
  @Get()
  findAll(
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
    @Query('search') search?: string,
    @Query('statusId') statusId?: string,
    @Query('paymentStatus') paymentStatus?: string,
    @Query('courier') courier?: string,
    @Query('assignedToId') assignedToId?: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('sort') sort?: string,
    @Query('order') order?: string,
    @Query('includeTrashed') includeTrashed?: string,
    @Query('trashedOnly') trashedOnly?: string,
    @Query('kind') kind?: 'SALE' | 'RETURN' | 'EXCHANGE',
    @Query('type') type?: string,
    // P6 additive channel filters (§10) + P8 canonical columns (§9).
    // storeId is real (provenance); salesChannelType/showroomId/
    // marketingChannel predicate the real canonical columns when the
    // new-channel model flag is on, else the P6 preview approximations.
    @Query('storeId') storeId?: string,
    @Query('salesChannelType') salesChannelType?: string,
    @Query('showroomId') showroomId?: string,
    @Query('marketingChannel') marketingChannel?: string,
  ) {
    return this.svc.findAll({
      page: page ? parseInt(page) : undefined,
      perPage: perPage ? parseInt(perPage) : undefined,
      search,
      statusId,
      paymentStatus,
      courier,
      assignedToId,
      dateFrom,
      dateTo,
      sort,
      order,
      includeTrashed: includeTrashed === 'true',
      trashedOnly: trashedOnly === 'true',
      kind: kind === 'SALE' || kind === 'RETURN' || kind === 'EXCHANGE' ? kind : undefined,
      type,
      storeId,
      salesChannelType,
      showroomId,
      marketingChannel,
    });
  }

  @OwnScoped()
  @Get('my')
  findMyOrders(
    @CurrentUser() user: { userId: string; customerProfileId?: string },
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
    @Query('status') status?: string,
  ) {
    return this.svc.findMyOrders(user.customerProfileId, {
      page: page ? parseInt(page) : undefined,
      perPage: perPage ? parseInt(perPage) : undefined,
      status,
    });
  }

  @OwnScoped()
  @Get('my/:id')
  findMyOrderById(
    @CurrentUser() user: { userId: string; customerProfileId?: string },
    @Param('id') id: string,
  ) {
    return this.svc.findMyOrderById(user.customerProfileId, id);
  }

  // R-14 / C2c: storefront checkout is a revenue write — it is NEVER
  // area-blocked (no @BillingArea('orders', 'storefront_checkout'))
  // and NEVER hard-blocked by the orders quota (no
  // @RequiresLimit('orders_per_month')). Orders past quota accrue as
  // due balance, settled when the tenant pays to unblock the back
  // office; the storefront is never taken down.
  @Public()
  @RateLimitPolicy('checkout')
  @RevenueWrite()
  @Post()
  create(@Body() dto: CreateOrderDto, @Req() req: any, @CurrentUser() user?: any) {
    return this.svc.create(
      dto,
      req?.ip || req?.socket?.remoteAddress || '',
      user,
      // Frozen onto the order with the IP — first-party technical context.
      (req?.headers?.['user-agent'] as string) || '',
    );
  }

  @Permissions('edit_orders')
  @RequiresFeature('admin_orders')
  @Post('backfill-view-tokens')
  backfillViewTokens() {
    return this.svc.backfillViewTokens();
  }

  @Public()
  @RequiresFeature('storefront_order_tracking')
  @RateLimitPolicy('strict_public')
  @Get('public/phone/:phone')
  findByPhone(@Param('phone') phone: string) {
    return this.svc.findByPhone(phone);
  }

  /**
   * Display-id (order-number) lookup. Strictly no-PII.
   * Never accepts or searches by viewToken.
   */
  @Public()
  @RequiresFeature('storefront_order_tracking')
  @RateLimitPolicy('strict_public')
  @Get('public/display/:displayId')
  findByDisplayId(@Param('displayId') displayId: string) {
    return this.svc.findByDisplayId(displayId);
  }

  /**
   * Guest tracking lookup by secret viewToken.
   * Returns a richer but still-allowlisted guest DTO.
   * Never treats the input as a displayId.
   */
  @Public()
  @RequiresFeature('storefront_order_tracking')
  @RateLimitPolicy('strict_public')
  @Get('public/token/:viewToken')
  findByViewToken(@Param('viewToken') viewToken: string) {
    return this.svc.findByViewToken(viewToken);
  }

  /**
   * Legacy public reference route — treats the input as a displayId only.
   * Never guesses or treats it as a viewToken.
   */
  @Public()
  @RequiresFeature('storefront_order_tracking')
  @RateLimitPolicy('strict_public')
  @Get('public/:reference')
  findByReference(@Param('reference') reference: string) {
    return this.svc.findByDisplayId(reference);
  }

  /**
   * Detail by UUID or displayId (e.g. /orders/ORD-261112-0002) — the
   * displayId fallback lives in svc.findOne and only runs when no UUID
   * row matches; the owner/token/role checks there are unchanged. This
   * route's public token behaviour is untouched; the "never treats the
   * input as a displayId" rule still applies to public/token/:viewToken
   * and the "displayId only" rule still applies to public/:reference.
   */
  @Public()
  @RateLimitPolicy('checkout')
  @Get(':id')
  findOne(
    @Param('id') id: string,
    @CurrentUser() user: { userId: string; role?: string } | null | undefined,
    @Query('t') token?: string,
  ) {
    return this.svc.findOne(id, { token, userId: user?.userId, role: user?.role });
  }

  /** Public, but requires valid viewToken (for guests) OR authenticated ownership (for logged-in customers). */
  @Public()
  @RateLimitPolicy('checkout')
  @RevenueWrite()
  @Post(':id/submit-payment-proof')
  async submitPaymentProof(
    @Param('id') id: string,
    @Body() proofData: SubmitPaymentProofDto,
    @CurrentUser() user: { userId: string } | null | undefined,
  ) {
    return this.svc.submitPaymentProof(id, proofData, {
      userId: user?.userId,
      token: proofData.token,
    });
  }

  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_orders')
  @Get(':id/remaining-fulfillment')
  remainingFulfillment(@Param('id') id: string) {
    return this.svc.getRemainingFulfillment(id);
  }

  /**
   * Order "Others Information" — order snapshot, current customer profile,
   * device/request context, raw + resolved attribution, tracking identifiers,
   * and Purchase delivery evidence.
   *
   * Access is deliberately TIGHTER than the rest of the order surface: this
   * response carries IP addresses, User-Agents, tracking identifiers, customer
   * PII and provider payloads — fraud-review grade material, not day-to-day
   * order operations. Managers are excluded here at the API, not merely hidden
   * in the UI. All redaction is applied server-side before this returns.
   *
   * NOTE: reads of this endpoint are not audit-logged — the repo has no general
   * admin audit facility (SecurityEvent is a threat-detection ledger and would
   * misclassify a routine authorized read). Recorded as a future hardening item.
   */
  @Permissions('view_orders')
  @RequiresFeature('admin_orders')
  @Get(':id/others-info')
  othersInfo(@Param('id') id: string) {
    return this.othersService.getForOrder(id);
  }

  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_orders')
  @Permissions('approve_payments')
  @RevenueWrite()
  @Post(':id/verify-payment')
  async verifyPayment(
    @Param('id') id: string,
    @Body() dto: VerifyOrderPaymentDto,
    @CurrentUser() user: { userId: string },
  ) {
    return this.svc.verifyPayment(
      id,
      dto.verified,
      dto.note,
      dto.feeAmount,
      user.userId,
    );
  }

  @Public()
  @RevenueWrite()
  @Post(':id/cancel')
  cancelByCustomer(@Param('id') id: string, @Body() dto: CancelOrderDto) {
    return this.svc.cancelByCustomer(id, dto.token);
  }

  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_orders')
  @Post(':id/rotate-view-token')
  rotateViewToken(@Param('id') id: string) {
    return this.svc.rotateViewToken(id);
  }

  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_orders')
  @Put(':id')
  updateOrder(
    @Param('id') id: string,
    @Body() dto: UpdateOrderDto,
    @CurrentUser() user: { userId: string; email: string },
  ) {
    return this.svc.updateOrder(id, dto, {
      userId: user.userId,
      performedBy: user.email,
    });
  }

  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_orders')
  @Post(':id/staff-partial-return')
  createStaffPartialReturn(
    @Param('id') id: string,
    @Body() dto: StaffPartialReturnDto,
    @CurrentUser() user: { userId: string; email: string },
  ) {
    return this.svc.createStaffPartialReturn(id, dto, {
      userId: user.userId,
      email: user.email,
    });
  }

  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_orders')
  @RevenueWrite()
  @Put(':id/status')
  updateStatus(
    @Param('id') id: string,
    @Body() dto: UpdateOrderStatusDto,
    @CurrentUser() user: { userId: string; email: string },
  ) {
    return this.svc.updateStatus(id, dto, user.userId, user.email);
  }

  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_orders')
  @Post(':id/items')
  addItem(
    @Param('id') id: string,
    @Body() dto: UpdateOrderItemDto,
    @CurrentUser() user: { userId: string; email: string },
  ) {
    return this.svc.addItem(id, dto, user.userId, user.email);
  }
  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_orders')
  @Delete(':id/items/:itemId')
  removeItem(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @CurrentUser() user: { userId: string; email: string },
  ) {
    return this.svc.removeItem(id, itemId, user.userId, user.email);
  }
  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_orders')
  @Post(':id/note')
  addNote(
    @Param('id') id: string,
    @Body() dto: { note: string; visibility: 'public' | 'private' },
    @CurrentUser() user: { userId: string; email: string },
  ) {
    return this.svc.addNote(
      id,
      dto.note,
      dto.visibility,
      user.userId,
      user.email,
    );
  }

  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_orders')
  @Post('bulk')
  async bulkOrders(@Body() dto: BulkOrdersDto) {
    const orders = await this.svc.bulkOrders(dto.ids || []);
    return { orders };
  }
  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_orders')
  @RevenueWrite()
  @Post('bulk/status')
  async bulkStatus(@Body() dto: BulkStatusDto, @CurrentUser() user: any) {
    return this.svc.bulkStatusChange(
      dto.ids,
      dto.statusId,
      user?.userId || 'system',
    );
  }

  /** Acquire edit lock. 409-equivalent result is a normal 200 with { acquired: false, heldBy }. */
  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_orders')
  @Post(':id/lock/acquire')
  acquireLock(
    @Param('id') id: string,
    @CurrentUser() user: { userId: string },
  ) {
    return this.lockSvc.acquire(id, user.userId);
  }

  /** Force-takeover of the lock (audit entry is written to order timeline by caller/UI flow). */
  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_orders')
  @Post(':id/lock/override')
  overrideLock(
    @Param('id') id: string,
    @CurrentUser() user: { userId: string },
  ) {
    return this.lockSvc.override(id, user.userId);
  }

  /** Heartbeat: renew the lock TTL. */
  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_orders')
  @Post(':id/lock/heartbeat')
  heartbeatLock(
    @Param('id') id: string,
    @CurrentUser() user: { userId: string },
  ) {
    return this.lockSvc.heartbeat(id, user.userId);
  }

  /** Release the lock (holder only). */
  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_orders')
  @Delete(':id/lock')
  releaseLock(
    @Param('id') id: string,
    @CurrentUser() user: { userId: string },
  ) {
    return this.lockSvc.release(id, user.userId);
  }

  /** Current live lock info, if any. */
  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_orders')
  @Get(':id/lock')
  getLock(@Param('id') id: string) {
    return this.lockSvc.getLock(id);
  }

  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_orders')
  @RevenueWrite()
  @Post('bulk/dispatch')
  async bulkDispatch(
    @Body() dto: BulkDispatchDto,
    @CurrentUser() user: { userId: string },
  ) {
    return this.svc.bulkDispatch(dto.courier, dto.ids, user.userId);
  }
  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_orders')
  @Post('bulk/assign')
  async bulkAssign(@Body() dto: BulkAssignDto) {
    return this.svc.bulkAssign(dto.ids, dto.assignedToId);
  }
  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_orders')
  @Post(':id/trash')
  trashOrder(
    @Param('id') id: string,
    @CurrentUser() user: { userId: string; email: string },
  ) {
    return this.svc.trash(id, user.email || user.userId);
  }

  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_orders')
  @Post(':id/restore')
  restoreOrder(
    @Param('id') id: string,
    @CurrentUser() user: { userId: string; email: string },
  ) {
    return this.svc.restore(id, user.email || user.userId);
  }

  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_orders')
  @Get('staff/list')
  async staffList() {
    return this.svc.getStaff();
  }

  // Staff-only, TENANT-SCOPED: streams only the caller's tenant order
  // events (order.created / status_changed / trashed / restored).
  // Previously this broadcast every tenant's events to every staff
  // subscriber (gorust-audit-c P0).
  // Dark realtime-fanout token mint: same staff/tenant gate as the
  // SSE stream below. 503 (fail closed) until REALTIME_FANOUT_URL +
  // REALTIME_FANOUT_SECRET are configured — the admin client then
  // stays on stream/updates. Tenant is requireTenantId() (request
  // context), user is the authenticated principal; neither is ever
  // taken from client input.
  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_orders')
  @RateLimitPolicy('api')
  @Get('stream/token')
  streamToken(@CurrentUser() user: { userId: string }) {
    return this.events.mintStreamToken(requireTenantId(), user.userId);
  }

  @Roles('superadmin', 'admin', 'employee')
  @RateLimitPolicy('api')
  @Get('stream/updates')
  @Sse()
  streamUpdates(): Observable<MessageEvent> {
    return new Observable<MessageEvent>((observer) => {
      const heartbeat = setInterval(() => {
        observer.next({
          data: JSON.stringify({
            type: 'heartbeat',
            timestamp: new Date().toISOString(),
          }),
        } as MessageEvent);
      }, 10000);

      const sub = this.events.subscribe(requireTenantId()).subscribe((event) => {
        observer.next({ data: JSON.stringify(event) } as MessageEvent);
      });

      return () => {
        clearInterval(heartbeat);
        sub.unsubscribe();
      };
    });
  }
}
