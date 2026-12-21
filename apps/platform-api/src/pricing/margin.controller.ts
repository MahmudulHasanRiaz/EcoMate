import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { CentralSessionAuthGuard } from '../auth/central-session-auth.guard';
import { READ_ROLES, Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { FloorCheckDto, WhatIfDto } from './dto/margin.dto';
import { MarginService } from './margin.service';

/**
 * Margin dashboard, per-tenant cost view, what-if simulation and
 * exports (2B console, B3/B4/B6, D1–D3).
 *
 * Reads are READ_ROLES (SUPERADMIN / BILLING / SUPPORT) — the enforced
 * matrix; READONLY is not a reader here (same note as
 * CommercialConfigController — granting it needs a matrix change by
 * Boss). What-if is a simulation: it writes nothing, so any reader
 * may run it. Figures are EXAMPLE until the first measured rate card
 * + Boss approval (G5).
 */
@Controller('pricing/margin')
@UseGuards(CentralSessionAuthGuard, RolesGuard)
export class MarginController {
  constructor(private readonly margins: MarginService) {}

  @Get('dashboard')
  @Roles(...READ_ROLES)
  getDashboard(@Query('days') days?: string) {
    return this.margins.getDashboard(days === undefined ? undefined : Number(days));
  }

  @Get('tenants/:id')
  @Roles(...READ_ROLES)
  getTenantCost(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('days') days?: string,
  ) {
    return this.margins.getTenantCost(id, days === undefined ? undefined : Number(days));
  }

  @Post('what-if')
  @Roles(...READ_ROLES)
  simulate(@Body() dto: WhatIfDto, @Query('days') days?: string) {
    return this.margins.simulate(dto, days === undefined ? undefined : Number(days));
  }

  @Post('floor-check')
  @Roles(...READ_ROLES)
  floorCheck(@Body() dto: FloorCheckDto) {
    return this.margins.floorCheck(dto);
  }

  /**
   * Report exports (D3: CSV + PDF both). `days` selects the cadence:
   * 1 = daily summary, 7 = weekly detail, 30 = monthly (default).
   * Headers go on the Fastify reply — this app runs Fastify, where
   * Express-style res.setHeader() does not exist.
   */
  @Get('export')
  @Roles(...READ_ROLES)
  async exportReport(
    @Query('format') format: string,
    @Query('days') days?: string,
    @Res() res?: FastifyReply,
  ) {
    const windowDays = days === undefined ? 30 : Number(days);
    if (format === 'pdf') {
      const pdf = await this.margins.exportPdf(windowDays);
      res!.header('Content-Type', 'application/pdf');
      res!.header(
        'Content-Disposition',
        `attachment; filename="margin-report-${windowDays}d.pdf"`,
      );
      res!.send(pdf);
      return;
    }
    const csv = await this.margins.exportCsv(windowDays);
    res!.header('Content-Type', 'text/csv');
    res!.header(
      'Content-Disposition',
      `attachment; filename="margin-report-${windowDays}d.csv"`,
    );
    res!.send(csv);
  }
}
