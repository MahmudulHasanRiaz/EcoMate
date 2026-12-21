import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { CurrentPlatformUser } from '../auth/current-platform-user.decorator';
import { CentralSessionAuthGuard } from '../auth/central-session-auth.guard';
import { READ_ROLES, Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { CreateRateCardDto } from './dto/rate-card.dto';
import { RateCardService } from './rate-card.service';

/**
 * Rate-card endpoints (2B console, B2 + B5/E1).
 *
 * Reads use READ_ROLES (SUPERADMIN / BILLING / SUPPORT) — the enforced
 * authorization matrix. Note: spec §4.2.3 names READONLY as a config
 * reader, but the matrix forbids READONLY from every handler; reads
 * here follow the matrix and the gap is a Boss decision, not a code
 * change (see CommercialConfigController — same note).
 *
 * Writes are SUPERADMIN-only. Publishing is the two-person step: the
 * publisher must differ from the card's maker (enforced in
 * RateCardService.publish); a DRAFT card whose maker is the caller is
 * refused with 403, so approval always comes from a second superadmin.
 * Rates are EXAMPLE/placeholder until the first measured card + Boss
 * approval (G5) — publishing a card never publishes a price to any
 * customer; it only feeds the floor engine.
 */
@Controller('pricing/rate-cards')
@UseGuards(CentralSessionAuthGuard, RolesGuard)
export class RateCardController {
  constructor(private readonly cards: RateCardService) {}

  @Get('latest')
  @Roles(...READ_ROLES)
  getLatest(@CurrentPlatformUser() user?: { id: string; role: string }) {
    return this.cards.getLatest(user);
  }

  @Get('effective')
  @Roles(...READ_ROLES)
  getEffective(@CurrentPlatformUser() user?: { id: string; role: string }) {
    return this.cards.getEffective(undefined, user);
  }

  @Get()
  @Roles(...READ_ROLES)
  listHistory(@CurrentPlatformUser() user?: { id: string; role: string }) {
    return this.cards.listHistory(user);
  }

  @Post()
  @Roles('SUPERADMIN')
  create(
    @Body() dto: CreateRateCardDto,
    @CurrentPlatformUser() user: { id: string; role: string },
  ) {
    return this.cards.createVersion(dto, user.id, user);
  }

  @Post(':id/publish')
  @Roles('SUPERADMIN')
  publish(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPlatformUser() user: { id: string; role: string },
  ) {
    return this.cards.publish(id, user.id, user);
  }

  @Post('activate-due')
  @Roles('SUPERADMIN')
  activateDue(
    @CurrentPlatformUser() user: { id: string; role: string },
  ) {
    return this.cards.activateDue(user.id, user);
  }
}
