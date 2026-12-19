import {
  Controller,
  Post,
  Get,
  Param,
  Body,
  Query,
  Headers,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { PosOrdersService } from './pos-orders.service';
import { CreatePosOrderDto } from './dto/create-pos-order.dto';
import { HoldCartDto } from './dto/hold-cart.dto';
import { ValidateStockDto } from './dto/validate-stock.dto';
import { CreatePosTransferRequestDto } from './dto/create-transfer-request.dto';
import { Roles } from '../common/decorators/roles.decorator';
import { Permissions } from '../common/decorators/permissions.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { BillingArea } from '../tenancy/billing-area.decorator';
import { RevenueWrite } from '../tenancy/revenue-write.decorator';
import { RequiresFeature } from '@ecomate/feature-flags';

// POS is a separate add-on (pos_system): every POS route is blocked
// without the entitlement, on top of role + permission checks.
@Controller('pos')
@RequiresFeature('pos_system')
export class PosOrdersController {
  constructor(private readonly svc: PosOrdersService) {}

  // C2b carve-out: POS order creation is a revenue write AND a `pos`
  // area write — the guard applies the grace check to it (grace
  // remaining → allow; grace exhausted → 403), never the full bypass
  // and never a quota hard-block.
  @Post('orders')
  @Roles('cashier', 'employee', 'admin', 'superadmin')
  @Permissions('manage_pos_sessions')
  @BillingArea('pos')
  @RevenueWrite()
  create(
    @Body() dto: CreatePosOrderDto,
    @CurrentUser()
    user: { userId: string; role?: string; permissions?: string[] },
    @Headers('x-pos-session-id') sessionId?: string,
    @Headers('Idempotency-Key') idempotencyKey?: string,
  ) {
    if (!sessionId)
      throw new BadRequestException(
        'POS session required (x-pos-session-id header)',
      );
    return this.svc.create(dto, sessionId, user.userId, idempotencyKey, {
      role: user.role,
      permissions: user.permissions,
    });
  }

  @Get('orders/:id')
  @Roles('cashier', 'employee', 'admin', 'superadmin')
  @Permissions('manage_pos_sessions')
  async getOrder(
    @Param('id') id: string,
    @Headers('x-pos-session-id') sessionId?: string,
  ) {
    // Showroom-scoped: a POS order may only be read from a session that
    // belongs to the order's own showroom (no cross-showroom PII reads).
    if (!sessionId) {
      throw new BadRequestException(
        'POS session required (x-pos-session-id header)',
      );
    }
    const session = await this.svc.getSessionShowroom(sessionId);
    return this.svc.getOrderForReceipt(id, session.showroomId);
  }

  @Get('customers')
  @Roles('cashier', 'employee', 'admin', 'superadmin')
  @Permissions('manage_pos_sessions')
  async findCustomer(@Query('phone') phone: string) {
    if (!phone) throw new BadRequestException('Phone required');
    return this.svc.findCustomerByPhone(phone);
  }

  @Post('customers/quick')
  @Roles('cashier', 'employee', 'admin', 'superadmin')
  @Permissions('manage_pos_sessions')
  async quickCreateCustomer(
    @Body() dto: { phoneNumber: string; firstName?: string },
  ) {
    if (!dto.phoneNumber) throw new BadRequestException('Phone required');
    return this.svc.quickCreateCustomer(dto.phoneNumber, dto.firstName);
  }

  @Get('products')
  @Roles('cashier', 'employee', 'admin', 'superadmin')
  @Permissions('manage_pos_sessions')
  findProducts(
    @Query('search') search?: string,
    @Query('categoryId') categoryId?: string,
    @Query('barcode') barcode?: string,
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
    @Query('showroomId') showroomId?: string,
  ) {
    return this.svc.findProducts({
      search,
      categoryId,
      barcode,
      page: page ? parseInt(page, 10) : undefined,
      perPage: perPage ? parseInt(perPage, 10) : undefined,
      showroomId,
    });
  }

  @Post('orders/validate-stock')
  @Roles('cashier', 'employee', 'admin', 'superadmin')
  @Permissions('manage_pos_sessions')
  async validateStock(
    @Body() dto: ValidateStockDto,
    @Headers('x-pos-session-id') sessionId?: string,
  ) {
    if (!sessionId) {
      throw new BadRequestException('POS session required (x-pos-session-id header)');
    }
    const session = await this.svc.getSessionShowroom(sessionId);
    return this.svc.validateStock(dto, session.showroomId);
  }

  @Get('products/:id/availability')
  @Roles('cashier', 'employee', 'admin', 'superadmin')
  @Permissions('manage_pos_sessions')
  async productAvailability(
    @Param('id') id: string,
    @Query('variantId') variantId?: string,
    @Query('showroomId') showroomId?: string,
  ) {
    if (!showroomId) throw new BadRequestException('showroomId required');
    return this.svc.getProductAvailability(id, showroomId, variantId);
  }

  @Post('transfer-requests')
  @Roles('cashier', 'employee', 'admin', 'superadmin')
  @Permissions('manage_pos_sessions')
  async createTransferRequest(
    @Body() dto: CreatePosTransferRequestDto,
    @CurrentUser() user: { userId: string },
    @Headers('x-pos-session-id') sessionId?: string,
  ) {
    if (!sessionId) throw new BadRequestException('POS session required (x-pos-session-id header)');
    const session = await this.svc.getSessionShowroom(sessionId);
    return this.svc.initiateTransfer(dto, user.userId, session.showroomId);
  }
}
