import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { CurrentPlatformUser } from '../auth/current-platform-user.decorator';
import type { PlatformRequestUser } from '../auth/current-platform-user.decorator';
import { CentralSessionAuthGuard } from '../auth/central-session-auth.guard';
import { READ_ROLES, Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { AuditService } from '../common/audit.service';
import { ConvertLeadDto } from './dto/convert-lead.dto';
import { AssignLeadDto } from './dto/assign-lead.dto';
import { UpdateLeadFollowUpDto } from './dto/update-lead-followup.dto';
import { UpdateLeadNotesDto } from './dto/update-lead-notes.dto';
import { UpdateLeadStatusDto } from './dto/update-lead-status.dto';
import { LeadsService } from './leads.service';

/**
 * Operator lead triage. Reads follow the platform READ_ROLES convention;
 * status triage is a support function, so SUPPORT can triage too (unlike
 * plan writes, which are SUPERADMIN/BILLING only). Export is
 * SUPERADMIN/BILLING only (bulk PII — same rule as the audit export).
 */
@Controller('leads')
@UseGuards(CentralSessionAuthGuard, RolesGuard)
export class LeadsController {
  constructor(
    private readonly leads: LeadsService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  @Roles(...READ_ROLES)
  list(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('overdue') overdue?: string,
    @CurrentPlatformUser() user?: PlatformRequestUser,
  ) {
    return this.leads.list(
      { page, limit, status, search, overdue },
      user ? { id: user.id, role: user.role } : undefined,
    );
  }

  // NOTE: 'assignees' must be declared BEFORE ':id' like 'export' —
  // otherwise it matches the :id route and fails the UUID pipe.
  /** Assignee roster for the lead detail drawer (Batch 2, item 12). */
  @Get('assignees')
  @Roles(...READ_ROLES)
  assignees(@CurrentPlatformUser() user?: PlatformRequestUser) {
    return this.leads.assignees(
      user ? { id: user.id, role: user.role } : undefined,
    );
  }

  // NOTE: 'export' must be declared BEFORE ':id' or 'export' matches the
  // :id route and fails the UUID pipe.
  @Get('export')
  @Roles('SUPERADMIN', 'BILLING')
  async export(
    @Query('status') status?: string,
    @Query('search') search?: string,
    @CurrentPlatformUser() user?: PlatformRequestUser,
    @Query('overdue') overdue?: string,
  ) {
    const { rows, truncated, audited } = await this.leads.exportRows(
      { status, search, overdue },
      user ? { id: user.id, role: user.role } : undefined,
    );
    const stamp = new Date()
      .toISOString()
      .replace(/[-:T]/g, '')
      .slice(0, 14);
    // Flag-on dual-path audits in-tx fail-closed (D1); Prisma path keeps
    // this post-write audit. Never both.
    if (!audited) await this.audit.record({
      actorId: user?.id,
      action: 'lead.export',
      entity: 'Lead',
      entityId: 'export',
      after: { rows: rows.length, truncated, status: status ?? null, search: search ?? null, overdue: overdue ?? null },
    });
    // StreamableFile, not @Res(): the app runs Fastify, where Express-style
    // res.set() 500s (POS analytics lesson).
    return new StreamableFile(
      Buffer.from(this.leads.toCsv(rows), 'utf-8'),
      {
        type: 'text/csv; charset=utf-8',
        disposition: `attachment; filename="leads-export-${stamp}.csv"`,
      },
    );
  }

  @Get(':id')
  @Roles(...READ_ROLES)
  detail(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPlatformUser() user?: PlatformRequestUser,
  ) {
    return this.leads.detail(
      id,
      user ? { id: user.id, role: user.role } : undefined,
    );
  }

  /**
   * Claim lock (D5): claim on work-mode entry, heartbeat while open,
   * release on close, Notify (claim-request) for the second operator,
   * SUPERADMIN force-open. Same triage roles as mutations; claim
   * status is a read. Enforcement is server-side in LeadsService —
   * every mutation 409s for a non-holder.
   */
  @Get(':id/claim')
  @Roles(...READ_ROLES)
  claimStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPlatformUser() user?: PlatformRequestUser,
  ) {
    return this.leads.claimStatus(id, user?.id, user ? { id: user.id, role: user.role } : undefined);
  }

  @Post(':id/claim')
  @HttpCode(200)
  @Roles('SUPERADMIN', 'BILLING', 'SUPPORT')
  claim(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPlatformUser() user?: PlatformRequestUser,
  ) {
    return this.leads.claim(id, user?.id, user ? { id: user.id, role: user.role } : undefined);
  }

  @Post(':id/claim/heartbeat')
  @HttpCode(200)
  @Roles('SUPERADMIN', 'BILLING', 'SUPPORT')
  claimHeartbeat(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPlatformUser() user?: PlatformRequestUser,
  ) {
    return this.leads.claimHeartbeat(id, user?.id, user ? { id: user.id, role: user.role } : undefined);
  }

  @Post(':id/claim/release')
  @HttpCode(200)
  @Roles('SUPERADMIN', 'BILLING', 'SUPPORT')
  releaseClaim(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPlatformUser() user?: PlatformRequestUser,
  ) {
    return this.leads.releaseClaim(id, user?.id, user ? { id: user.id, role: user.role } : undefined);
  }

  @Post(':id/claim/force-open')
  @HttpCode(200)
  @Roles('SUPERADMIN')
  forceOpenClaim(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPlatformUser() user?: PlatformRequestUser,
  ) {
    return this.leads.forceOpenClaim(id, user?.id, user?.role, user ? { id: user.id, role: user.role } : undefined);
  }

  /** Notify: ask the current holder for the lead (in-console only). */
  @Post(':id/claim-request')
  @HttpCode(200)
  @Roles('SUPERADMIN', 'BILLING', 'SUPPORT')
  requestClaim(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentPlatformUser() user?: PlatformRequestUser,
  ) {
    return this.leads.requestClaim(id, user?.id, user ? { id: user.id, role: user.role } : undefined);
  }

  @Patch(':id/status')
  @Roles('SUPERADMIN', 'BILLING', 'SUPPORT')
  updateStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateLeadStatusDto,
    @CurrentPlatformUser() user?: PlatformRequestUser,
  ) {
    return this.leads.updateStatus(id, dto, user?.id, user ? { id: user.id, role: user.role } : undefined);
  }

  /**
   * Lead assignment / follow-up / notes (Batch 2, item 12): three
   * focused PATCH endpoints instead of one overloaded status PATCH, so
   * each change gets its own audit action (lead.assigned,
   * lead.followup.update, lead.notes.update) and its own validation.
   * Same triage roles as status updates.
   */
  @Patch(':id/assign')
  @Roles('SUPERADMIN', 'BILLING', 'SUPPORT')
  assign(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AssignLeadDto,
    @CurrentPlatformUser() user?: PlatformRequestUser,
  ) {
    return this.leads.assign(id, dto, user?.id, user ? { id: user.id, role: user.role } : undefined);
  }

  @Patch(':id/follow-up')
  @Roles('SUPERADMIN', 'BILLING', 'SUPPORT')
  updateFollowUp(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateLeadFollowUpDto,
    @CurrentPlatformUser() user?: PlatformRequestUser,
  ) {
    return this.leads.updateFollowUp(id, dto, user?.id, user ? { id: user.id, role: user.role } : undefined);
  }

  @Patch(':id/notes')
  @Roles('SUPERADMIN', 'BILLING', 'SUPPORT')
  updateNotes(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateLeadNotesDto,
    @CurrentPlatformUser() user?: PlatformRequestUser,
  ) {
    return this.leads.updateNotes(id, dto, user?.id, user ? { id: user.id, role: user.role } : undefined);
  }

  /** Convert-lead-to-tenant (C1): link a lead to its tenant (sets WON). */
  @Post(':id/convert')
  @HttpCode(200)
  @Roles('SUPERADMIN', 'BILLING', 'SUPPORT')
  convert(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ConvertLeadDto,
    @CurrentPlatformUser() user?: PlatformRequestUser,
  ) {
    return this.leads.convert(id, dto, user?.id, user ? { id: user.id, role: user.role } : undefined);
  }
}
