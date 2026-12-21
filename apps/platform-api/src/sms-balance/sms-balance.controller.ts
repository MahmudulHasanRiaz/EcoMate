import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import { CurrentPlatformUser } from "../auth/current-platform-user.decorator";
import { CentralSessionAuthGuard } from "../auth/central-session-auth.guard";
import { READ_ROLES, Roles } from "../auth/roles.decorator";
import { RolesGuard } from "../auth/roles.guard";
import { AdjustBalanceDto } from "./dto/adjust-balance.dto";
import { CreateTopUpDto } from "./dto/create-top-up.dto";
import { SmsBalanceService } from "./sms-balance.service";

/**
 * Console sms-balance endpoints (sms-balance-design.md §12.1).
 * The balance view is counts only — no money fields (enforced by the
 * money-visibility test). The top-up history endpoint is operator-only
 * and carries the payment amounts.
 */
@Controller("tenants/:tenantId")
@UseGuards(CentralSessionAuthGuard, RolesGuard)
export class SmsBalanceController {
  constructor(private readonly smsBalance: SmsBalanceService) {}

  @Get("sms-balance")
  @Roles(...READ_ROLES)
  getBalance(
    @Param("tenantId", ParseUUIDPipe) tenantId: string,
    @Query() query: { ledgerPage?: string; ledgerLimit?: string },
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.smsBalance.getBalance(tenantId, query, user);
  }

  @Post("sms-topups")
  @Roles("SUPERADMIN", "BILLING")
  createTopUp(
    @Param("tenantId", ParseUUIDPipe) tenantId: string,
    @Body() dto: CreateTopUpDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.smsBalance.createTopUp(tenantId, dto.amountBDT, user?.id, user);
  }

  @Get("sms-topups")
  @Roles(...READ_ROLES)
  topUpHistory(
    @Param("tenantId", ParseUUIDPipe) tenantId: string,
    @Query() query: { status?: string; page?: string; limit?: string },
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.smsBalance.topUpHistory(tenantId, query, user);
  }

  @Post("sms-balance/adjust")
  @Roles("SUPERADMIN")
  adjustBalance(
    @Param("tenantId", ParseUUIDPipe) tenantId: string,
    @Body() dto: AdjustBalanceDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.smsBalance.adjustBalance(
      tenantId,
      dto.delta,
      dto.reason,
      user?.id,
      user,
    );
  }
}

/** Console overview widget data (GET /sms-balance/overview). */
@Controller("sms-balance")
@UseGuards(CentralSessionAuthGuard, RolesGuard)
export class SmsBalanceOverviewController {
  constructor(private readonly smsBalance: SmsBalanceService) {}

  @Get("overview")
  @Roles(...READ_ROLES)
  overview(@CurrentPlatformUser() user?: { id: string; role: string }) {
    return this.smsBalance.overview(user);
  }
}
