import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { AcademyRole } from '@prisma/client';
import { Public } from '../auth/decorators/public.decorator';
import {
  AcademyAuthGuard,
  type AcademyPrincipal,
  AcademyRoles,
  CurrentAccount,
} from './academy-auth';
import { BookingService } from './booking.service';
import { CourseBuilderService } from './course-builder.service';
import { LearningService } from './learning.service';
import { TutorDeskService } from './tutor-desk.service';
import {
  AnswerDto,
  AvailabilityDto,
  CourseRefDto,
  RescheduleDto,
  TimeOffDto,
  TutorProfileDto,
  UpdateBookingDto,
} from './academy.dto';

const PHOTO_BYTES = 5 * 1024 * 1024;

/** Academy tutor (TUTOR account + active profile, checked per call). */
@Public()
@Controller('academy/tutor')
@UseGuards(AcademyAuthGuard)
@AcademyRoles(AcademyRole.TUTOR)
export class AcademyTutorController {
  constructor(
    private readonly bookings: BookingService,
    private readonly desk: TutorDeskService,
    private readonly learning: LearningService,
    private readonly builder: CourseBuilderService,
  ) {}

  /** Every route needs an active tutor profile (admin can switch a tutor off). */
  private tutor(a: AcademyPrincipal) {
    return this.bookings.requireTutor(a.id);
  }

  // ─── Profile & hours ─────────────────────────────────────────────────────

  @Get('me')
  me(@CurrentAccount() a: AcademyPrincipal) {
    return this.tutor(a);
  }

  @Patch('me')
  updateMe(
    @CurrentAccount() a: AcademyPrincipal,
    @Body() dto: TutorProfileDto,
  ) {
    return this.bookings.updateOwnProfile(a.id, dto);
  }

  @Post('uploads')
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: PHOTO_BYTES } }),
  )
  async upload(
    @CurrentAccount() a: AcademyPrincipal,
    @UploadedFile()
    file?: {
      buffer: Buffer;
      mimetype: string;
      size: number;
      originalname: string;
    },
  ) {
    await this.tutor(a);
    // Tutors only upload their photo.
    if (file && !file.mimetype.startsWith('image/'))
      throw new BadRequestException('Upload a PNG, JPEG or WebP photo');
    return this.builder.upload(file);
  }

  @Put('availability')
  availability(
    @CurrentAccount() a: AcademyPrincipal,
    @Body() dto: AvailabilityDto,
  ) {
    return this.bookings.setAvailability(a.id, dto.windows);
  }

  @Get('time-off')
  async timeOff(@CurrentAccount() a: AcademyPrincipal) {
    return this.bookings.listTimeOff((await this.tutor(a)).id);
  }

  @Post('time-off')
  async addTimeOff(
    @CurrentAccount() a: AcademyPrincipal,
    @Body() dto: TimeOffDto,
  ) {
    return this.bookings.addTimeOff((await this.tutor(a)).id, dto);
  }

  @Delete('time-off/:id')
  async deleteTimeOff(
    @CurrentAccount() a: AcademyPrincipal,
    @Param('id') id: string,
  ) {
    return this.bookings.deleteTimeOff((await this.tutor(a)).id, id);
  }

  // ─── 1:1 classes ─────────────────────────────────────────────────────────

  @Get('bookings')
  async list(
    @CurrentAccount() a: AcademyPrincipal,
    @Query('scope') scope?: 'upcoming' | 'past' | 'all',
  ) {
    await this.tutor(a);
    return this.bookings.tutorBookings(a.id, scope);
  }

  @Patch('bookings/:id')
  async update(
    @CurrentAccount() a: AcademyPrincipal,
    @Param('id') id: string,
    @Body() dto: UpdateBookingDto,
  ) {
    await this.tutor(a);
    return this.bookings.updateBooking(a.id, id, dto);
  }

  @HttpCode(200)
  @Post('bookings/:id/reschedule')
  async reschedule(
    @CurrentAccount() a: AcademyPrincipal,
    @Param('id') id: string,
    @Body() dto: RescheduleDto,
  ) {
    return this.bookings.tutorReschedule(a.id, id, dto.startsAt);
  }

  @HttpCode(200)
  @Post('bookings/:id/cancel')
  async cancel(@CurrentAccount() a: AcademyPrincipal, @Param('id') id: string) {
    await this.tutor(a);
    return this.bookings.cancel({ id: a.id, as: 'tutor' }, id);
  }

  // ─── Courses (view only) & learners ──────────────────────────────────────

  @Get('courses')
  async courses(@CurrentAccount() a: AcademyPrincipal) {
    await this.tutor(a);
    return this.desk.courses(a.id);
  }

  @Get('courses/:id')
  async course(@CurrentAccount() a: AcademyPrincipal, @Param('id') id: string) {
    await this.tutor(a);
    return this.desk.course(a.id, id);
  }

  @Get('learners')
  async learners(@CurrentAccount() a: AcademyPrincipal) {
    await this.tutor(a);
    return this.desk.learners(a.id);
  }

  @Get('learners/:id')
  async learner(
    @CurrentAccount() a: AcademyPrincipal,
    @Param('id') id: string,
  ) {
    await this.tutor(a);
    return this.desk.learner(a.id, id);
  }

  @HttpCode(200)
  @Post('learners/:id/certificates')
  async certify(
    @CurrentAccount() a: AcademyPrincipal,
    @Param('id') id: string,
    @Body() dto: CourseRefDto,
  ) {
    await this.tutor(a);
    return this.desk.certify(a.id, id, dto.courseId);
  }

  // ─── Lesson Q&A ──────────────────────────────────────────────────────────

  @Get('questions')
  async questions(
    @CurrentAccount() a: AcademyPrincipal,
    @Query('open') open?: string,
  ) {
    await this.tutor(a);
    return this.learning.questions(
      await this.desk.courseIdsFor(a.id),
      open === undefined ? undefined : open === '1',
    );
  }

  @HttpCode(200)
  @Post('questions/:id/answer')
  async answer(
    @CurrentAccount() a: AcademyPrincipal,
    @Param('id') id: string,
    @Body() dto: AnswerDto,
  ) {
    await this.tutor(a);
    return this.learning.answer(
      id,
      a.id,
      dto.answer,
      await this.desk.courseIdsFor(a.id),
    );
  }
}
