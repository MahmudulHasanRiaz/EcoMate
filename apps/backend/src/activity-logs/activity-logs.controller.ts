import { Controller, Get, Query } from '@nestjs/common';
import { RequiresFeature } from '@ecomate/feature-flags';
import { Roles } from '../common/decorators/roles.decorator';
import { Permissions } from '../common/decorators/permissions.decorator';
import { ActivityLogsService } from './activity-logs.service';

/**
 * Total Activity Logs (micro add-on `admin_activity_logs`).
 * No flag = no menu (sidebar gate) + backend block here (FeatureGuard).
 * Recording always runs (interceptor) so history exists on upgrade;
 * only viewing is gated.
 */
@Controller('activity-logs')
export class ActivityLogsController {
  constructor(private readonly logs: ActivityLogsService) {}

  @RequiresFeature('admin_activity_logs')
  @Roles('admin', 'superadmin')
  @Permissions('view_users')
  @Get()
  list(
    @Query('search') search?: string,
    @Query('actorUserId') actorUserId?: string,
    @Query('category') category?: string,
    @Query('entityType') entityType?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
  ) {
    return this.logs.list({
      search,
      actorUserId,
      category,
      entityType,
      from,
      to,
      page: page ? Number(page) : undefined,
      perPage: perPage ? Number(perPage) : undefined,
    });
  }

  @RequiresFeature('admin_activity_logs')
  @Roles('admin', 'superadmin')
  @Permissions('view_users')
  @Get('actors')
  actors() {
    return this.logs.actors();
  }

  @RequiresFeature('admin_activity_logs')
  @Roles('admin', 'superadmin')
  @Permissions('view_users')
  @Get('categories')
  categories() {
    return this.logs.categories();
  }
}
