import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { CurrentPlatformUser } from '../auth/current-platform-user.decorator';
import { CentralSessionAuthGuard } from '../auth/central-session-auth.guard';
import { READ_ROLES, Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { BasketFetchDto, RecordBasketPriceDto } from './dto/basket.dto';
import { ProviderBasketService } from './provider-basket.service';

/**
 * Provider basket endpoints (2B console, B2 + basket reminders).
 *
 * The basket is suggest-only: the median targeted rate is shown, never
 * applied — a human applies a rate by creating a new rate-card version.
 * Only RENEWAL prices are stored, never promos. Reminders (D2b) go to
 * every ACTIVE superadmin by email; the same stale set is listed
 * in-app on the rate-cards page.
 */
@Controller('pricing/basket')
@UseGuards(CentralSessionAuthGuard, RolesGuard)
export class BasketController {
  constructor(private readonly basket: ProviderBasketService) {}

  @Get()
  @Roles(...READ_ROLES)
  getOverview(
    @CurrentPlatformUser() user: { id: string; role: string },
  ) {
    return this.basket.getOverview(new Date(), user);
  }

  @Post('record')
  @Roles('SUPERADMIN')
  record(
    @Body() dto: RecordBasketPriceDto,
    @CurrentPlatformUser() user: { id: string; role: string },
  ) {
    return this.basket.recordPrice(dto, user.id, user);
  }

  @Post('fetch')
  @Roles('SUPERADMIN')
  fetch(
    @Body() dto: BasketFetchDto,
    @CurrentPlatformUser() user: { id: string; role: string },
  ) {
    return this.basket.fetchFromApis(dto, user.id, undefined, user);
  }

  @Post('remind')
  @Roles('SUPERADMIN')
  remind(@CurrentPlatformUser() user: { id: string; role: string }) {
    return this.basket.sendStaleReminders(user.id, user);
  }
}
