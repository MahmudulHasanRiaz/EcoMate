import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { HrSelfServiceService } from './hr-self-service.service';
import { CreateSelfLeaveRequestDto } from './dto/create-self-leave-request.dto';
import { SelfAttendanceActionDto } from './dto/self-attendance-action.dto';
import { RequiresFeature } from '@ecomate/feature-flags';

// Self-service is part of HR Management (admin_hr): without the HR
// add-on there is no employee self-service surface at all. Money
// routes (salary/payslips/commissions/earnings/deductions) additionally
// require the Payroll micro add-on (admin_payroll) — handler metadata
// overrides the class gate, so the parent is re-stated as a dependency.
@Controller('hr/my')
@Roles('superadmin', 'admin', 'employee', 'cashier')
@RequiresFeature('admin_hr')
export class HrSelfServiceController {
  constructor(private readonly service: HrSelfServiceService) {}

  private assertEmployee(user?: any) {
    if (!user || (!user.betterAuthUserId && !user.userId)) {
      throw new UnauthorizedException('Employee session required');
    }
    return user;
  }

  @Get('profile')
  getProfile(@CurrentUser() user: any) {
    return this.service.getProfile(this.assertEmployee(user));
  }

  @Get('performance')
  getPerformance(@CurrentUser() user: any) {
    return this.service.getPerformance(this.assertEmployee(user));
  }

  @Get('leave-balances')
  getLeaveBalances(@CurrentUser() user: any) {
    return this.service.getLeaveBalances(this.assertEmployee(user));
  }

  @RequiresFeature('admin_payroll', 'admin_hr')
  @Get('salary')
  getSalary(@CurrentUser() user: any) {
    return this.service.getSalary(this.assertEmployee(user));
  }

  @RequiresFeature('admin_payroll', 'admin_hr')
  @Get('payslips')
  getPayslips(
    @CurrentUser() user: any,
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
  ) {
    return this.service.getPayslips(
      this.assertEmployee(user),
      page ? parseInt(page, 10) : 1,
      perPage ? parseInt(perPage, 10) : 20,
    );
  }

  @RequiresFeature('admin_payroll', 'admin_hr')
  @Get('payslips/:id/payments')
  getPayslipPayments(
    @CurrentUser() user: any,
    @Param('id') id: string,
  ) {
    return this.service.getPayslipPayments(this.assertEmployee(user), id);
  }

  /**
   * Full payslip statement for the employee themself.
   *
   * Deliberately separate from GET /payroll/payslips/:id, which is restricted to
   * superadmin/admin. The admin self-service page needs this so any employee
   * can open their own payslip.
   */
  @RequiresFeature('admin_payroll', 'admin_hr')
  @Get('payslips/:id')
  getPayslip(
    @CurrentUser() user: any,
    @Param('id') id: string,
  ) {
    return this.service.getPayslip(this.assertEmployee(user), id);
  }

  @RequiresFeature('admin_payroll', 'admin_hr')
  @Get('commissions')
  getCommissions(
    @CurrentUser() user: any,
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
  ) {
    return this.service.getCommissions(
      this.assertEmployee(user),
      page ? parseInt(page, 10) : 1,
      perPage ? parseInt(perPage, 10) : 20,
    );
  }

  @RequiresFeature('admin_payroll', 'admin_hr')
  @Get('earnings')
  getEarnings(
    @CurrentUser() user: any,
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
  ) {
    return this.service.getEarnings(
      this.assertEmployee(user),
      page ? parseInt(page, 10) : 1,
      perPage ? parseInt(perPage, 10) : 20,
    );
  }

  @RequiresFeature('admin_payroll', 'admin_hr')
  @Get('deductions')
  getDeductions(
    @CurrentUser() user: any,
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
  ) {
    return this.service.getDeductions(
      this.assertEmployee(user),
      page ? parseInt(page, 10) : 1,
      perPage ? parseInt(perPage, 10) : 20,
    );
  }

  @Get('schedule')
  getSchedule(@CurrentUser() user: any) {
    return this.service.getSchedule(this.assertEmployee(user));
  }

  @Get('leave-types')
  getLeaveTypes(@CurrentUser() user: any) {
    return this.service.getLeaveTypes(this.assertEmployee(user));
  }

  @Get('leave-requests')
  getLeaveRequests(
    @CurrentUser() user: any,
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
  ) {
    return this.service.getLeaveRequests(
      this.assertEmployee(user),
      page ? parseInt(page, 10) : 1,
      perPage ? parseInt(perPage, 10) : 20,
    );
  }

  @Post('leave-requests')
  createLeaveRequest(
    @CurrentUser() user: any,
    @Body() dto: CreateSelfLeaveRequestDto,
  ) {
    return this.service.createLeaveRequest(this.assertEmployee(user), dto);
  }

  @Patch('leave-requests/:id/cancel')
  cancelLeaveRequest(
    @CurrentUser() user: any,
    @Param('id') id: string,
  ) {
    return this.service.cancelLeaveRequest(this.assertEmployee(user), id);
  }

  @Get('attendance')
  getAttendance(
    @CurrentUser() user: any,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.service.getAttendance(this.assertEmployee(user), from, to);
  }

  @Get('attendance/today')
  getTodayAttendance(
    @CurrentUser() user: any,
    @Query('date') date?: string,
  ) {
    return this.service.getTodayAttendance(this.assertEmployee(user), date);
  }

  @Get('attendance/report')
  getAttendanceReport(
    @CurrentUser() user: any,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.service.getAttendanceReport(this.assertEmployee(user), from, to);
  }

  @Post('attendance/check-in')
  checkInSelf(
    @CurrentUser() user: any,
    @Body() dto: SelfAttendanceActionDto,
  ) {
    return this.service.checkInSelf(
      this.assertEmployee(user),
      dto.note,
      dto.date,
    );
  }

  @Post('attendance/break/start')
  breakStartSelf(@CurrentUser() user: any, @Body() dto: SelfAttendanceActionDto) {
    return this.service.breakStartSelf(this.assertEmployee(user), dto.date);
  }

  @Post('attendance/break/end')
  breakEndSelf(@CurrentUser() user: any, @Body() dto: SelfAttendanceActionDto) {
    return this.service.breakEndSelf(this.assertEmployee(user), dto.date);
  }

  @Post('attendance/check-out')
  checkOutSelf(
    @CurrentUser() user: any,
    @Body() dto: SelfAttendanceActionDto,
  ) {
    return this.service.checkOutSelf(
      this.assertEmployee(user),
      dto.note,
      dto.date,
    );
  }
}
