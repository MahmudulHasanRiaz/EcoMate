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
import {
  CreateQuoteDto,
  DeclineQuoteDto,
} from '../billing/dto/enforcement.dto';
import { QuotesService } from '../billing/quotes.service';

/**
 * Formal quotes (F2) console endpoints. A quote is operator-built and
 * may use a private plan (operator-built quotes are the only way a
 * private plan reaches a tenant — a tenant can never request one).
 * Accepting a SENT quote applies the tailored package as the tenant's
 * plan; declining records the reason; stale SENT quotes expire.
 */
@Controller('billing/quotes')
@UseGuards(CentralSessionAuthGuard, RolesGuard)
export class QuotesController {
  constructor(private readonly quotes: QuotesService) {}

  @Get()
  @Roles(...READ_ROLES)
  list(@Query('status') status?: string) {
    return this.quotes.listForConsole(status);
  }

  @Get('tenant/:tenantId')
  @Roles(...READ_ROLES)
  listForTenant(@Param('tenantId', ParseUUIDPipe) tenantId: string) {
    return this.quotes.listForTenant(tenantId);
  }

  @Get(':id')
  @Roles(...READ_ROLES)
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.quotes.get(id);
  }

  @Post('tenant/:tenantId')
  @Roles('SUPERADMIN', 'BILLING')
  create(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Body() dto: CreateQuoteDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.quotes.create(tenantId, dto, user?.id, user);
  }

  @Post(':id/send')
  @Roles('SUPERADMIN', 'BILLING')
  send(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.quotes.send(id, user?.id, user);
  }

  @Post(':id/accept')
  @Roles('SUPERADMIN', 'BILLING')
  accept(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.quotes.accept(id, user?.id, user);
  }

  @Post(':id/decline')
  @Roles('SUPERADMIN', 'BILLING')
  decline(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DeclineQuoteDto,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.quotes.decline(id, dto.reason, user?.id, user);
  }
}
