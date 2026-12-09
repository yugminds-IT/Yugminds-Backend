import { Get, Query } from '@nestjs/common';
import { ErpController, ErpPermission } from '../access/erp.guard';
import { ReportsService } from './reports.service';

@ErpController('reports')
export class ErpReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get('dashboard')
  @ErpPermission('finance.view')
  dashboard() {
    return this.reports.dashboard();
  }

  @Get('profitability')
  @ErpPermission('finance.view')
  profitability(@Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.profitability(from, to);
  }

  @Get('collections')
  @ErpPermission('finance.view')
  collections(@Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.collections(from, to);
  }

  @Get('revenue')
  @ErpPermission('finance.view')
  revenue(
    @Query('by') by = 'month',
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.reports.revenue(by, from, to);
  }
}
