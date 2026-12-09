import {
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
import { AcademyAuthService } from './academy-auth.service';
import { CommerceService } from './commerce.service';
import { BookingService } from './booking.service';
import { LearningService } from './learning.service';
import { HelpService } from './help.service';
import {
  CourseBuilderService,
  MAX_UPLOAD_BYTES,
} from './course-builder.service';
import {
  AdminBookingDto,
  AvailabilityDto,
  CourseDto,
  AnswerDto,
  HelpMessageDto,
  CourseRefDto,
  CourseTutorsDto,
  CreateAdminDto,
  CreateLearnerDto,
  CreateTutorDto,
  GrantCreditsDto,
  GrantCourseDto,
  LessonDto,
  ModuleDto,
  MoveDto,
  OfflinePaymentDto,
  ProductDto,
  ScheduleBookingDto,
  TimeOffDto,
  TutorProfileDto,
} from './academy.dto';

@Public()
@Controller('academy/admin')
@UseGuards(AcademyAuthGuard)
@AcademyRoles(AcademyRole.ADMIN)
export class AcademyAdminController {
  constructor(
    private readonly commerce: CommerceService,
    private readonly bookings: BookingService,
    private readonly builder: CourseBuilderService,
    private readonly auth: AcademyAuthService,
    private readonly learning: LearningService,
    private readonly help: HelpService,
  ) {}

  @Get('overview')
  overview() {
    return this.commerce.overview();
  }

  // ─── Courses (builder) ─────────────────────────────────────────────────────

  @Get('courses')
  courses() {
    return this.builder.listCourses();
  }

  @Post('courses')
  createCourse(@Body() dto: CourseDto) {
    return this.builder.createCourse(dto);
  }

  @Get('courses/:id')
  course(@Param('id') id: string) {
    return this.builder.getCourse(id);
  }

  @Patch('courses/:id')
  updateCourse(@Param('id') id: string, @Body() dto: CourseDto) {
    return this.builder.updateCourse(id, dto);
  }

  @Delete('courses/:id')
  deleteCourse(@Param('id') id: string) {
    return this.builder.deleteCourse(id);
  }

  @Get('courses/:id/learners')
  courseLearners(@Param('id') id: string) {
    return this.learning.courseLearners(id);
  }

  @Put('courses/:id/tutors')
  setCourseTutors(@Param('id') id: string, @Body() dto: CourseTutorsDto) {
    return this.builder.setTutors(id, dto.tutorIds);
  }

  @Post('courses/:id/modules')
  addModule(@Param('id') courseId: string, @Body() dto: ModuleDto) {
    return this.builder.addModule(courseId, dto);
  }

  @Patch('modules/:id')
  updateModule(@Param('id') id: string, @Body() dto: ModuleDto) {
    return this.builder.updateModule(id, dto);
  }

  @Delete('modules/:id')
  deleteModule(@Param('id') id: string) {
    return this.builder.deleteModule(id);
  }

  @HttpCode(200)
  @Post('modules/:id/move')
  moveModule(@Param('id') id: string, @Body() dto: MoveDto) {
    return this.builder.moveModule(id, dto.direction);
  }

  @Post('modules/:id/lessons')
  addLesson(@Param('id') moduleId: string, @Body() dto: LessonDto) {
    return this.builder.addLesson(moduleId, dto);
  }

  @Patch('lessons/:id')
  updateLesson(@Param('id') id: string, @Body() dto: LessonDto) {
    return this.builder.updateLesson(id, dto);
  }

  @Delete('lessons/:id')
  deleteLesson(@Param('id') id: string) {
    return this.builder.deleteLesson(id);
  }

  @HttpCode(200)
  @Post('lessons/:id/move')
  moveLesson(@Param('id') id: string, @Body() dto: MoveDto) {
    return this.builder.moveLesson(id, dto.direction);
  }

  @Post('uploads')
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: MAX_UPLOAD_BYTES } }),
  )
  upload(
    @UploadedFile()
    file?: {
      buffer: Buffer;
      mimetype: string;
      size: number;
      originalname: string;
    },
  ) {
    return this.builder.upload(file);
  }

  @Get('lms-courses')
  lmsCourses() {
    return this.builder.lmsCourses();
  }

  @Post('lms-courses/:id/import')
  importLms(@Param('id') id: string) {
    return this.builder.importLmsCourse(id);
  }

  // ─── Products & orders ─────────────────────────────────────────────────────

  @Get('products')
  products() {
    return this.commerce.adminProducts();
  }

  @Post('products')
  createProduct(@Body() dto: ProductDto) {
    return this.commerce.saveProduct(dto);
  }

  @Patch('products/:id')
  updateProduct(@Param('id') id: string, @Body() dto: ProductDto) {
    return this.commerce.saveProduct(dto, id);
  }

  @Get('orders')
  orders(
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('take') take?: string,
    @Query('skip') skip?: string,
  ) {
    return this.commerce.adminOrders({
      status,
      search,
      take: take ? Number(take) : undefined,
      skip: skip ? Number(skip) : undefined,
    });
  }

  @Post('orders/offline')
  recordOffline(@Body() dto: OfflinePaymentDto) {
    return this.commerce.recordOffline(dto);
  }

  @HttpCode(200)
  @Post('orders/:id/refund')
  refund(@Param('id') id: string) {
    return this.commerce.refund(id);
  }

  // ─── People ────────────────────────────────────────────────────────────────

  @Get('learners')
  learners(@Query('search') search?: string) {
    return this.commerce.adminLearners(search);
  }

  @Post('learners')
  async createLearner(@Body() dto: CreateLearnerDto) {
    const { account, tempPassword } = await this.auth.createAccount({
      ...dto,
      role: AcademyRole.LEARNER,
    });
    return { id: account.id, email: account.email, tempPassword };
  }

  @Get('learners/:id')
  async learner(@Param('id') id: string) {
    const { account, orders } = await this.commerce.adminLearner(id);
    const [courses, certificates, credits, bookings] = await Promise.all([
      this.learning.myCourses(id),
      this.learning.myCertificates(id),
      this.bookings.myCredits(id),
      this.bookings.adminBookings({ learnerId: id }),
    ]);
    return { account, orders, courses, certificates, credits, bookings };
  }

  @Delete('learners/:id/courses/:courseId')
  revokeCourse(@Param('id') id: string, @Param('courseId') courseId: string) {
    return this.commerce.revokeCourse(id, courseId);
  }

  @Post('learners/:id/credits')
  grantCredits(@Param('id') id: string, @Body() dto: GrantCreditsDto) {
    return this.commerce.grantCredits(id, dto.count, dto.minutes);
  }

  @HttpCode(200)
  @Post('learners/:id/certificates')
  issueCertificate(@Param('id') id: string, @Body() dto: CourseRefDto) {
    return this.learning.issueCertificate(id, dto.courseId);
  }

  @HttpCode(200)
  @Post('learners/grant')
  grant(@Body() dto: GrantCourseDto) {
    return this.commerce.grantCourse(dto.learnerId, dto.courseId);
  }

  @HttpCode(200)
  @Post('accounts/:id/reset-password')
  resetPassword(@Param('id') id: string) {
    return this.auth.resetPassword(id);
  }

  @HttpCode(200)
  @Post('accounts/:id/active')
  setActive(
    @CurrentAccount() a: AcademyPrincipal,
    @Param('id') id: string,
    @Body() body: { isActive?: boolean },
  ) {
    // An admin can't lock themselves out.
    return this.commerce.setAccountActive(
      id,
      id === a.id ? true : body.isActive !== false,
    );
  }

  @Get('team')
  team() {
    return this.auth.admins();
  }

  @Post('team')
  async addAdmin(@Body() dto: CreateAdminDto) {
    const { account, tempPassword } = await this.auth.createAccount({
      ...dto,
      role: AcademyRole.ADMIN,
    });
    return { email: account.email, tempPassword };
  }

  @Get('tutors')
  tutors() {
    return this.bookings.adminTutors();
  }

  @Post('tutors')
  createTutor(@Body() dto: CreateTutorDto) {
    return this.bookings.createTutor(dto);
  }

  @Patch('tutors/:id')
  updateTutor(@Param('id') id: string, @Body() dto: TutorProfileDto) {
    return this.bookings.adminUpdateTutor(id, dto);
  }

  @Put('tutors/:id/availability')
  tutorAvailability(@Param('id') id: string, @Body() dto: AvailabilityDto) {
    return this.bookings.saveAvailability(id, dto.windows);
  }

  @Get('tutors/:id/time-off')
  timeOff(@Param('id') id: string) {
    return this.bookings.listTimeOff(id);
  }

  @Post('tutors/:id/time-off')
  addTimeOff(@Param('id') id: string, @Body() dto: TimeOffDto) {
    return this.bookings.addTimeOff(id, dto);
  }

  @Delete('tutors/:id/time-off/:offId')
  deleteTimeOff(@Param('id') id: string, @Param('offId') offId: string) {
    return this.bookings.deleteTimeOff(id, offId);
  }

  @Get('help')
  helpInbox(@Query('status') status?: string) {
    return this.help.list(status);
  }

  @Post('help/:id/messages')
  helpReply(
    @CurrentAccount() a: AcademyPrincipal,
    @Param('id') id: string,
    @Body() dto: HelpMessageDto,
  ) {
    return this.help.reply(id, { id: a.id, team: true }, dto.body);
  }

  @HttpCode(200)
  @Post('help/:id/close')
  closeHelp(@Param('id') id: string) {
    return this.help.close(id);
  }

  @Get('questions')
  questions(@Query('open') open?: string) {
    return this.learning.questions(
      null,
      open === undefined ? undefined : open === '1',
    );
  }

  @HttpCode(200)
  @Post('questions/:id/answer')
  answer(
    @CurrentAccount() a: AcademyPrincipal,
    @Param('id') id: string,
    @Body() dto: AnswerDto,
  ) {
    return this.learning.answer(id, a.id, dto.answer, null);
  }

  @Get('bookings')
  allBookings(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('tutorId') tutorId?: string,
  ) {
    return this.bookings.adminBookings({ from, to, tutorId });
  }

  @Post('bookings')
  schedule(@Body() dto: ScheduleBookingDto) {
    return this.bookings.adminSchedule(dto);
  }

  @Patch('bookings/:id')
  updateBooking(@Param('id') id: string, @Body() dto: AdminBookingDto) {
    return this.bookings.adminUpdate(id, dto);
  }

  @HttpCode(200)
  @Post('bookings/:id/cancel')
  cancelBooking(
    @CurrentAccount() a: AcademyPrincipal,
    @Param('id') id: string,
  ) {
    return this.bookings.cancel({ id: a.id, as: 'admin' }, id);
  }
}
