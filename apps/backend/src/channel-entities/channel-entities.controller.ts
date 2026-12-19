import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { Roles } from '../common/decorators/roles.decorator';
import { RequiresFeature } from '@ecomate/feature-flags';
import { ChannelEntitiesService } from './channel-entities.service';
import { AssignStaffDto, CreateEntityDto, CreateShowroomDto, DayCloseDto, TerminalDto, TerminalHeartbeatDto, UpdateEntityDto, UpdateShowroomDto, UpdateTerminalDto } from './channel-entities.dto';

@Controller('sales-channel')
@Roles('superadmin', 'admin', 'employee')
// No class gate: external-website lock (admin_stores) must not hide
// Overview/Phone/POS. POS handlers carry pos_system individually.
export class ChannelEntitiesController {
  constructor(private readonly svc: ChannelEntitiesService) {}
  @Get('overview') overview() { return this.svc.overview(); }
  @Get('entities') entities(@Query('channel') channel?: string) { return this.svc.listEntities(channel); }
  @Post('entities') createEntity(@Body() dto: CreateEntityDto) { return this.svc.createEntity(dto); }
  @Patch('entities/:id') updateEntity(@Param('id') id: string, @Body() dto: UpdateEntityDto) { return this.svc.updateEntity(id, dto); }
  @Delete('entities/:id') removeEntity(@Param('id') id: string) { return this.svc.removeEntity(id); }

  @RequiresFeature('pos_system')
  @Get('pos/showrooms') showrooms() { return this.svc.listShowrooms(); }
  @RequiresFeature('pos_system')
  @Post('pos/showrooms') createShowroom(@Body() dto: CreateShowroomDto) { return this.svc.createShowroom(dto); }
  @RequiresFeature('pos_system')
  @Patch('pos/showrooms/:id') updateShowroom(@Param('id') id: string, @Body() dto: UpdateShowroomDto) { return this.svc.updateShowroom(id, dto); }
  @RequiresFeature('pos_system')
  @Delete('pos/showrooms/:id') removeShowroom(@Param('id') id: string) { return this.svc.removeShowroom(id); }
  @RequiresFeature('pos_system')
  @Get('pos/warehouses') warehouses() { return this.svc.listWarehouses(); }
  @RequiresFeature('pos_system')
  @Get('pos/staff-candidates') candidates() { return this.svc.staffCandidates(); }
  @RequiresFeature('pos_system')
  @Put('pos/showrooms/:id/staff') assign(@Param('id') id: string, @Body() dto: AssignStaffDto) { return this.svc.assignStaff(id, dto); }
  @RequiresFeature('pos_system')
  @Delete('pos/showrooms/:id/staff/:userId') unassign(@Param('id') id: string, @Param('userId') userId: string) { return this.svc.removeStaff(id, userId); }
  @RequiresFeature('pos_system')
  @Post('pos/showrooms/:id/terminals') createTerminal(@Param('id') id: string, @Body() dto: TerminalDto) { return this.svc.createTerminal(id, dto); }
  @RequiresFeature('pos_system')
  @Patch('pos/showrooms/:id/terminals/:tid') updateTerminal(@Param('id') id: string, @Param('tid') tid: string, @Body() dto: UpdateTerminalDto) { return this.svc.updateTerminal(id, tid, dto); }
  @RequiresFeature('pos_system')
  @Delete('pos/showrooms/:id/terminals/:tid') removeTerminal(@Param('id') id: string, @Param('tid') tid: string) { return this.svc.removeTerminal(id, tid); }
  @RequiresFeature('pos_system')
  @Post('pos/showrooms/:id/terminals/:tid/heartbeat') heartbeat(@Param('id') id: string, @Param('tid') tid: string, @Body() dto: TerminalHeartbeatDto) { return this.svc.terminalHeartbeat(id, tid, dto); }
  @RequiresFeature('pos_system')
  @Get('pos/showrooms/:id/day-close') dayCloseReport(@Param('id') id: string, @Query('date') date?: string) { return this.svc.dayCloseReport(id, date); }
  @RequiresFeature('pos_system')
  @Post('pos/showrooms/:id/day-close') dayClose(@Param('id') id: string, @Body() dto: DayCloseDto) { return this.svc.dayClose(id, dto); }
  @RequiresFeature('pos_system')
  @Get('pos/showrooms/:id/report') report(@Param('id') id: string, @Query('from') from?: string, @Query('to') to?: string, @Query('staffId') staffId?: string, @Query('payment') payment?: string) {
    return this.svc.showroomReport(id, from, to, staffId, payment);
  }
}

