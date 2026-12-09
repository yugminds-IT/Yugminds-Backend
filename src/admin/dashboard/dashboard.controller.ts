import { Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { Roles } from '../../auth/decorators/roles.decorator';
import { RolesGuard } from '../../auth/roles/roles.guard';
import { Role } from '@prisma/client';
import { AdminDashboardService } from './dashboard.service';
import { SkipThrottle } from '@nestjs/throttler';

@SkipThrottle()
@Controller('admin')
@UseGuards(RolesGuard)
@Roles(Role.admin)
export class AdminDashboardController {
  constructor(private readonly service: AdminDashboardService) {}

  @Get('stats')
  getStats() {
    return this.service.getStats();
  }

  @Get('school-pulse')
  getSchoolPulse() {
    return this.service.getSchoolPulse();
  }

  @Get('analytics')
  getAnalytics(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('force') force?: string,
  ) {
    return this.service.getAnalytics(
      from,
      to,
      force === 'true' || force === '1',
    );
  }

  @Get('assignment-analytics')
  getAssignmentAnalytics() {
    return this.service.getAssignmentAnalytics();
  }

  @Get('exam-analytics')
  getExamAnalytics(@Query('school_id') schoolId?: string) {
    return this.service.getExamAnalytics(schoolId);
  }

  @Get('assignments/:assignmentId/report-data')
  getAssignmentReport(@Param('assignmentId') assignmentId: string) {
    return this.service.getAssignmentReport(assignmentId);
  }

  @Post('refresh-dashboard-views')
  refreshViews() {
    return this.service.refreshViews();
  }

  @Get('monitoring-dashboard')
  getMonitoring(
    @Query('role') role?: string,
    @Query('school_id') schoolId?: string,
  ) {
    return this.service.getMonitoring(role, schoolId);
  }

  @Get('monitoring-history')
  getMonitoringHistory(
    @Query('hours') hours?: string,
    @Query('role') role?: string,
    @Query('school_id') schoolId?: string,
  ) {
    return this.service.getMonitoringHistory(hours, role, schoolId);
  }

  @Get('materialized-view-stats')
  getMaterializedViewStats() {
    return this.service.getMaterializedViewStats();
  }
}
