import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { CurrentPlatformUser } from '../auth/current-platform-user.decorator';
import { CentralSessionAuthGuard } from '../auth/central-session-auth.guard';
import { READ_ROLES, Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { CommercialConfigService } from './commercial-config.service';
import {
  ApproveCommercialConfigDto,
  CancelCommercialConfigDto,
  ProposeCommercialConfigDto,
  RejectCommercialConfigDto,
} from './dto/commercial-config.dto';

/**
 * Commercial config endpoints (add.2 §4). Writes are SUPERADMIN-only;
 * reads use READ_ROLES (SUPERADMIN / BILLING / SUPPORT). Note: §4.2.3
 * names READONLY as a reader, but the repo authorization matrix
 * (authorization-coverage.spec.ts) forbids READONLY from every handler
 * — READONLY is login-and-own-profile only. Reads here follow the
 * enforced matrix; granting READONLY read access is a matrix change.
 */
@Controller('pricing/commercial-config')
@UseGuards(CentralSessionAuthGuard, RolesGuard)
export class CommercialConfigController {
  constructor(private readonly configs: CommercialConfigService) {}

  @Get('effective')
  @Roles(...READ_ROLES)
  getEffective(@CurrentPlatformUser() user?: { id: string; role: string }) {
    return this.configs.getEffectiveConfig(undefined, user);
  }

  @Get('frozen/plan-versions')
  @Roles(...READ_ROLES)
  getFrozenPlanVersions(
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.configs.getFrozenPlanVersions(user);
  }

  @Get()
  @Roles(...READ_ROLES)
  listHistory(@CurrentPlatformUser() user?: { id: string; role: string }) {
    return this.configs.listHistory(user);
  }

  @Get(':version')
  @Roles(...READ_ROLES)
  getOne(
    @Param('version', ParseIntPipe) version: number,
    @CurrentPlatformUser() user?: { id: string; role: string },
  ) {
    return this.configs.getConfigByVersion(version, user);
  }

  @Post()
  @Roles('SUPERADMIN')
  propose(
    @Body() dto: ProposeCommercialConfigDto,
    @CurrentPlatformUser() user: { id: string; role: string },
  ) {
    return this.configs.propose(dto, user.id, user);
  }

  @Post(':id/approve')
  @Roles('SUPERADMIN')
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApproveCommercialConfigDto,
    @CurrentPlatformUser() user: { id: string; role: string },
  ) {
    return this.configs.approve(id, user.id, {
      confirmFailureCount: dto.confirmFailureCount,
    }, user);
  }

  @Post(':id/activate')
  @Roles('SUPERADMIN')
  activate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPlatformUser() user: { id: string; role: string },
  ) {
    return this.configs.activate(id, user.id, user);
  }

  @Post(':id/preview')
  @Roles('SUPERADMIN')
  preview(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPlatformUser() user: { id: string; role: string },
  ) {
    return this.configs.previewCascade(id, user.id, user);
  }

  @Post(':id/cancel')
  @Roles('SUPERADMIN')
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelCommercialConfigDto,
    @CurrentPlatformUser() user: { id: string; role: string },
  ) {
    return this.configs.cancel(id, user.id, dto.reason, user);
  }

  @Post(':id/reject')
  @Roles('SUPERADMIN')
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectCommercialConfigDto,
    @CurrentPlatformUser() user: { id: string; role: string },
  ) {
    return this.configs.reject(id, user.id, dto.reason, user);
  }
}
