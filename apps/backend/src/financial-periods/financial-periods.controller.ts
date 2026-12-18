import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Body,
  Query,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import { Permissions } from '../common/decorators/permissions.decorator';
import { FinancialPeriodsService } from './financial-periods.service';
import { CreateFinancialPeriodDto } from './dto/create-financial-period.dto';
import { AccountingEnabledGuard } from '../accounting/accounting-enabled.guard';
import { RequiresFeature } from '@ecomate/feature-flags';

@UseGuards(AccountingEnabledGuard)
@Controller('financial-periods')
// Class gate = parent feature. Reads (list/one) stay under
// admin_accounting alone: journal entries and reports use the period
// list as a picker, so a parent-only tenant must still read periods.
// Period EDITS (create/close/open) are the admin_financial_periods
// add-on and carry the handler gate below (handler metadata overrides
// class metadata in FeatureGuard, so the parent is re-stated as a
// dependency). Internal bootstrap (ensureYearPeriods /
// ensurePeriodCovering) is service-level, not HTTP, and is untouched.
@RequiresFeature('admin_accounting')
export class FinancialPeriodsController {
  constructor(
    private readonly financialPeriodsService: FinancialPeriodsService,
  ) {}

  @Post()
  @RequiresFeature('admin_financial_periods', 'admin_accounting')
  @Permissions('post_journal_accounting')
  create(@Body() dto: CreateFinancialPeriodDto) {
    return this.financialPeriodsService.create(dto);
  }

  /**
   * The admin's accounting pages consume this endpoint exactly like
   * GET /accounting/entries: a paginated envelope (`{ data, meta }`).
   * Returning the service's bare array left every period list in the UI
   * permanently empty (the pages read `response.data.data`), even though
   * the periods exist — e.g. the twelve months the accounting module
   * bootstraps at startup. The service keeps returning the plain array
   * for its internal callers; the envelope is applied here, at the HTTP
   * boundary, mirroring AccountingController.findAllEntries.
   */
  @Get()
  @Permissions('view_accounting')
  async findAll(
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
  ) {
    const pageNum = page ? parseInt(page, 10) : 1;
    const perPageNum = Math.min(100, perPage ? parseInt(perPage, 10) : 10);
    if (isNaN(pageNum) || pageNum < 1 || isNaN(perPageNum) || perPageNum < 1) {
      throw new BadRequestException(
        'Page and perPage must be positive numbers',
      );
    }
    const periods = await this.financialPeriodsService.findAll();
    const total = periods.length;
    const totalPages = Math.max(1, Math.ceil(total / perPageNum));
    const start = (pageNum - 1) * perPageNum;
    return {
      data: periods.slice(start, start + perPageNum),
      meta: { total, page: pageNum, perPage: perPageNum, totalPages },
    };
  }

  @Get(':id')
  @Permissions('view_accounting')
  findOne(@Param('id') id: string) {
    return this.financialPeriodsService.findOne(id);
  }

  @Patch(':id/close')
  @RequiresFeature('admin_financial_periods', 'admin_accounting')
  @Permissions('post_journal_accounting')
  closePeriod(@Param('id') id: string) {
    return this.financialPeriodsService.closePeriod(id);
  }

  @Patch(':id/open')
  @RequiresFeature('admin_financial_periods', 'admin_accounting')
  @Permissions('post_journal_accounting')
  openPeriod(@Param('id') id: string) {
    return this.financialPeriodsService.openPeriod(id);
  }
}
