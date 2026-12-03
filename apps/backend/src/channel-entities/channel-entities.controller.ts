import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { Roles } from '../common/decorators/roles.decorator';
import { RequiresFeature } from '@ecomate/feature-flags';
import { ChannelEntitiesService } from './channel-entities.service';
import { AssignStaffDto, CreateEntityDto, CreateShowroomDto, DayCloseDto, TerminalDto, TerminalHeartbeatDto, UpdateEntityDto, UpdateShowroomDto, UpdateTerminalDto } from './channel-entities.dto';

@Controller('sales-channel')
@Roles('superadmin', 'admin', 'employee')
@RequiresFeature('admin_stores')
export class ChannelEntitiesController {
  constructor(private readonly svc: ChannelEntitiesService) {}
  @Get('overview') overview() { return this.svc.overview(); }
  @Get('entities') entities(@Query('channel') channel?: string) { return this.svc.listEntities(channel); }
  @Post('entities') createEntity(@Body() dto: CreateEntityDto) { return this.svc.createEntity(dto); }
  @Patch('entities/:id') updateEntity(@Param('id') id: string, @Body() dto: UpdateEntityDto) { return this.svc.updateEntity(id, dto); }
  @Delete('entities/:id') removeEntity(@Param('id') id: string) { return this.svc.removeEntity(id); }

  @Get('pos/showrooms') showrooms() { return this.svc.listShowrooms(); }
  @Post('pos/showrooms') createShowroom(@Body() dto: CreateShowroomDto) { return this.svc.createShowroom(dto); }
  @Patch('pos/showrooms/:id') updateShowroom(@Param('id') id: string, @Body() dto: UpdateShowroomDto) { return this.svc.updateShowroom(id, dto); }
  @Delete('pos/showrooms/:id') removeShowroom(@Param('id') id: string) { return this.svc.removeShowroom(id); }
  @Get('pos/warehouses') warehouses() { return this.svc.listWarehouses(); }
  @Get('pos/staff-candidates') candidates() { return this.svc.staffCandidates(); }
  @Put('pos/showrooms/:id/staff') assign(@Param('id') id: string, @Body() dto: AssignStaffDto) { return this.svc.assignStaff(id, dto); }
  @Delete('pos/showrooms/:id/staff/:userId') unassign(@Param('id') id: string, @Param('userId') userId: string) { return this.svc.removeStaff(id, userId); }
  @Post('pos/showrooms/:id/terminals') createTerminal(@Param('id') id: string, @Body() dto: TerminalDto) { return this.svc.createTerminal(id, dto); }
  @Patch('pos/showrooms/:id/terminals/:tid') updateTerminal(@Param('id') id: string, @Param('tid') tid: string, @Body() dto: UpdateTerminalDto) { return this.svc.updateTerminal(id, tid, dto); }
  @Delete('pos/showrooms/:id/terminals/:tid') removeTerminal(@Param('id') id: string, @Param('tid') tid: string) { return this.svc.removeTerminal(id, tid); }
  @Post('pos/showrooms/:id/terminals/:tid/heartbeat') heartbeat(@Param('id') id: string, @Param('tid') tid: string, @Body() dto: TerminalHeartbeatDto) { return this.svc.terminalHeartbeat(id, tid, dto); }
  @Get('pos/showrooms/:id/day-close') dayCloseReport(@Param('id') id: string, @Query('date') date?: string) { return this.svc.dayCloseReport(id, date); }
  @Post('pos/showrooms/:id/day-close') dayClose(@Param('id') id: string, @Body() dto: DayCloseDto) { return this.svc.dayClose(id, dto); }
  @Get('pos/showrooms/:id/report') report(@Param('id') id: string, @Query('from') from?: string, @Query('to') to?: string, @Query('staffId') staffId?: string, @Query('payment') payment?: string) {
    return this.svc.showroomReport(id, from, to, staffId, payment);
  }
}
