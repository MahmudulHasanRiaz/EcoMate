import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { CentralSessionAuthGuard } from '../auth/central-session-auth.guard';
import { CurrentPlatformUser } from '../auth/current-platform-user.decorator';
import { READ_ROLES, Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { BillingModeService } from './billing-mode.service';
import { DepositService } from './deposits.service';
import {
  ApplyOfferDto,
  CreateOfferDto,
  DisableTrustedPostpaidDto,
  EnableTrustedPostpaidDto,
  GrantPostpaidDto,
  ReviewDecisionDto,
} from './dto/enforcement.dto';
import { OffersService } from './offers.service';
import { RefundService } from './refunds.service';

/**
 * Enforcement console endpoints (2C): prepaid/postpaid grants,
 * offers, refunds and deposits. Reads are READ_ROLES (the enforced
 * read-role pattern — all new reads use it); writes are SUPERADMIN /
 * BILLING. The operator approves the PAYMENT, never the plan change
 * itself (C3) — see plan-change-requests for the apply step.
 */
@Controller('billing/enforcement')
@UseGuards(CentralSessionAuthGuard, RolesGuard)
export class BillingEnforcementController {
  constructor(
    private readonly billingMode: BillingModeService,
    private readonly offers: OffersService,
    private readonly refunds: RefundService,
    private readonly deposits: DepositService,
  ) {}

  // --- Postpaid grants (C2) ---

  @Get('postpaid/:tenantId')
  @Roles(...READ_ROLES)
  listGrants(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.billingMode.listGrants(tenantId, user);
  }

  @Post('postpaid/grant')
  @Roles('SUPERADMIN', 'BILLING')
  grant(
    @Body() dto: GrantPostpaidDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.billingMode.grant(dto.tenantId, dto.metric, user?.id, dto.reason, user);
  }

  @Post('postpaid/revoke')
  @Roles('SUPERADMIN', 'BILLING')
  revoke(
    @Body() dto: GrantPostpaidDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.billingMode.revoke(dto.tenantId, dto.metric, user?.id, user);
  }

  // --- Trusted-tenant postpaid + security deposit ---
  // Console-enabled only; a tenant can never self-enable. The
  // deposit held always equals the highest monthly bill so far.

  @Get('trusted-postpaid/:tenantId')
  @Roles(...READ_ROLES)
  trustedStatus(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.billingMode.getTrustedStatus(tenantId, user);
  }

  @Post('trusted-postpaid/enable')
  @Roles('SUPERADMIN', 'BILLING')
  enableTrusted(
    @Body() dto: EnableTrustedPostpaidDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.billingMode.enableTrusted(
      dto.tenantId,
      dto.initialDeposit,
      user?.id,
      dto.reason,
      user,
    );
  }

  @Post('trusted-postpaid/disable')
  @Roles('SUPERADMIN', 'BILLING')
  disableTrusted(
    @Body() dto: DisableTrustedPostpaidDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.billingMode.disableTrusted(dto.tenantId, user?.id, user);
  }

  // --- Offers (F3) ---

  @Get('offers')
  @Roles(...READ_ROLES)
  listOffers(
    @Query('active') active?: string,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.offers.listOffers(active === 'true', user);
  }

  @Post('offers')
  @Roles('SUPERADMIN', 'BILLING')
  createOffer(
    @Body() dto: CreateOfferDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.offers.createOffer(dto, user?.id, user);
  }

  @Post('invoices/:invoiceId/offers')
  @Roles('SUPERADMIN', 'BILLING')
  applyOffer(
    @Param('invoiceId', ParseUUIDPipe) invoiceId: string,
    @Body() dto: ApplyOfferDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.offers.applyToInvoice(
      invoiceId,
      dto.code,
      user?.id,
      undefined,
      user,
    );
  }

  // --- Refunds (G7/G8) ---

  @Get('refunds')
  @Roles(...READ_ROLES)
  listRefunds(
    @Query('status') status?: string,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.refunds.listForConsole(status, user);
  }

  @Post('refunds/:id/review')
  @Roles('SUPERADMIN', 'BILLING')
  reviewRefund(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReviewDecisionDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.refunds.review(id, dto.decision, user?.id, dto.rejectionReason, user);
  }

  // --- Deposits (G12) ---

  @Get('deposits')
  @Roles(...READ_ROLES)
  listDeposits(
    @Query('status') status?: string,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.deposits.listForConsole(status, user);
  }

  @Post('deposits/:id/review')
  @Roles('SUPERADMIN', 'BILLING')
  reviewDeposit(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReviewDecisionDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.deposits.review(id, dto.decision, user?.id, dto.rejectionReason, user);
  }
}
