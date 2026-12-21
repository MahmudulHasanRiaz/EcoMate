import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { CentralSessionAuthGuard } from '../auth/central-session-auth.guard';
import { CurrentPlatformUser } from '../auth/current-platform-user.decorator';
import { READ_ROLES, Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { BillingService } from './billing.service';
import { CreateCouponDto } from './dto/create-coupon.dto';
import { CreateCreditNoteDto } from './dto/create-credit-note.dto';
import { CreateInvoiceDto } from './dto/create-invoice.dto';
import { CreatePaymentMethodDto } from './dto/create-payment-method.dto';
import { RejectProofDto } from './dto/reject-proof.dto';
import { UpdateCouponDto } from './dto/update-coupon.dto';
import { UpdatePaymentMethodDto } from './dto/update-payment-method.dto';

@Controller('billing')
@UseGuards(CentralSessionAuthGuard, RolesGuard)
export class BillingController {
  constructor(private readonly billing: BillingService) {}

  @Get('summary')
  @Roles(...READ_ROLES)
  summary(@CurrentPlatformUser() user?: { id: string; role: string }) {
    return this.billing.summary(user);
  }

  @Get('methods')
  @Roles(...READ_ROLES)
  methods(@CurrentPlatformUser() user?: { id: string; role: string }) {
    return this.billing.methods(user);
  }

  @Post('methods')
  @Roles('SUPERADMIN', 'BILLING')
  createMethod(
    @Body() dto: CreatePaymentMethodDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.billing.createMethod(dto, user?.id, user);
  }

  @Patch('methods/:id')
  @Roles('SUPERADMIN', 'BILLING')
  updateMethod(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdatePaymentMethodDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.billing.updateMethod(id, dto, user?.id, user);
  }

  @Delete('methods/:id')
  @Roles('SUPERADMIN', 'BILLING')
  deleteMethod(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.billing.deleteMethod(id, user?.id, user);
  }

  @Get('proofs')
  @Roles(...READ_ROLES)
  proofs(
    @Query('status') status?: string,
    @Query('tenantId') tenantId?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.billing.proofQueue({ status, tenantId, search, page, limit }, user);
  }

  @Get('proofs/:id')
  @Roles(...READ_ROLES)
  proof(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.billing.proofDetail(id, user);
  }

  @Post('proofs/:id/approve')
  @Roles('SUPERADMIN', 'BILLING', 'SUPPORT')
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.billing.approveProof(id, user?.id, user);
  }

  @Post('proofs/:id/reject')
  @Roles('SUPERADMIN', 'BILLING', 'SUPPORT')
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectProofDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.billing.rejectProof(id, dto.reason, user?.id, user);
  }

  @Get('invoices')
  @Roles(...READ_ROLES)
  invoices(
    @Query('status') status?: string,
    @Query('kind') kind?: string,
    @Query('tenantId') tenantId?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.billing.invoices(
      { status, kind, tenantId, search, page, limit },
      user,
    );
  }

  @Post('invoices')
  @Roles('SUPERADMIN', 'BILLING')
  createInvoice(
    @Body() dto: CreateInvoiceDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.billing.createInvoice(dto, user?.id, user);
  }

  @Get('invoices/:id')
  @Roles(...READ_ROLES)
  invoice(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.billing.invoiceDetail(id, user);
  }

  @Get('invoices/:id/breakdown')
  @Roles(...READ_ROLES)
  invoiceBreakdown(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.billing.invoiceBreakdown(id, user);
  }

  @Get('invoices/:id/pdf')
  @Roles(...READ_ROLES)
  @Header('Content-Type', 'application/pdf')
  async invoicePdf(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    const { buffer, filename } = await this.billing.invoicePdf(id, user);
    return new StreamableFile(buffer, {
      type: 'application/pdf',
      disposition: `attachment; filename="${filename}"`,
    });
  }

  @Get('payments')
  @Roles(...READ_ROLES)
  payments(
    @Query('tenantId') tenantId?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.billing.payments({ tenantId, search, page, limit }, user);
  }

  @Get('subscriptions')
  @Roles(...READ_ROLES)
  subscriptions(
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.billing.subscriptions({ status, search, page, limit }, user);
  }

  @Get('credit-notes')
  @Roles(...READ_ROLES)
  creditNotes(
    @Query('tenantId') tenantId?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.billing.creditNotes({ tenantId, search, page, limit }, user);
  }

  @Post('credit-notes')
  @Roles('SUPERADMIN', 'BILLING')
  createCreditNote(
    @Body() dto: CreateCreditNoteDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.billing.createCreditNote(dto, user?.id, user);
  }

  @Get('coupons')
  @Roles(...READ_ROLES)
  coupons(
    @Query('active') active?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.billing.coupons({ active, search, page, limit }, user);
  }

  @Post('coupons')
  @Roles('SUPERADMIN', 'BILLING')
  createCoupon(
    @Body() dto: CreateCouponDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.billing.createCoupon(dto, user?.id, user);
  }

  @Patch('coupons/:id')
  @Roles('SUPERADMIN', 'BILLING')
  updateCoupon(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCouponDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.billing.updateCoupon(id, dto, user?.id, user);
  }
}
