import { Controller, Get, UseGuards } from '@nestjs/common';
import { Public } from '../../auth/decorators/public.decorator';
import { LmsGateway } from '../../erp/lms/lms.gateway';
import { InternalGuard } from './internal.guard';

@Controller('internal')
@Public()
@UseGuards(InternalGuard)
export class InternalController {
  constructor(private readonly lms: LmsGateway) {}

  /** LMS directory contract for the ERP (and any other business system). Read-only. */
  @Get('lms/schools')
  schools() {
    return this.lms.listSchools();
  }

  @Get('lms/teachers')
  teachers() {
    return this.lms.listTeacherAssignments();
  }
}
