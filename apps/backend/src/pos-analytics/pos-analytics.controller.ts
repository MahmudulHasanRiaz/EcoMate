import {
  BadRequestException,
  Controller,
  Get,
  Headers,
  Query,
  StreamableFile,
} from '@nestjs/common';
import { PosAnalyticsService } from './pos-analytics.service';
import { PosAnalyticsQueryDto } from './dto/pos-analytics-query.dto';
import { Roles } from '../common/decorators/roles.decorator';
import { Permissions } from '../common/decorators/permissions.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { assertNotImpersonated } from '../common/utils/impersonation';
import { RequiresFeature } from '@ecomate/feature-flags';

@Controller('pos/analytics')
@RequiresFeature('pos_system')
export class PosAnalyticsController {
  constructor(private readonly svc: PosAnalyticsService) {}

  private requestOf(
    sessionId: string | undefined,
    user: any,
    query: PosAnalyticsQueryDto,
    forgedShowroomId?: string,
  ) {
    if (forgedShowroomId !== undefined) {
      throw new BadRequestException(
        'showroomId is not accepted: the showroom is resolved server-side from x-pos-session-id',
      );
    }
    return {
      sessionId,
      userId: user?.userId ?? user?.id,
      query,
    };
  }

  @Get('overview')
  @Roles('cashier', 'employee', 'admin', 'superadmin')
  @Permissions('view_pos_analytics')
  overview(
    @Headers('x-pos-session-id') sessionId: string | undefined,
    @CurrentUser() user: { userId: string },
    @Query() query: PosAnalyticsQueryDto,
    @Query('showroomId') forgedShowroomId?: string,
  ) {
    return this.svc.getOverview(
      this.requestOf(sessionId, user, query, forgedShowroomId),
    );
  }

  @Get('transactions')
  @Roles('cashier', 'employee', 'admin', 'superadmin')
  @Permissions('view_pos_analytics')
  transactions(
    @Headers('x-pos-session-id') sessionId: string | undefined,
    @CurrentUser() user: { userId: string },
    @Query() query: PosAnalyticsQueryDto,
    @Query('showroomId') forgedShowroomId?: string,
  ) {
    return this.svc.getTransactions(
      this.requestOf(sessionId, user, query, forgedShowroomId),
    );
  }

  @Get('export.xlsx')
  @Roles('cashier', 'employee', 'admin', 'superadmin')
  @Permissions('view_pos_analytics')
  async export(
    @Headers('x-pos-session-id') sessionId: string | undefined,
    @CurrentUser() user: { userId: string },
    @Query() query: PosAnalyticsQueryDto,
    @Query('showroomId') forgedShowroomId: string | undefined,
  ) {
    // Bulk data export is blocked during impersonation: an impersonated
    // session is for support, not for exfiltrating tenant data.
    assertNotImpersonated(user, 'Data exports');
    const { buffer, filename } = await this.svc.buildExport(
      this.requestOf(sessionId, user, query, forgedShowroomId),
    );
    // StreamableFile: adapter-agnostic (app runs Fastify — no Express res).
    return new StreamableFile(buffer, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      disposition: `attachment; filename="${filename}"`,
    });
  }
}
