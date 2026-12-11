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
import { ConsoleAuthModeGuard } from '../auth/console-auth-mode.guard';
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
@UseGuards(ConsoleAuthModeGuard, RolesGuard)
export class CommercialConfigController {
  constructor(private readonly configs: CommercialConfigService) {}

  @Get('effective')
  @Roles(...READ_ROLES)
  getEffective() {
    return this.configs.getEffectiveConfig();
  }

  @Get('frozen/plan-versions')
  @Roles(...READ_ROLES)
  getFrozenPlanVersions() {
    return this.configs.getFrozenPlanVersions();
  }

  @Get()
  @Roles(...READ_ROLES)
  listHistory() {
    return this.configs.listHistory();
  }

  @Get(':version')
  @Roles(...READ_ROLES)
  getOne(@Param('version', ParseIntPipe) version: number) {
    return this.configs.getConfigByVersion(version);
  }

  @Post()
  @Roles('SUPERADMIN')
  propose(
    @Body() dto: ProposeCommercialConfigDto,
    @CurrentPlatformUser() user: { id: string },
  ) {
    return this.configs.propose(dto, user.id);
  }

  @Post(':id/approve')
  @Roles('SUPERADMIN')
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApproveCommercialConfigDto,
    @CurrentPlatformUser() user: { id: string },
  ) {
    return this.configs.approve(id, user.id, {
      confirmFailureCount: dto.confirmFailureCount,
    });
  }

  @Post(':id/activate')
  @Roles('SUPERADMIN')
  activate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPlatformUser() user: { id: string },
  ) {
    return this.configs.activate(id, user.id);
  }

  @Post(':id/preview')
  @Roles('SUPERADMIN')
  preview(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPlatformUser() user: { id: string },
  ) {
    return this.configs.previewCascade(id, user.id);
  }

  @Post(':id/cancel')
  @Roles('SUPERADMIN')
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelCommercialConfigDto,
    @CurrentPlatformUser() user: { id: string },
  ) {
    return this.configs.cancel(id, user.id, dto.reason);
  }

  @Post(':id/reject')
  @Roles('SUPERADMIN')
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectCommercialConfigDto,
    @CurrentPlatformUser() user: { id: string },
  ) {
    return this.configs.reject(id, user.id, dto.reason);
  }
}
