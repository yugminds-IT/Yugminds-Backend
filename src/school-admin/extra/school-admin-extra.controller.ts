import { parsePhone } from '../../common/utils/phone.util';
import { parseGrade } from '../../common/utils/data-standards.util';
import { parseSection } from '../../common/utils/section-name.util';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  ForbiddenException,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { lastLoginByUser } from '../../admin/last-login';
import { SkipThrottle } from '@nestjs/throttler';
import { RolesGuard } from '../../auth/roles/roles.guard';
import { Roles } from '../../auth/decorators/roles.decorator';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { DatabaseService } from '../../database/database.service';
import { AuthService } from '../../auth/auth.service';
import { PasswordResetRequestService } from '../../common/password-reset-request/password-reset-request.service';
import * as bcrypt from 'bcrypt';
import { deriveFriendlyPassword } from '../../common/utils/password.util';
import { ResourceIdParamDto } from './dto/resource-id-param.dto';
import { DataImportDto } from './dto/data-import.dto';
import { AdminTeacherAttendanceService } from '../../admin/teacher-attendance/teacher-attendance.service';
import { RealtimeGateway } from '../../common/realtime/realtime.gateway';
import { EnrollmentService } from '../../common/enrollment/enrollment.service';
import { NotificationsService } from '../../common/notifications/notifications.service';
import {
  getTodayIstDateOnly,
  getTodayIstDateStr,
  isSchoolAdminLeaveDeadlinePassed,
} from '../../common/utils/date.util';
import {
  EMERGENCY_LEAVE_TYPE,
  assertEmergencyLeaveAllowed,
  assertLeaveSpan,
  applyApprovedLeaveToAttendance,
  revertLeaveApprovedAttendance,
  assertSchoolAdminStageOpen,
  isEmergencyLeave,
  leaveStageFields,
} from '../../common/utils/leave-rules.util';
import {
  resolveSlotsForDate,
  resolveWorkingDaysForDate,
} from '../../common/utils/working-days-history.util';
import {
  isFullWindow,
  periodFitsWindow,
  slotWindow,
} from '../../common/utils/day-slots.util';
import {
  WEEKDAY_NAMES,
  DEFAULT_OPERATING_DAYS,
} from '../../common/utils/weekdays.util';
import { computeCourseProgress } from '../../common/utils/course-progress.util';
import { toReportUiStatus } from '../../common/utils/report-status.util';

function currentAcademicYear(): string {
  const now = new Date();
  const year = now.getFullYear();
  // Academic year starts in June; before June = previous year's cohort
  const start = now.getMonth() < 5 ? year - 1 : year;
  return `${start}-${String(start + 1).slice(-2)}`;
}

@SkipThrottle()
@Controller('school-admin')
@UseGuards(RolesGuard)
@Roles(Role.school_admin)
export class SchoolAdminExtraController {
  constructor(
    private readonly db: DatabaseService,
    private readonly passwordResetRequestService: PasswordResetRequestService,
    private readonly realtimeGateway: RealtimeGateway,
    private readonly enrollmentService: EnrollmentService,
    private readonly notificationsService: NotificationsService,
    private readonly authService: AuthService,
    private readonly teacherAttendance: AdminTeacherAttendanceService,
  ) {}

  /** Resolve school ID for the current school admin. */
  private async getSchoolId(userId: number): Promise<string | null> {
    const sa = await this.db.schoolAdmin.findFirst({
      where: { userId },
      select: { schoolId: true },
    });
    return sa?.schoolId ?? null;
  }

  /**
   * Guards Class Scheduling against assigning a teacher who isn't actually
   * assigned to this school, isn't working here on this weekday, or is
   * outside the calendar date range the platform admin assigned them for
   * (TeacherSchool.assignedFrom/assignedUntil — set via admin Teachers
   * Management). Previously none of this was checked: any teacher id could
   * be scheduled into any day/period regardless of real assignment data.
   */
  private async assertTeacherSchedulable(
    schoolId: string,
    teacherId: number,
    dayOfWeek: number,
    periodId?: string,
  ): Promise<void> {
    const teacherSchool = await this.db.teacherSchool.findUnique({
      where: { teacherId_schoolId: { teacherId, schoolId } },
    });
    if (!teacherSchool) {
      throw new BadRequestException(
        'This teacher is not assigned to your school.',
      );
    }

    const today = getTodayIstDateOnly();
    if (teacherSchool.assignedFrom && today < teacherSchool.assignedFrom) {
      const d = teacherSchool.assignedFrom.toISOString().split('T')[0];
      throw new BadRequestException(
        `This teacher's assignment to your school starts on ${d}.`,
      );
    }
    if (teacherSchool.assignedUntil && today > teacherSchool.assignedUntil) {
      const d = teacherSchool.assignedUntil.toISOString().split('T')[0];
      throw new BadRequestException(
        `This teacher's assignment to your school ended on ${d}.`,
      );
    }

    const history = await this.db.teacherWorkingDaysHistory.findMany({
      where: { teacherId, schoolId },
      select: { effectiveFrom: true, workingDays: true, workingDaySlots: true },
      orderBy: { effectiveFrom: 'asc' },
    });
    const workingDays =
      history.length > 0
        ? resolveWorkingDaysForDate(history, today)
        : teacherSchool.workingDays;
    if (!workingDays.includes(dayOfWeek)) {
      throw new BadRequestException(
        `This teacher doesn't work at your school on ${WEEKDAY_NAMES[dayOfWeek]}s.`,
      );
    }

    // Split-day teacher: the period must sit inside this school's half-day
    // window (periods are per-school, so 40- and 45-minute schools both fit).
    const slots = history.length
      ? resolveSlotsForDate(history, today)
      : teacherSchool.workingDaySlots;
    const window = slotWindow(slots, dayOfWeek);
    if (periodId && !isFullWindow(window)) {
      const p = await this.db.period.findFirst({
        where: { id: periodId, schoolId },
        select: { periodNumber: true, startTime: true, endTime: true },
      });
      if (p && !periodFitsWindow(p.startTime, p.endTime, window)) {
        throw new BadRequestException(
          `This teacher is only at your school ${window[0]}–${window[1]} on ${WEEKDAY_NAMES[dayOfWeek]}s (shared with another school); P${p.periodNumber} (${p.startTime}–${p.endTime}) is outside that.`,
        );
      }
    }
  }

  /**
   * A school-wide constraint, independent of which (if any) teacher is
   * being scheduled — School.operatingDays didn't exist before, so nothing
   * stopped a schedule from being created on a day the school itself
   * doesn't hold classes at all.
   */
  private async assertSchoolOperatesOnDay(
    schoolId: string,
    dayOfWeek: number,
  ): Promise<void> {
    const school = await this.db.school.findUnique({
      where: { id: schoolId },
      select: { operatingDays: true },
    });
    const operatingDays = school?.operatingDays ?? DEFAULT_OPERATING_DAYS;
    if (!operatingDays.includes(dayOfWeek)) {
      throw new BadRequestException(
        `Your school doesn't operate on ${WEEKDAY_NAMES[dayOfWeek]}s.`,
      );
    }
  }

  /**
   * When the school has configured sections for a grade, schedules for that
   * grade must pick one of those sections (match StudentSchool.section).
   * Grades with no configured sections stay section-optional for legacy data.
   */
  private async assertValidScheduleSection(
    schoolId: string,
    gradeName: string,
    section: string | null,
  ): Promise<void> {
    const grade = await this.db.grade.findFirst({
      where: { schoolId, name: gradeName },
      include: { sections: { select: { name: true } } },
    });
    if (!grade || grade.sections.length === 0) return;
    const allowed = new Set(grade.sections.map((s) => s.name));
    if (!section) {
      throw new BadRequestException(
        `Section is required for ${gradeName}. Choose one of: ${[...allowed].join(', ')}.`,
      );
    }
    if (!allowed.has(section)) {
      throw new BadRequestException(
        `Section "${section}" is not configured for ${gradeName}.`,
      );
    }
  }

  // School & profile: GET school / GET stats handled by dedicated controllers.
  // PUT school / PUT profile remain optional placeholders.

  @SkipThrottle()
  @Get('profile')
  async getProfile(@CurrentUser() user: { id: number }) {
    const found = await this.db.user.findUnique({
      where: { id: user.id },
      include: { profile: true },
    });
    if (!found) throw new BadRequestException('User not found');
    // Strip both `password` (sensitive) and the Prisma `profile` relation
    // (it would shadow the flattened `full_name`/`phone` and collide with
    // any client code that treats `data.profile` as the user object).
    const {
      password: _password,
      profile: _profile,
      ...rest
    } = found as {
      password?: string;
      profile?: unknown;
      [key: string]: unknown;
    };
    return {
      ...rest,
      full_name: found.profile?.fullName ?? null,
      phone: found.profile?.phone ?? null,
      system_alerts: found.profile?.systemAlerts ?? true,
      teacher_leave_requests: found.profile?.teacherLeaveRequests ?? true,
    };
  }

  @Patch('profile')
  async patchProfile(
    @CurrentUser() user: { id: number },
    @Body()
    body: {
      full_name?: string;
      phone?: string;
      system_alerts?: boolean;
      teacher_leave_requests?: boolean;
    },
  ) {
    // An empty/whitespace-only value means "no change requested," not "clear
    // the name" — matches AdminProfileService.update's semantics. This used
    // to trim to '' and still write it (`fullName || null`), so a PATCH with
    // full_name: '   ' silently wiped an existing name instead of no-op'ing
    // like the admin dashboard's equivalent endpoint does for the same input.
    const fullName =
      typeof body?.full_name === 'string' && body.full_name.trim()
        ? body.full_name.trim()
        : undefined;
    const phone =
      typeof body?.phone === 'string' && body.phone.trim()
        ? body.phone.trim()
        : undefined;
    const systemAlerts =
      typeof body?.system_alerts === 'boolean' ? body.system_alerts : undefined;
    const teacherLeaveRequests =
      typeof body?.teacher_leave_requests === 'boolean'
        ? body.teacher_leave_requests
        : undefined;

    if (
      fullName !== undefined ||
      phone !== undefined ||
      systemAlerts !== undefined ||
      teacherLeaveRequests !== undefined
    ) {
      await this.db.profile.upsert({
        where: { userId: user.id },
        create: {
          userId: user.id,
          fullName: fullName ?? null,
          phone: phone ?? null,
          ...(systemAlerts !== undefined && { systemAlerts }),
          ...(teacherLeaveRequests !== undefined && { teacherLeaveRequests }),
        },
        update: {
          ...(fullName !== undefined && { fullName }),
          ...(phone !== undefined && { phone }),
          ...(systemAlerts !== undefined && { systemAlerts }),
          ...(teacherLeaveRequests !== undefined && { teacherLeaveRequests }),
        },
      });
    }

    return { success: true };
  }

  // Rooms - full CRUD (school-scoped)

  @Get('rooms')
  async listRooms(@CurrentUser() user: { id: number }) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) return { rooms: [] };
    const rooms = await this.db.room.findMany({
      where: { schoolId },
      orderBy: { name: 'asc' },
    });
    return {
      rooms: rooms.map((r) => ({
        id: r.id,
        room_number: r.roomNumber ?? r.name,
        room_name: r.roomName ?? null,
        capacity: r.capacity ?? null,
        location: r.location ?? null,
        facilities: Array.isArray(r.facilities) ? r.facilities : [],
        school_id: r.schoolId,
        is_active: (r as { isActive?: boolean }).isActive !== false,
      })),
    };
  }

  @Get('rooms/:id')
  async getRoom(
    @CurrentUser() user: { id: number },
    @Param() params: ResourceIdParamDto,
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');
    const room = await this.db.room.findFirst({
      where: { id: params.id, schoolId },
    });
    if (!room) throw new BadRequestException('Room not found');
    return {
      room: {
        id: room.id,
        room_number: room.roomNumber ?? room.name,
        room_name: room.roomName ?? null,
        capacity: room.capacity ?? null,
        location: room.location ?? null,
        facilities: Array.isArray(room.facilities) ? room.facilities : [],
        school_id: room.schoolId,
        is_active: (room as { isActive?: boolean }).isActive !== false,
      },
    };
  }

  @Post('rooms')
  async createRoom(
    @CurrentUser() user: { id: number },
    @Body()
    body: {
      room_number?: string;
      room_name?: string;
      capacity?: number | string;
      location?: string;
      facilities?: string[];
      is_active?: boolean;
    },
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');
    const roomNumber = String(body?.room_number ?? '').trim();
    if (!roomNumber) throw new BadRequestException('room_number is required');
    const room = await this.db.room.create({
      data: {
        schoolId,
        name: roomNumber, // keep legacy field in sync
        roomNumber,
        roomName:
          body?.room_name != null ? String(body.room_name).trim() : null,
        capacity:
          body?.capacity != null && String(body.capacity).trim() !== ''
            ? Number(body.capacity)
            : null,
        location: body?.location != null ? String(body.location).trim() : null,
        facilities: Array.isArray(body?.facilities)
          ? body.facilities.map((s) => String(s).trim()).filter(Boolean)
          : [],
        isActive: typeof body?.is_active === 'boolean' ? body.is_active : true,
      },
    });
    return {
      room: {
        id: room.id,
        room_number: room.roomNumber ?? room.name,
        room_name: room.roomName ?? null,
        capacity: room.capacity ?? null,
        location: room.location ?? null,
        facilities: Array.isArray(room.facilities) ? room.facilities : [],
        school_id: room.schoolId,
        is_active: (room as { isActive?: boolean }).isActive !== false,
      },
    };
  }

  /**
   * Creates several rooms in one call (e.g. "R101".."R110") so an admin
   * doesn't have to reopen the Manage Rooms dialog once per room. All rows
   * are inserted in a single transaction — either all rooms are created or
   * none are.
   */
  @Post('rooms/bulk')
  async bulkCreateRooms(
    @CurrentUser() user: { id: number },
    @Body()
    body: {
      rooms?: Array<{
        room_number?: string;
        room_name?: string;
        capacity?: number | string;
        location?: string;
        facilities?: string[];
        is_active?: boolean;
      }>;
    },
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');
    const items = Array.isArray(body?.rooms) ? body.rooms : [];
    if (items.length === 0)
      throw new BadRequestException('rooms must be a non-empty array');
    if (items.length > 100)
      throw new BadRequestException(
        'Cannot create more than 100 rooms at once',
      );
    const roomNumbers = items.map((r) => String(r?.room_number ?? '').trim());
    if (roomNumbers.some((n) => !n))
      throw new BadRequestException('room_number is required for every room');

    const created = await this.db.$transaction(
      items.map((item, i) =>
        this.db.room.create({
          data: {
            schoolId,
            name: roomNumbers[i],
            roomNumber: roomNumbers[i],
            roomName:
              item?.room_name != null ? String(item.room_name).trim() : null,
            capacity:
              item?.capacity != null && String(item.capacity).trim() !== ''
                ? Number(item.capacity)
                : null,
            location:
              item?.location != null ? String(item.location).trim() : null,
            facilities: Array.isArray(item?.facilities)
              ? item.facilities.map((s) => String(s).trim()).filter(Boolean)
              : [],
            isActive:
              typeof item?.is_active === 'boolean' ? item.is_active : true,
          },
        }),
      ),
    );
    return {
      rooms: created.map((room) => ({
        id: room.id,
        room_number: room.roomNumber ?? room.name,
        room_name: room.roomName ?? null,
        capacity: room.capacity ?? null,
        location: room.location ?? null,
        facilities: Array.isArray(room.facilities) ? room.facilities : [],
        school_id: room.schoolId,
        is_active: (room as { isActive?: boolean }).isActive !== false,
      })),
    };
  }

  @Patch('rooms/:id')
  async updateRoom(
    @CurrentUser() user: { id: number },
    @Param('id') id: string,
    @Body()
    body: {
      room_number?: string;
      room_name?: string;
      capacity?: number | string | null;
      location?: string | null;
      facilities?: string[] | null;
      is_active?: boolean;
    },
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');
    const room = await this.db.room.findFirst({
      where: { id, schoolId },
    });
    if (!room) throw new BadRequestException('Room not found');
    const roomNumber =
      body?.room_number !== undefined
        ? String(body.room_number ?? '').trim()
        : undefined;
    if (roomNumber !== undefined && !roomNumber)
      throw new BadRequestException('room_number cannot be empty');
    const updated = await this.db.room.update({
      where: { id },
      data: {
        ...(roomNumber !== undefined && { roomNumber, name: roomNumber }),
        ...(body?.room_name !== undefined && {
          roomName:
            body.room_name == null ? null : String(body.room_name).trim(),
        }),
        ...(body?.capacity !== undefined && {
          capacity:
            body.capacity == null || String(body.capacity).trim() === ''
              ? null
              : Number(body.capacity),
        }),
        ...(body?.location !== undefined && {
          location: body.location == null ? null : String(body.location).trim(),
        }),
        ...(body?.facilities !== undefined && {
          facilities:
            body.facilities == null
              ? []
              : body.facilities.map((s) => String(s).trim()).filter(Boolean),
        }),
        ...(typeof body?.is_active === 'boolean'
          ? { isActive: body.is_active }
          : {}),
      },
    });
    return {
      room: {
        id: updated.id,
        room_number: updated.roomNumber ?? updated.name,
        room_name: updated.roomName ?? null,
        capacity: updated.capacity ?? null,
        location: updated.location ?? null,
        facilities: Array.isArray(updated.facilities) ? updated.facilities : [],
        school_id: updated.schoolId,
        is_active: (updated as { isActive?: boolean }).isActive !== false,
      },
    };
  }

  @Delete('rooms/:id')
  async deleteRoom(
    @CurrentUser() user: { id: number },
    @Param('id') id: string,
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');
    const room = await this.db.room.findFirst({ where: { id, schoolId } });
    if (!room) throw new BadRequestException('Room not found');
    await this.db.room.delete({ where: { id } });
    return { success: true };
  }

  // Periods - full CRUD (school-scoped)

  @Get('periods')
  async listPeriods(@CurrentUser() user: { id: number }) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) return { periods: [] };
    const periods = await this.db.period.findMany({
      where: { schoolId },
      orderBy: { periodNumber: 'asc' },
    });
    return {
      periods: periods.map((p) => ({
        id: p.id,
        period_number: p.periodNumber,
        start_time: p.startTime,
        end_time: p.endTime,
        school_id: p.schoolId,
        is_active: (p as { isActive?: boolean }).isActive !== false,
      })),
    };
  }

  @Get('periods/:id')
  async getPeriod(
    @CurrentUser() user: { id: number },
    @Param() params: ResourceIdParamDto,
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');
    const period = await this.db.period.findFirst({
      where: { id: params.id, schoolId },
    });
    if (!period) throw new BadRequestException('Period not found');
    return {
      period: {
        id: period.id,
        period_number: period.periodNumber,
        start_time: period.startTime,
        end_time: period.endTime,
        school_id: period.schoolId,
        is_active: (period as { isActive?: boolean }).isActive !== false,
      },
    };
  }

  @Post('periods')
  async createPeriod(
    @CurrentUser() user: { id: number },
    @Body()
    body: {
      period_number?: number;
      start_time?: string;
      end_time?: string;
      is_active?: boolean;
    },
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');
    const periodNumber =
      body?.period_number != null ? Number(body.period_number) : 0;
    const startTime = String(body?.start_time ?? '').trim();
    const endTime = String(body?.end_time ?? '').trim();
    if (!startTime || !endTime)
      throw new BadRequestException('start_time and end_time are required');
    const period = await this.db.period.create({
      data: {
        schoolId,
        periodNumber,
        startTime,
        endTime,
        isActive: typeof body?.is_active === 'boolean' ? body.is_active : true,
      },
    });
    return {
      period: {
        id: period.id,
        period_number: period.periodNumber,
        start_time: period.startTime,
        end_time: period.endTime,
        school_id: period.schoolId,
        is_active: (period as { isActive?: boolean }).isActive !== false,
      },
    };
  }

  @Patch('periods/:id')
  async updatePeriod(
    @CurrentUser() user: { id: number },
    @Param('id') id: string,
    @Body()
    body: {
      period_number?: number;
      start_time?: string;
      end_time?: string;
      is_active?: boolean;
    },
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');
    const period = await this.db.period.findFirst({ where: { id, schoolId } });
    if (!period) throw new BadRequestException('Period not found');
    const updated = await this.db.period.update({
      where: { id },
      data: {
        ...(body?.period_number !== undefined && {
          periodNumber: Number(body.period_number),
        }),
        ...(body?.start_time !== undefined && {
          startTime: String(body.start_time).trim(),
        }),
        ...(body?.end_time !== undefined && {
          endTime: String(body.end_time).trim(),
        }),
        ...(typeof body?.is_active === 'boolean'
          ? { isActive: body.is_active }
          : {}),
      },
    });
    return {
      period: {
        id: updated.id,
        period_number: updated.periodNumber,
        start_time: updated.startTime,
        end_time: updated.endTime,
        school_id: updated.schoolId,
        is_active: (updated as { isActive?: boolean }).isActive !== false,
      },
    };
  }

  @Delete('periods/:id')
  async deletePeriod(
    @CurrentUser() user: { id: number },
    @Param('id') id: string,
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');
    const period = await this.db.period.findFirst({ where: { id, schoolId } });
    if (!period) throw new BadRequestException('Period not found');
    await this.db.period.delete({ where: { id } });
    return { success: true };
  }

  // Teachers - list (school-scoped). School admins cannot create teachers.

  @Get('teachers')
  async listTeachers(
    @CurrentUser() user: { id: number },
    @Query('limit') limit?: string,
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) return { teachers: [] };
    // Cap raised to 500: the teachers management page needs the full roster to
    // compute its own counts and filters, and 100 silently truncated it.
    const take = limit
      ? Math.min(Math.max(parseInt(limit, 10) || 50, 1), 500)
      : 50;

    const teacherSchools = await this.db.teacherSchool.findMany({
      where: { schoolId },
      take,
      include: {
        teacher: {
          include: {
            profile: true,
            teacherSectionAssignments: {
              where: { schoolId },
              include: { section: { include: { grade: true } } },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    const teacherIds = teacherSchools.map((ts) => ts.teacherId);
    const lastLogin = await lastLoginByUser(this.db, teacherIds);
    const [monthly, leavesAgg] = await Promise.all([
      this.teacherAttendance.monthly(undefined, schoolId),
      this.db.teacherLeave.groupBy({
        by: ['teacherId', 'status'],
        where: { schoolId, teacherId: { in: teacherIds } },
        _count: { _all: true },
      }),
    ]);
    // Same month-to-date figure as the dashboard card: no report on a past working day counts as absent.
    const pctByTeacher = new Map(
      monthly.monthlyData.map((m) => [
        Number(m.teacher_id),
        m.total_working_days > 0 ? m.attendance_percentage : 0,
      ]),
    );

    const leavesByTeacher: Record<number, number> = {};
    for (const row of leavesAgg ?? []) {
      const t = row.teacherId;
      const status = String(row.status ?? '').toLowerCase();
      if (status !== 'approved') continue;
      const count = row._count?._all ?? 0;
      leavesByTeacher[t] = (leavesByTeacher[t] ?? 0) + count;
    }

    return {
      teachers: teacherSchools.map((ts) => {
        const u = ts.teacher;
        const p = u?.profile;
        const attendancePercentage = pctByTeacher.get(ts.teacherId) ?? 0;
        const expYears = (() => {
          const raw = String(p?.experience ?? '').trim();
          const n = parseInt(raw, 10);
          return Number.isFinite(n) ? n : 0;
        })();
        return {
          id: String(u?.id ?? ts.teacherId),
          last_login: lastLogin.get(ts.teacherId)?.toISOString() ?? null,
          teacher_id: `TCH-${String(u?.id ?? ts.teacherId).slice(0, 8)}`,
          full_name: p?.fullName ?? u?.email ?? '',
          email: u?.email ?? '',
          phone: p?.phone ?? '',
          qualification: p?.qualification ?? '',
          experience_years: expYears,
          specialization: p?.specialization ?? '',
          status: u?.isActive === false ? 'Inactive' : 'Active',
          created_at:
            u?.createdAt?.toISOString?.() ?? ts.createdAt.toISOString(),
          attendance_percentage: attendancePercentage,
          leaves_taken: leavesByTeacher[ts.teacherId] ?? 0,
          teacher_schools: [
            {
              // Derived from TeacherSectionAssignment → section → grade (no longer stored on TeacherSchool).
              grades_assigned: [
                ...new Set(
                  (u?.teacherSectionAssignments ?? [])
                    .map((a: any) => a.section?.grade?.name)
                    .filter(Boolean),
                ),
              ],
              sections_assigned: [
                ...new Set(
                  (u?.teacherSectionAssignments ?? [])
                    .map((a: any) => a.section?.name)
                    .filter(Boolean),
                ),
              ],
              grade_sections_assigned: (() => {
                const byGrade = new Map<string, string[]>();
                for (const a of u?.teacherSectionAssignments ?? []) {
                  const gradeName = a.section?.grade?.name ?? '';
                  const sectionName = a.section?.name ?? '';
                  if (!gradeName) continue;
                  if (!byGrade.has(gradeName)) byGrade.set(gradeName, []);
                  const list = byGrade.get(gradeName)!;
                  if (sectionName && !list.includes(sectionName))
                    list.push(sectionName);
                }
                return [...byGrade.entries()].map(([grade, sections]) => ({
                  grade,
                  sections,
                }));
              })(),
              subjects: Array.isArray(ts.subjects) ? ts.subjects : [],
              working_days_per_week: ts.workingDaysPerWeek ?? 5,
              working_days: Array.isArray(ts.workingDays)
                ? ts.workingDays
                : [1, 2, 3, 4, 5],
              day_slots: ts.workingDaySlots ?? null,
              assigned_from: ts.assignedFrom
                ? ts.assignedFrom.toISOString().split('T')[0]
                : null,
              assigned_until: ts.assignedUntil
                ? ts.assignedUntil.toISOString().split('T')[0]
                : null,
              max_students_per_session: 30,
            },
          ],
        };
      }),
    };
  }

  // Students - list + create (school-scoped)

  @Get('students')
  async listStudents(
    @CurrentUser() user: { id: number },
    @Query('limit') limit?: string,
    @Query('page') page?: string,
    @Query('q') q?: string,
    @Query('grade') grade?: string,
    @Query('section') section?: string,
    @Query('status') status?: string,
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) return { students: [], page: 1, limit: 0, total: 0 };
    const take = limit
      ? Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200)
      : 50;
    const pageNum = page ? Math.max(parseInt(page, 10) || 1, 1) : 1;
    const skip = (pageNum - 1) * take;
    const query = String(q ?? '').trim();
    const gradeFilter = String(grade ?? '').trim();
    const sectionFilter = String(section ?? '').trim();
    const statusFilter = String(status ?? '').trim(); // active|inactive|all

    const studentSchoolWhere: {
      schoolId: string;
      grade?: string;
      section?: string;
      isActive?: boolean;
    } = { schoolId };
    if (gradeFilter && gradeFilter !== 'all')
      studentSchoolWhere.grade = gradeFilter;
    if (sectionFilter && sectionFilter !== 'all')
      studentSchoolWhere.section = sectionFilter; // exact: "Section A"
    if (statusFilter === 'active') studentSchoolWhere.isActive = true;
    if (statusFilter === 'inactive') studentSchoolWhere.isActive = false;

    const where = {
      role: Role.student,
      deletedAt: null, // trashed students are not listed
      studentSchools: { some: studentSchoolWhere },
      ...(query
        ? {
            OR: [
              { email: { contains: query, mode: 'insensitive' as const } },
              {
                profile: {
                  is: {
                    fullName: { contains: query, mode: 'insensitive' as const },
                  },
                },
              },
            ],
          }
        : {}),
    };

    // Lowest grade first, then section, then name. Grade sits on a to-many
    // relation and "Grade 10" string-sorts before "Grade 2", so sort the light
    // rows here and load full rows for just this page.
    // ponytail: sorts every match per request; move to SQL if a school passes ~10k students.
    const light = await this.db.user.findMany({
      where,
      select: {
        id: true,
        profile: { select: { fullName: true } },
        studentSchools: {
          where: { schoolId },
          select: { grade: true, section: true },
        },
      },
    });
    const gradeNum = (g?: string | null) => {
      const n = parseInt(String(g ?? '').replace(/\D+/g, ''), 10);
      return Number.isNaN(n) ? Number.MAX_SAFE_INTEGER : n;
    };
    light.sort((a, b) => {
      const sa = a.studentSchools[0];
      const sb = b.studentSchools[0];
      return (
        gradeNum(sa?.grade) - gradeNum(sb?.grade) ||
        String(sa?.section ?? '').localeCompare(String(sb?.section ?? '')) ||
        String(a.profile?.fullName ?? '').localeCompare(
          String(b.profile?.fullName ?? ''),
        ) ||
        a.id - b.id
      );
    });
    const total = light.length;
    const pageIds = light.slice(skip, skip + take).map((u) => u.id);
    const byId = new Map(
      (
        await this.db.user.findMany({
          where: { id: { in: pageIds } },
          include: {
            profile: true,
            studentSchools: { where: { schoolId }, include: { school: true } },
          },
        })
      ).map((u) => [u.id, u]),
    );
    const users = pageIds.flatMap((id) => byId.get(id) ?? []);
    const lastLogin = await lastLoginByUser(
      this.db,
      users.map((u) => u.id),
    );
    const students = users.map((u) => {
      const ss = (u.studentSchools ?? []).find((s) => s.schoolId === schoolId);
      const profileId = u.profile?.id ?? null;
      return {
        id: u.id,
        last_login: lastLogin.get(u.id)?.toISOString() ?? null,
        grade: ss?.grade ?? null,
        section: ss?.section ?? null,
        joining_code: ss?.joiningCode ?? null,
        school_id: schoolId,
        school_name: ss?.school?.name ?? null,
        is_active: ss?.isActive ?? true,
        enrolled_at: ss?.createdAt ?? null,
        profile_id: profileId,
        profile: {
          id: profileId,
          email: u.email,
          full_name: u.profile?.fullName ?? '',
          parent_name: u.profile?.parentName ?? null,
          parent_phone: u.profile?.parentPhone ?? null,
          created_at: u.profile?.createdAt ?? null,
        },
      };
    });
    return { students, page: pageNum, limit: take, total };
  }

  @Post('students')
  async createStudents(
    @CurrentUser() user: { id: number },
    @Body()
    body: {
      email?: string;
      password?: string;
      full_name?: string;
      parent_name?: string;
      parent_phone?: string;
      grade?: string;
      section?: string;
      joining_code?: string;
    },
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');
    const email = String(body?.email ?? '').trim();
    const password = body?.password;
    if (!email || !password)
      throw new BadRequestException('Email and password are required');
    parseSection(body?.section); // reject before any row is created
    parseGrade(body?.grade);
    parsePhone(body?.parent_phone);
    const existing = await this.db.user.findUnique({ where: { email } });
    if (existing) throw new BadRequestException('Email already exists');
    const hash = await bcrypt.hash(password, 10);
    const newUser = await this.db.user.create({
      data: {
        email,
        password: hash,
        initialPassword: password,
        mustChangePassword: true,
        role: Role.student,
        tenantId: schoolId,
      },
    });
    const profile = await this.db.profile.upsert({
      where: { userId: newUser.id },
      create: {
        userId: newUser.id,
        fullName: body?.full_name ?? null,
        parentName: body?.parent_name ?? null,
        parentPhone: body?.parent_phone ?? null,
        schoolId,
      },
      update: {
        fullName: body?.full_name ?? null,
        parentName: body?.parent_name ?? null,
        parentPhone: body?.parent_phone ?? null,
      },
    });
    const enrollment = await this.db.studentSchool.create({
      data: {
        studentId: newUser.id,
        schoolId,
        grade: body?.grade ?? null,
        section: body?.section ?? null,
        joiningCode: body?.joining_code ?? null,
        isActive: true,
      },
    });

    // Auto-enroll in courses for the school + grade
    await this.enrollmentService.enrollStudentInRelevantCourses(
      newUser.id,
      schoolId,
      body?.grade ?? null,
      body?.section ?? null,
    );
    return {
      success: true,
      student: {
        id: newUser.id,
        grade: body?.grade ?? null,
        section: body?.section ?? null,
        joining_code: enrollment.joiningCode ?? null,
        school_id: schoolId,
        is_active: true,
        enrolled_at: enrollment.createdAt,
        profile_id: profile.id,
        profile: {
          id: profile.id,
          email: newUser.email,
          full_name: profile.fullName ?? '',
          parent_name: profile.parentName ?? null,
          parent_phone: profile.parentPhone ?? null,
          created_at: profile.createdAt,
        },
      },
    };
  }

  @Post('students/bulk-import')
  async bulkImportStudents(
    @CurrentUser() user: { id: number },
    @Body()
    body: {
      students?: Array<{
        email?: string;
        password?: string;
        full_name?: string;
        parent_name?: string;
        parent_phone?: string;
        grade?: string;
        section?: string;
        joining_code?: string;
        is_active?: boolean;
      }>;
      dry_run?: boolean;
    },
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');

    const rows = Array.isArray(body?.students) ? body.students : [];
    if (rows.length === 0)
      throw new BadRequestException('No students provided');
    if (rows.length > 500)
      throw new BadRequestException(
        'Bulk import limit is 500 students per request',
      );

    const dryRun = Boolean(body?.dry_run);

    const results: Array<{
      index: number;
      email: string | null;
      success: boolean;
      error?: string;
      student_id?: number;
      generated_password?: string;
    }> = [];

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i] ?? {};
      const email = String(r.email ?? '')
        .trim()
        .toLowerCase();
      const password = String(r.password ?? '').trim();

      if (!email) {
        results.push({
          index: i,
          email: null,
          success: false,
          error: 'Email is required',
        });
        continue;
      }

      const exists = await this.db.user.findUnique({ where: { email } });
      if (exists) {
        results.push({
          index: i,
          email,
          success: false,
          error: 'Email already exists',
        });
        continue;
      }

      try {
        parseSection(r.section);
        parseGrade(r.grade);
        parsePhone(r.parent_phone);
      } catch (e: unknown) {
        results.push({
          index: i,
          email,
          success: false,
          error: e instanceof Error ? e.message : 'Invalid section',
        });
        continue;
      }

      const effectivePassword = password || deriveFriendlyPassword(r.full_name);
      const hash = await bcrypt.hash(effectivePassword, 10);

      if (dryRun) {
        results.push({
          index: i,
          email,
          success: true,
          generated_password: password ? undefined : effectivePassword,
        });
        continue;
      }

      try {
        const created = await this.db.$transaction(async (tx) => {
          const newUser = await tx.user.create({
            data: {
              email,
              password: hash,
              initialPassword: effectivePassword,
              mustChangePassword: true,
              role: Role.student,
              tenantId: schoolId,
              isActive: typeof r.is_active === 'boolean' ? r.is_active : true,
            },
          });

          // Validate cross-tenant ownership using tx so the newly created user
          // (not yet committed) is visible to the lookup.
          await this.db.assertCrossTenantUserIds(
            [newUser.id],
            schoolId,
            tx as any,
          );

          const profile = await tx.profile.upsert({
            where: { userId: newUser.id },
            create: {
              userId: newUser.id,
              fullName: r.full_name ?? null,
              parentName: r.parent_name ?? null,
              parentPhone: r.parent_phone ?? null,
              schoolId,
            },
            update: {
              fullName: r.full_name ?? null,
              parentName: r.parent_name ?? null,
              parentPhone: r.parent_phone ?? null,
            },
          });

          await tx.studentSchool.create({
            data: {
              studentId: newUser.id,
              schoolId,
              grade: r.grade ?? null,
              section: r.section ?? null,
              joiningCode: r.joining_code ?? null,
              isActive: typeof r.is_active === 'boolean' ? r.is_active : true,
            },
          });

          // Auto-enroll in courses for the school + grade
          await this.enrollmentService.enrollStudentInRelevantCourses(
            newUser.id,
            schoolId,
            r.grade ?? null,
            r.section ?? null,
          );

          return { userId: newUser.id, profileId: profile.id };
        });

        results.push({
          index: i,
          email,
          success: true,
          student_id: created.userId,
          generated_password: password ? undefined : effectivePassword,
        });
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : 'Failed to create student';
        results.push({ index: i, email, success: false, error: msg });
      }
    }

    const summary = {
      total: results.length,
      success: results.filter((r) => r.success).length,
      failed: results.filter((r) => !r.success).length,
      generated_passwords: results.filter(
        (r) => r.success && r.generated_password,
      ).length,
      dry_run: dryRun,
    };

    return { success: true, summary, results };
  }

  @Patch('students/:studentId')
  async updateStudent(
    @CurrentUser() user: { id: number },
    @Param('studentId') studentIdParam: string,
    @Body()
    body: {
      email?: string;
      full_name?: string;
      parent_name?: string;
      parent_phone?: string;
      grade?: string;
      section?: string | null;
      joining_code?: string | null;
      is_active?: boolean;
    },
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');
    const studentId = parseInt(String(studentIdParam), 10);
    if (!Number.isFinite(studentId) || studentId <= 0)
      throw new BadRequestException('Invalid student id');

    const existing = await this.db.user.findFirst({
      where: {
        id: studentId,
        role: Role.student,
        studentSchools: { some: { schoolId } },
      },
      include: { profile: true, studentSchools: { where: { schoolId } } },
    });
    if (!existing)
      throw new BadRequestException('Student not found in your school');

    const nextEmail =
      body?.email != null ? String(body.email).trim() : undefined;
    if (nextEmail && nextEmail !== existing.email) {
      const conflict = await this.db.user.findUnique({
        where: { email: nextEmail },
      });
      if (conflict) throw new BadRequestException('Email already exists');
    }

    const enrollment = (existing.studentSchools ?? [])[0];
    if (!enrollment) throw new BadRequestException('Enrollment not found');

    parsePhone(body.parent_phone); // reject before any row is written
    const hasProfilePatch =
      body.full_name !== undefined ||
      body.parent_name !== undefined ||
      body.parent_phone !== undefined;

    const enrollmentPatch: {
      grade?: string | null;
      section?: string | null;
      joiningCode?: string | null;
      isActive?: boolean;
    } = {};
    if (body.grade !== undefined) enrollmentPatch.grade = body.grade;
    if (body.section !== undefined) enrollmentPatch.section = body.section;
    if (body.joining_code !== undefined)
      enrollmentPatch.joiningCode = body.joining_code;
    if (typeof body.is_active === 'boolean')
      enrollmentPatch.isActive = body.is_active;

    const updated = await this.db.$transaction(async (tx) => {
      const u = nextEmail
        ? await tx.user.update({
            where: { id: studentId },
            data: { email: nextEmail },
          })
        : await tx.user.findUniqueOrThrow({ where: { id: studentId } });

      let p = existing.profile;
      if (hasProfilePatch) {
        p = await tx.profile.upsert({
          where: { userId: studentId },
          create: {
            userId: studentId,
            fullName:
              body.full_name !== undefined
                ? (body.full_name ?? null)
                : (existing.profile?.fullName ?? null),
            parentName:
              body.parent_name !== undefined
                ? (body.parent_name ?? null)
                : (existing.profile?.parentName ?? null),
            parentPhone:
              body.parent_phone !== undefined
                ? (body.parent_phone ?? null)
                : (existing.profile?.parentPhone ?? null),
            schoolId,
          },
          update: {
            ...(body.full_name !== undefined && {
              fullName: body.full_name ?? null,
            }),
            ...(body.parent_name !== undefined && {
              parentName: body.parent_name ?? null,
            }),
            ...(body.parent_phone !== undefined && {
              parentPhone: body.parent_phone ?? null,
            }),
          },
        });
      }

      let ss = enrollment;
      if (Object.keys(enrollmentPatch).length > 0) {
        ss = await tx.studentSchool.update({
          where: { id: enrollment.id },
          data: enrollmentPatch,
        });
      }

      return { u, p, ss };
    });
    if (nextEmail && nextEmail !== existing.email) {
      // Login identifier changed: end the previous holder's sessions.
      await this.authService.revokeAllAccess(studentId);
    }

    // If grade or section changed, auto-enroll in courses now accessible to
    // the new grade/section (section-gated courses depend on section too).
    const gradeChanged =
      body.grade !== undefined && parseGrade(body.grade) !== enrollment.grade;
    const sectionChanged =
      body.section !== undefined &&
      parseSection(body.section) !== enrollment.section;
    if (gradeChanged || sectionChanged) {
      await this.enrollmentService.syncStudentEnrollments(studentId);
    }

    const prof = updated.p;
    return {
      success: true,
      student: {
        id: updated.u.id,
        profile_id: prof?.id ?? null,
        grade: updated.ss.grade,
        section: updated.ss.section,
        joining_code: updated.ss.joiningCode,
        school_id: schoolId,
        is_active: updated.ss.isActive,
        enrolled_at: updated.ss.createdAt,
        profile: {
          id: prof?.id ?? '',
          email: updated.u.email,
          full_name: prof?.fullName ?? '',
          parent_name: prof?.parentName ?? null,
          parent_phone: prof?.parentPhone ?? null,
          created_at: prof?.createdAt ?? null,
        },
      },
    };
  }

  @Patch('students/:studentId/password')
  async changeStudentPassword(
    @CurrentUser() user: { id: number },
    @Param('studentId') studentIdParam: string,
    @Body() body: { password?: string },
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');
    const studentId = parseInt(String(studentIdParam), 10);
    if (!Number.isFinite(studentId) || studentId <= 0)
      throw new BadRequestException('Invalid student id');

    const password = String(body?.password ?? '');
    if (!password) throw new BadRequestException('Password is required');

    const existing = await this.db.user.findFirst({
      where: {
        id: studentId,
        role: Role.student,
        studentSchools: { some: { schoolId } },
      },
      select: { id: true },
    });
    if (!existing)
      throw new BadRequestException('Student not found in your school');

    const hash = await bcrypt.hash(password, 10);
    await this.db.user.update({
      where: { id: studentId },
      data: {
        password: hash,
        initialPassword: password,
        mustChangePassword: true,
      },
    });
    await this.authService.revokeAllAccess(studentId);
    return { success: true };
  }

  @Delete('students/:studentId')
  async deleteStudent(
    @CurrentUser() user: { id: number },
    @Param('studentId') studentIdParam: string,
    @Query('hard') hard?: string,
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');
    const studentId = parseInt(String(studentIdParam), 10);
    if (!Number.isFinite(studentId) || studentId <= 0)
      throw new BadRequestException('Invalid student id');
    const doHard = String(hard ?? 'true') === 'true';

    const existing = await this.db.user.findFirst({
      where: {
        id: studentId,
        role: Role.student,
        studentSchools: { some: { schoolId } },
      },
      include: { studentSchools: { where: { schoolId } } },
    });
    if (!existing)
      throw new BadRequestException('Student not found in your school');

    if (doHard) {
      // Soft delete: lands in the admin Trash so it can be restored.
      await this.db.user.update({
        where: { id: studentId },
        data: {
          deletedAt: new Date(),
          isActive: false,
          tokenVersion: { increment: 1 },
        },
      });
      await this.db.studentSchool.updateMany({
        where: { studentId },
        data: { isActive: false },
      });
      await this.authService.revokeAllAccess(studentId);
      return { success: true, deleted: true };
    }

    const enrollment = (existing.studentSchools ?? [])[0];
    if (enrollment) {
      await this.db.studentSchool.update({
        where: { id: enrollment.id },
        data: { isActive: false },
      });
    }
    await this.db.user.update({
      where: { id: studentId },
      data: { isActive: false },
    });
    await this.authService.revokeAllAccess(studentId);
    return { success: true, deleted: false, deactivated: true };
  }

  @Get('student-progress')
  async getStudentProgress(
    @CurrentUser() user: { id: number },
    @Query('course_id') courseId?: string,
    @Query('student_id') studentId?: string,
    @Query('grade') grade?: string,
    @Query('section') section?: string,
  ) {
    const schoolAdmin = await this.db.schoolAdmin.findFirst({
      where: { userId: user.id },
    });
    const schoolId = schoolAdmin?.schoolId;
    if (!schoolId) {
      return {
        students: [],
        teachers: [],
        courses: [],
        summary: {
          total_students: 0,
          students_with_progress: 0,
          students_completed: 0,
          average_system_progress: 0,
          total_courses: 0,
        },
      };
    }
    const schoolFilter: { schoolId: string; grade?: string; section?: string } =
      { schoolId };
    if (grade) schoolFilter.grade = grade;
    if (section) schoolFilter.section = section;

    // isActive/deletedAt exclusion matches /admin/student-progress and
    // /school-admin/students — without it, a deactivated or soft-deleted
    // student (who never appears in the Students Management table) still
    // inflated total_students/students_with_progress/students_completed here.
    const studentWhere: {
      role: Role;
      id?: number;
      isActive: boolean;
      deletedAt: null;
      studentSchools: { some: typeof schoolFilter };
    } = {
      role: Role.student,
      isActive: true,
      deletedAt: null,
      studentSchools: { some: schoolFilter },
    };
    if (studentId) {
      studentWhere.id = parseInt(studentId, 10) || 0;
    }
    const [totalStudents, allStudentsFiltered] = await Promise.all([
      // Real COUNT(*), decoupled from the `take: 5000` cap below — so
      // total_students stays accurate even for a pathologically large school.
      this.db.user.count({ where: studentWhere }),
      this.db.user.findMany({
        where: studentWhere,
        include: { profile: true, studentSchools: true },
        orderBy: { createdAt: 'desc' },
        // Defensive cap — protects against a pathologically large school
        // without affecting any realistically sized school's results.
        take: 5000,
      }),
    ]);
    const studentIds = allStudentsFiltered.map((u) => u.id);
    if (studentIds.length === 0) {
      return {
        students: [],
        teachers: [],
        courses: [],
        summary: {
          total_students: totalStudents,
          students_with_progress: 0,
          students_completed: 0,
          average_system_progress: 0,
          total_courses: 0,
        },
      };
    }
    // StudentCourse/CourseProgress have bare courseId columns with no
    // enforced FK to Course, so soft-deleting a course never cleans up its
    // enrollment/progress rows — without this filter a deleted course kept
    // contributing to total_courses, per-student course counts, and showed a
    // blank-titled row in the Courses tab (matches /admin/student-progress).
    const activeCourseIds = (
      await this.db.course.findMany({
        where: { deletedAt: null, isPublished: true },
        select: { id: true },
      })
    ).map((c) => c.id);
    const [studentCourses, courseProgress] = await Promise.all([
      this.db.studentCourse.findMany({
        where: {
          studentId: { in: studentIds },
          courseId: { in: activeCourseIds },
          ...(courseId ? { courseId } : {}),
        },
      }),
      this.db.courseProgress.findMany({
        where: {
          studentId: { in: studentIds },
          courseId: { in: activeCourseIds },
          ...(courseId ? { courseId } : {}),
        },
      }),
    ]);
    const courseIdsForQuery = Array.from(
      new Set<string>(studentCourses.map((sc) => sc.courseId)),
    );
    const [courses, schools] = await Promise.all([
      this.db.course.findMany({
        where: courseIdsForQuery.length
          ? { id: { in: courseIdsForQuery }, deletedAt: null }
          : { deletedAt: null },
      }),
      this.db.school.findMany({
        where: { id: schoolId },
      }),
    ]);
    const [allChapters, allContents] = courseIdsForQuery.length
      ? await Promise.all([
          this.db.chapter.findMany({
            where: { courseId: { in: courseIdsForQuery } },
            select: { id: true, courseId: true },
          }),
          this.db.chapterContent.findMany({
            where: { chapter: { courseId: { in: courseIdsForQuery } } },
            select: { id: true, chapterId: true },
          }),
        ])
      : [[], []];

    // Build content lookup maps
    const chapterToCourseS = new Map(
      allChapters.map((ch) => [ch.id, ch.courseId]),
    );
    const contentsByCourseS = new Map<
      string,
      Array<{ id: string; chapterId: string }>
    >();
    for (const c of allContents) {
      const cid = chapterToCourseS.get(c.chapterId);
      if (!cid) continue;
      const arr = contentsByCourseS.get(cid) ?? [];
      arr.push(c);
      contentsByCourseS.set(cid, arr);
    }
    const chaptersByCourseS = new Map<string, Array<{ id: string }>>();
    for (const ch of allChapters) {
      const arr = chaptersByCourseS.get(ch.courseId) ?? [];
      arr.push(ch);
      chaptersByCourseS.set(ch.courseId, arr);
    }

    const courseById = new Map(courses.map((c) => [c.id, c]));
    const schoolById = new Map(schools.map((s) => [s.id, s]));
    const studentsDto = allStudentsFiltered.map((u) => {
      const primarySchool = (u.studentSchools ?? [])[0];
      const school = primarySchool
        ? schoolById.get(primarySchool.schoolId)
        : undefined;
      const studentCourseForUser = studentCourses.filter(
        (sc) => sc.studentId === u.id,
      );
      const progressForUser = courseProgress.filter(
        (cp) => cp.studentId === u.id,
      );
      const courseIdsForStudent = Array.from(
        new Set<string>(studentCourseForUser.map((sc) => sc.courseId)),
      );
      const coursesForStudent = courseIdsForStudent.map((cid) => {
        const course = courseById.get(cid);
        const progressEntries = progressForUser.filter(
          (cp) => cp.courseId === cid,
        );
        // Same computeCourseProgress used by /admin/student-progress and
        // everywhere else in this controller — this endpoint used to have
        // its own hand-copied version whose completed-status rule (a plain
        // progressPercentage >= 100) didn't require completedChapters >=
        // totalChapters the way the shared util does, so a chapterless
        // course with one stray progress row could show "Completed" here
        // while the admin dashboard correctly showed the same student+course
        // as not completed.
        const computed = computeCourseProgress(
          chaptersByCourseS.get(cid) ?? [],
          contentsByCourseS.get(cid) ?? [],
          progressEntries,
        );
        const status: 'completed' | 'in_progress' | 'not_started' =
          computed.status === 'active' ? 'in_progress' : computed.status;
        return {
          course_id: cid,
          course_name: course?.title ?? '',
          total_chapters: computed.totalChapters,
          completed_chapters: computed.completedChapters,
          progress_percentage: Number(computed.progressPercentage.toFixed(2)),
          last_accessed: computed.lastAccessed
            ? computed.lastAccessed.toISOString()
            : '',
          enrolled_on:
            studentCourseForUser
              .find((sc) => sc.courseId === cid)
              ?.enrolledAt.toISOString() ?? '',
          status,
        };
      });
      const totalCourses = coursesForStudent.length;
      const completedCourses = coursesForStudent.filter(
        (c) => c.status === 'completed',
      ).length;
      const avgStudentProgress =
        totalCourses > 0
          ? coursesForStudent.reduce(
              (sum, c) => sum + c.progress_percentage,
              0,
            ) / totalCourses
          : 0;
      const lastActivity = coursesForStudent.reduce<Date | null>(
        (latest, c) => {
          if (!c.last_accessed) return latest;
          const d = new Date(c.last_accessed);
          return !latest || d > latest ? d : latest;
        },
        null,
      );
      return {
        student_id: String(u.id),
        full_name: u.profile?.fullName ?? '',
        email: u.email,
        grade: primarySchool?.grade ?? '',
        section: primarySchool?.section ?? undefined,
        school_id: primarySchool?.schoolId,
        school_name: school?.name,
        total_courses: totalCourses,
        completed_courses: completedCourses,
        in_progress_courses: coursesForStudent.filter(
          (c) => c.status === 'in_progress',
        ).length,
        average_progress: Number(avgStudentProgress.toFixed(2)),
        courses: coursesForStudent,
        last_activity: lastActivity,
      };
    });
    const studentsWithProgress = studentsDto.filter((s) => s.total_courses > 0);
    const studentsCompleted = studentsDto.filter(
      (s) => s.total_courses > 0 && s.completed_courses === s.total_courses,
    );
    const averageSystemProgress =
      studentsDto.length > 0
        ? studentsDto.reduce((sum, s) => sum + s.average_progress, 0) /
          studentsDto.length
        : 0;
    const teachers = await this.db.teacherSchool.findMany({
      where: { schoolId },
      include: { teacher: { include: { profile: true } } },
    });
    const allCourseIds = Array.from(
      new Set<string>(studentCourses.map((sc) => sc.courseId)),
    );
    const coursesDto = allCourseIds.map((cid) => {
      const course = courseById.get(cid);
      const enrolled = studentCourses.filter((sc) => sc.courseId === cid);
      const enrolledStudentIds = new Set(enrolled.map((sc) => sc.studentId));
      let completedCount = 0;
      let sumProgress = 0;
      let countProgress = 0;
      for (const s of studentsDto) {
        if (!enrolledStudentIds.has(Number(s.student_id))) continue;
        if (s.total_courses === 0) continue;
        const courseProgressEntry = s.courses.find((c) => c.course_id === cid);
        if (!courseProgressEntry) continue;
        sumProgress += courseProgressEntry.progress_percentage;
        countProgress += 1;
        if (courseProgressEntry.status === 'completed') completedCount += 1;
      }
      const enrolledCount = enrolledStudentIds.size;
      const averageProgress =
        countProgress > 0 ? sumProgress / countProgress : 0;
      const completionRate =
        enrolledCount > 0 ? (completedCount / enrolledCount) * 100 : 0;
      const enrolledGrades = [
        ...new Set(
          studentsDto
            .filter((s) => enrolledStudentIds.has(Number(s.student_id)))
            .map((s) => {
              const g = (s.grade ?? '').trim();
              const sec = (s.section ?? '').trim();
              if (!g) return '';
              return sec ? `${g}-${sec}` : g;
            })
            .filter(Boolean),
        ),
      ].sort();
      return {
        course_id: cid,
        course_name: course?.title ?? '',
        grade: enrolledGrades.join(', '),
        total_chapters: chaptersByCourseS.get(cid)?.length ?? 0,
        enrolled_students: enrolledCount,
        completed_students: completedCount,
        average_progress: Number(averageProgress.toFixed(2)),
        completion_rate: Number(completionRate.toFixed(2)),
      };
    });
    return {
      students: studentsDto,
      teachers: teachers.map((t) => ({
        teacher_id: String(t.teacherId),
        full_name: t.teacher?.profile?.fullName ?? '',
        email: t.teacher?.email ?? '',
      })),
      courses: coursesDto,
      summary: {
        total_students: totalStudents,
        students_with_progress: studentsWithProgress.length,
        students_completed: studentsCompleted.length,
        average_system_progress: Number(averageSystemProgress.toFixed(2)),
        average_school_progress: Number(averageSystemProgress.toFixed(2)),
        total_courses: allCourseIds.length,
      },
    };
  }

  // Courses - list (school's courses via CourseAccess) + progress

  @Get('courses')
  async listCourses(
    @CurrentUser() user: { id: number },
    @Query('status') status?: string,
    @Query('limit') limit?: string,
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) return { courses: [] };
    const take = limit
      ? Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100)
      : 100;
    const access = await this.db.courseAccess.findMany({
      // CourseAccess.course has onDelete: Cascade, but that only fires on a
      // hard delete — Course.delete() (soft-delete) just sets deletedAt and
      // leaves the CourseAccess grant in place, so a trashed course would
      // otherwise keep showing up here as if it still existed.
      where: { schoolId, course: { deletedAt: null } },
      take,
      include: {
        gradeAccess: {
          select: {
            gradeName: true,
            sectionAccess: { select: { sectionName: true } },
          },
        },
        course: {
          include: {
            chapters: {
              orderBy: { sortOrder: 'asc' },
              include: { contents: { orderBy: { sortOrder: 'asc' }, take: 1 } },
            },
            _count: { select: { chapters: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    let courses = access.map((a) => {
      // The course's own configured grades (CourseAccessGrade) — not derived
      // from enrollment, so a freshly created course with zero students
      // enrolled still reports the grade(s) it was actually set up for.
      const grades = Array.from(
        new Set(a.gradeAccess.map((g) => g.gradeName).filter(Boolean)),
      ).sort();
      const grade_access = a.gradeAccess.map((g) => ({
        grade: g.gradeName,
        sections: (g.sectionAccess ?? [])
          .map((s) => s.sectionName)
          .filter(Boolean),
      }));
      return {
        id: a.course.id,
        title: a.course.title,
        course_name: a.course.title,
        description: a.course.description ?? '',
        status: a.course.isPublished ? 'Published' : 'Draft',
        num_chapters: a.course._count.chapters,
        school_id: schoolId,
        grades,
        grade_access,
        chapters: (a.course.chapters ?? []).map((ch) => {
          const c0 = (ch.contents ?? [])[0];
          return {
            id: ch.id,
            order_number: ch.sortOrder,
            title: ch.title,
            learning_outcomes: [],
            content_type: c0?.contentType ?? 'material',
            content_url: c0?.contentUrl ?? '',
            content_description: c0?.contentText ?? '',
            is_published: a.course.isPublished,
            created_at: ch.createdAt.toISOString(),
          };
        }),
        created_at: a.course.createdAt.toISOString(),
        updated_at: a.course.updatedAt.toISOString(),
      };
    });
    if (status === 'Published')
      courses = courses.filter((c) => c.status === 'Published');
    if (status === 'Draft')
      courses = courses.filter((c) => c.status === 'Draft');
    return { courses };
  }

  @Get('courses/progress')
  async getCoursesProgress(@CurrentUser() user: { id: number }) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) return { progress: [] };
    const access = await this.db.courseAccess.findMany({
      where: { schoolId, course: { deletedAt: null } },
      include: { course: true },
    });
    const courseIds = access.map((a) => a.courseId);
    if (courseIds.length === 0) return { progress: [] };

    // StudentCourse.studentId is a bare column with no enforced FK to User
    // (no @relation in schema.prisma) — a ghost enrollment row (student
    // deleted elsewhere, or never a real member of this school) would
    // otherwise inflate total_students. Real membership of THIS school is
    // the source of truth, not the raw enrollment row.
    const studentSchools = await this.db.studentSchool.findMany({
      where: {
        schoolId,
        isActive: true,
        student: { role: Role.student, isActive: true, deletedAt: null },
      },
      select: { studentId: true, grade: true, section: true },
    });
    const realStudentIds = studentSchools.map((ss) => ss.studentId);
    const gradeByStudentId = new Map(
      studentSchools.map((ss) => [ss.studentId, ss.grade ?? '']),
    );
    const sectionByStudentId = new Map(
      studentSchools.map((ss) => [ss.studentId, ss.section ?? '']),
    );

    const enrollments = realStudentIds.length
      ? await this.db.studentCourse.findMany({
          where: {
            courseId: { in: courseIds },
            studentId: { in: realStudentIds },
          },
        })
      : [];
    const allStudentIds = Array.from(
      new Set(enrollments.map((e) => e.studentId)),
    );

    const progressRows = allStudentIds.length
      ? await this.db.courseProgress.findMany({
          where: {
            courseId: { in: courseIds },
            studentId: { in: allStudentIds },
          },
        })
      : [];

    const [chapters, chapterContents] = await Promise.all([
      this.db.chapter.findMany({
        where: { courseId: { in: courseIds } },
        select: { id: true, courseId: true },
      }),
      this.db.chapterContent.findMany({
        where: { chapter: { courseId: { in: courseIds } } },
        select: { id: true, chapterId: true, durationMinutes: true },
      }),
    ]);
    const chaptersByCourse = new Map<string, Array<{ id: string }>>();
    for (const ch of chapters) {
      if (!chaptersByCourse.has(ch.courseId))
        chaptersByCourse.set(ch.courseId, []);
      chaptersByCourse.get(ch.courseId)!.push({ id: ch.id });
    }
    const chapterToCourse = new Map(chapters.map((ch) => [ch.id, ch.courseId]));
    const contentsByCourse = new Map<
      string,
      Array<{ id: string; chapterId: string; durationMinutes: number | null }>
    >();
    for (const cc of chapterContents) {
      const cid = chapterToCourse.get(cc.chapterId);
      if (!cid) continue;
      if (!contentsByCourse.has(cid)) contentsByCourse.set(cid, []);
      contentsByCourse.get(cid)!.push(cc);
    }
    const totalChaptersByCourse: Record<string, number> = {};
    for (const ch of chapters) {
      totalChaptersByCourse[ch.courseId] =
        (totalChaptersByCourse[ch.courseId] ?? 0) + 1;
    }

    const byCourse: Record<
      string,
      {
        studentIds: number[];
        sum: number;
        count: number;
        completedSet: Set<number>;
        byGrade: Record<
          string,
          { total: number; completed: number; sum: number; count: number }
        >;
        byGradeSection: Record<
          string,
          {
            grade: string;
            section: string;
            total: number;
            completed: number;
            sum: number;
            count: number;
          }
        >;
        completedChaptersSum: number;
      }
    > = {};
    for (const cid of courseIds) {
      byCourse[cid] = {
        studentIds: [],
        sum: 0,
        count: 0,
        completedSet: new Set(),
        byGrade: {},
        byGradeSection: {},
        completedChaptersSum: 0,
      };
    }
    for (const e of enrollments) {
      byCourse[e.courseId]?.studentIds.push(e.studentId);
      const g = String(gradeByStudentId.get(e.studentId) ?? '').trim();
      const sec = String(sectionByStudentId.get(e.studentId) ?? '').trim();
      if (g) {
        if (!byCourse[e.courseId].byGrade[g])
          byCourse[e.courseId].byGrade[g] = {
            total: 0,
            completed: 0,
            sum: 0,
            count: 0,
          };
        byCourse[e.courseId].byGrade[g].total += 1;
        const gsKey = `${g}\0${sec}`;
        if (!byCourse[e.courseId].byGradeSection[gsKey])
          byCourse[e.courseId].byGradeSection[gsKey] = {
            grade: g,
            section: sec,
            total: 0,
            completed: 0,
            sum: 0,
            count: 0,
          };
        byCourse[e.courseId].byGradeSection[gsKey].total += 1;
      }
    }

    // Driven by enrollment (byCourse[cid].studentIds), not by presence of
    // progress rows — an enrolled student who never opened any content must
    // count as 0% in both the numerator and denominator, not be silently
    // excluded from the average entirely (the previous hand-rolled version
    // only ever iterated progressRows, so a course average could be
    // computed from a single active student while ignoring every other
    // enrolled-but-untouched one). Uses the same computeCourseProgress used
    // by the admin dashboard and student "My Learning" page so this number
    // can never drift from those.
    for (const e of enrollments) {
      const bucket = byCourse[e.courseId];
      if (!bucket) continue;
      const studentProgressRows = progressRows.filter(
        (r) => r.courseId === e.courseId && r.studentId === e.studentId,
      );
      const computed = computeCourseProgress(
        chaptersByCourse.get(e.courseId) ?? [],
        contentsByCourse.get(e.courseId) ?? [],
        studentProgressRows,
      );
      bucket.sum += computed.progressPercentage;
      bucket.count += 1;
      if (computed.status === 'completed') bucket.completedSet.add(e.studentId);
      bucket.completedChaptersSum += computed.completedChapters;
      const g = String(gradeByStudentId.get(e.studentId) ?? '').trim();
      const sec = String(sectionByStudentId.get(e.studentId) ?? '').trim();
      if (g && bucket.byGrade[g]) {
        bucket.byGrade[g].sum += computed.progressPercentage;
        bucket.byGrade[g].count += 1;
        if (computed.status === 'completed') bucket.byGrade[g].completed += 1;
      }
      const gsKey = `${g}\0${sec}`;
      if (g && bucket.byGradeSection[gsKey]) {
        bucket.byGradeSection[gsKey].sum += computed.progressPercentage;
        bucket.byGradeSection[gsKey].count += 1;
        if (computed.status === 'completed')
          bucket.byGradeSection[gsKey].completed += 1;
      }
    }

    const progress = access.map((a) => {
      const b = byCourse[a.courseId] ?? {
        studentIds: [],
        sum: 0,
        count: 0,
        completedSet: new Set<number>(),
        byGrade: {},
        byGradeSection: {},
        completedChaptersSum: 0,
      };
      const avg = b.count > 0 ? b.sum / b.count : 0;
      const grade_breakdown = Object.entries(b.byGrade).map(([grade, g]) => ({
        grade,
        total: g.total,
        completed: g.completed,
        average_progress:
          g.count > 0 ? Number((g.sum / g.count).toFixed(2)) : 0,
      }));
      const section_breakdown = Object.values(b.byGradeSection).map((g) => ({
        grade: g.grade,
        section: g.section || null,
        total: g.total,
        completed: g.completed,
        average_progress:
          g.count > 0 ? Number((g.sum / g.count).toFixed(2)) : 0,
      }));
      const totalChapters = totalChaptersByCourse[a.courseId] ?? 0;
      const avgCompletedChapters =
        b.studentIds.length > 0
          ? b.completedChaptersSum / b.studentIds.length
          : 0;
      return {
        course_id: a.courseId,
        total_students: b.studentIds.length,
        completed_students: b.completedSet.size,
        average_progress: Number(avg.toFixed(2)),
        total_chapters: totalChapters,
        chapters_completed: Number(avgCompletedChapters.toFixed(2)),
        grade_breakdown,
        section_breakdown,
      };
    });
    return { progress };
  }

  /** Subset of `ids` that are active students of `schoolId` (never other schools' students). */
  private async activeSchoolStudentIds(
    schoolId: string,
    ids: number[],
  ): Promise<number[]> {
    if (ids.length === 0) return [];
    const rows = await this.db.studentSchool.findMany({
      where: { schoolId, studentId: { in: ids }, isActive: true },
      select: { studentId: true },
    });
    return [...new Set(rows.map((r) => r.studentId))];
  }

  /** Whether this school has been granted the course (an arbitrary courseId must not be queryable). */
  private async schoolHasCourse(
    schoolId: string,
    courseId: string,
  ): Promise<boolean> {
    const access = await this.db.courseAccess.findFirst({
      where: { schoolId, courseId, course: { deletedAt: null } },
      select: { courseId: true },
    });
    return !!access;
  }

  @Get('courses/progress/students')
  async getCoursesProgressStudents(
    @CurrentUser() user: { id: number },
    @Query('courseId') courseId?: string,
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) return { students: [] };
    if (courseId && !(await this.schoolHasCourse(schoolId, courseId)))
      return { students: [] };
    const courseIds = courseId
      ? [courseId]
      : (
          await this.db.courseAccess.findMany({
            where: { schoolId, course: { deletedAt: null } },
            select: { courseId: true },
          })
        ).map((a) => a.courseId);
    if (courseIds.length === 0) return { students: [] };
    const enrollments = await this.db.studentCourse.findMany({
      where: { courseId: { in: courseIds } },
    });
    const studentIds = await this.activeSchoolStudentIds(
      schoolId,
      Array.from(new Set(enrollments.map((e) => e.studentId))),
    );
    if (studentIds.length === 0) return { students: [] };
    const users = await this.db.user.findMany({
      where: {
        id: { in: studentIds },
        role: Role.student,
        isActive: true,
        deletedAt: null,
      },
      include: { profile: true },
    });
    const progressRows = await this.db.courseProgress.findMany({
      where: { studentId: { in: studentIds }, courseId: { in: courseIds } },
    });
    const students = users.map((u) => {
      const perCourse = progressRows.filter((p) => p.studentId === u.id);
      const avg = perCourse.length
        ? perCourse.reduce((s, p) => s + p.progress, 0) / perCourse.length
        : 0;
      return {
        student_id: String(u.id),
        full_name: u.profile?.fullName ?? u.email,
        email: u.email,
        average_progress: Number(avg.toFixed(2)),
      };
    });
    return { students };
  }

  @Get('courses/progress/students/detail')
  async getCoursesProgressStudentDetail(
    @CurrentUser() user: { id: number },
    @Query('courseId') courseId?: string,
    @Query('studentId') studentId?: string,
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId || !courseId) return { students: [], chapters: [] };
    if (!(await this.schoolHasCourse(schoolId, courseId)))
      return { students: [], chapters: [] };
    const course = await this.db.course.findFirst({
      where: { id: courseId, deletedAt: null },
    });
    if (!course) return { students: [], chapters: [] };
    const studentIdNum = studentId ? parseInt(studentId, 10) : undefined;
    const enrollments = await this.db.studentCourse.findMany({
      where: {
        courseId,
        ...(studentIdNum ? { studentId: studentIdNum } : {}),
      },
    });
    const ids = await this.activeSchoolStudentIds(
      schoolId,
      enrollments.map((e) => e.studentId),
    );
    if (ids.length === 0) return { students: [], chapters: [] };
    const [progress, users, studentSchools, chapters, chapterContents] =
      await Promise.all([
        this.db.courseProgress.findMany({
          where: { courseId, studentId: { in: ids } },
        }),
        this.db.user.findMany({
          where: {
            id: { in: ids },
            role: Role.student,
            isActive: true,
            deletedAt: null,
          },
          include: { profile: true },
        }),
        this.db.studentSchool.findMany({
          where: { schoolId, studentId: { in: ids } },
          select: { studentId: true, grade: true, section: true },
        }),
        this.db.chapter.findMany({
          where: { courseId },
          orderBy: { sortOrder: 'asc' },
        }),
        this.db.chapterContent.findMany({
          where: { chapter: { courseId } },
          select: { id: true, chapterId: true, durationMinutes: true },
        }),
      ]);
    const ssByStudentId = new Map(
      studentSchools.map((ss) => [ss.studentId, ss]),
    );
    const chapterMeta = chapters.map((ch) => ({
      id: ch.id,
      title: ch.title,
      chapter_number: ch.sortOrder,
    }));
    const chapterShape = chapters.map((ch) => ({ id: ch.id }));
    const students = users.map((u) => {
      const ss = ssByStudentId.get(u.id);
      const per = progress.filter((r) => r.studentId === u.id);
      const byChapter = new Map(
        per.filter((r) => r.chapterId).map((r) => [String(r.chapterId), r]),
      );
      // Same computeCourseProgress used everywhere else — a chapter/content
      // item the student never touched must count as 0% in the overall
      // figure, not be excluded from the average (raw per.reduce() only
      // averaged the rows that existed, silently inflating students who'd
      // only opened a handful of items).
      const computed = computeCourseProgress(
        chapterShape,
        chapterContents,
        per,
      );
      return {
        id: String(u.id),
        full_name: u.profile?.fullName ?? u.email,
        email: u.email,
        grade: ss?.grade ?? '',
        section: ss?.section ?? '',
        overall_progress: computed.progressPercentage,
        completed: computed.status === 'completed',
        chapters: chapterMeta.map((ch) => ({
          id: ch.id,
          title: ch.title,
          chapter_number: ch.chapter_number,
          progress: Number((byChapter.get(ch.id)?.progress ?? 0).toFixed(2)),
        })),
        course_id: courseId,
        course_name: course?.title ?? '',
      };
    });
    return {
      students,
      chapters: chapterMeta,
      // backward-compatible field
      detail:
        students.length === 1
          ? {
              student_id: students[0].id,
              full_name: students[0].full_name,
              email: students[0].email,
              course_id: courseId,
              course_name: course?.title ?? '',
              progress_percentage: students[0].overall_progress,
              last_accessed: null,
            }
          : students.map((s) => ({
              student_id: s.id,
              full_name: s.full_name,
              email: s.email,
              course_id: courseId,
              course_name: course?.title ?? '',
              progress_percentage: s.overall_progress,
              last_accessed: null,
            })),
    };
  }

  // Schedules - ClassSchedule (schoolId, periodId, dayOfWeek)

  private static readonly DAY_MAP: Record<string, number> = {
    Sunday: 0,
    Monday: 1,
    Tuesday: 2,
    Wednesday: 3,
    Thursday: 4,
    Friday: 5,
    Saturday: 6,
  };

  @Get('schedules')
  async listSchedules(@CurrentUser() user: { id: number }) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) return { schedules: [] };
    const schedules = await this.db.classSchedule.findMany({
      where: { schoolId },
      orderBy: [{ dayOfWeek: 'asc' }, { id: 'asc' }],
    });
    const periodIds = Array.from(new Set(schedules.map((s) => s.periodId)));
    const roomIds = Array.from(
      new Set(schedules.map((s) => s.roomId).filter(Boolean)),
    ) as string[];
    const teacherIds = Array.from(
      new Set(schedules.map((s) => s.teacherId).filter(Boolean)),
    ) as number[];
    const periods =
      periodIds.length > 0
        ? await this.db.period.findMany({ where: { id: { in: periodIds } } })
        : [];
    const periodMap = new Map(periods.map((p) => [p.id, p]));
    const rooms =
      roomIds.length > 0
        ? await this.db.room.findMany({ where: { id: { in: roomIds } } })
        : [];
    const roomMap = new Map(rooms.map((r) => [r.id, r]));
    const teachers =
      teacherIds.length > 0
        ? await this.db.user.findMany({
            where: { id: { in: teacherIds } },
            include: { profile: true },
          })
        : [];
    const teacherMap = new Map(teachers.map((t) => [t.id, t]));
    const dayNames = Object.entries(SchoolAdminExtraController.DAY_MAP);
    return {
      schedules: schedules.map((s) => {
        const period = periodMap.get(s.periodId);
        const dayName = dayNames.find(([, n]) => n === s.dayOfWeek)?.[0];
        const room = s.roomId ? roomMap.get(s.roomId) : undefined;
        const teacher = s.teacherId ? teacherMap.get(s.teacherId) : undefined;
        const startTime = s.startTime ?? period?.startTime ?? '';
        const endTime = s.endTime ?? period?.endTime ?? '';
        return {
          id: s.id,
          school_id: s.schoolId,
          class_id: (s as { classId?: string | null }).classId ?? null,
          teacher_id: s.teacherId ? String(s.teacherId) : null,
          subject: (s as { subject?: string | null }).subject ?? '',
          grade: (s as { grade?: string | null }).grade ?? '',
          section: (s as { section?: string | null }).section ?? null,
          period_id: s.periodId,
          day_of_week: dayName ?? 'Monday',
          start_time: startTime,
          end_time: endTime,
          academic_year:
            (s as { academicYear?: string | null }).academicYear ??
            currentAcademicYear(),
          is_active: (s as { isActive?: boolean }).isActive !== false,
          notes: (s as { notes?: string | null }).notes ?? null,
          period: period
            ? {
                id: period.id,
                period_number: period.periodNumber,
                start_time: period.startTime,
                end_time: period.endTime,
              }
            : null,
          room: room
            ? {
                id: room.id,
                room_number: room.roomNumber ?? room.name,
                room_name: room.roomName ?? null,
                capacity: room.capacity ?? null,
              }
            : null,
          teacher: teacher
            ? {
                id: String(teacher.id),
                full_name: teacher.profile?.fullName ?? teacher.email,
                email: teacher.email,
              }
            : null,
        };
      }),
    };
  }

  @Get('schedules/:id')
  async getSchedule(
    @CurrentUser() user: { id: number },
    @Param() params: ResourceIdParamDto,
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');
    const schedule = await this.db.classSchedule.findFirst({
      where: { id: params.id, schoolId },
    });
    if (!schedule) throw new BadRequestException('Schedule not found');
    const [period, room, teacher] = await Promise.all([
      this.db.period.findFirst({ where: { id: schedule.periodId, schoolId } }),
      schedule.roomId
        ? this.db.room.findFirst({ where: { id: schedule.roomId, schoolId } })
        : null,
      schedule.teacherId
        ? this.db.user.findUnique({
            where: { id: schedule.teacherId },
            include: { profile: true },
          })
        : null,
    ]);
    const dayOfWeek =
      Object.entries(SchoolAdminExtraController.DAY_MAP).find(
        ([, n]) => n === schedule.dayOfWeek,
      )?.[0] ?? 'Monday';
    return {
      schedule: {
        id: schedule.id,
        school_id: schedule.schoolId,
        class_id: (schedule as { classId?: string | null }).classId ?? null,
        teacher_id: schedule.teacherId ? String(schedule.teacherId) : null,
        subject: (schedule as { subject?: string | null }).subject ?? '',
        grade: (schedule as { grade?: string | null }).grade ?? '',
        section: (schedule as { section?: string | null }).section ?? null,
        period_id: schedule.periodId,
        day_of_week: dayOfWeek,
        start_time: schedule.startTime ?? period?.startTime ?? '',
        end_time: schedule.endTime ?? period?.endTime ?? '',
        academic_year:
          (schedule as { academicYear?: string | null }).academicYear ??
          currentAcademicYear(),
        is_active: (schedule as { isActive?: boolean }).isActive !== false,
        notes: (schedule as { notes?: string | null }).notes ?? null,
        period: period
          ? {
              id: period.id,
              period_number: period.periodNumber,
              start_time: period.startTime,
              end_time: period.endTime,
            }
          : null,
        room: room
          ? {
              id: room.id,
              room_number: room.roomNumber ?? room.name,
              room_name: room.roomName ?? null,
              capacity: room.capacity ?? null,
            }
          : null,
        teacher: teacher
          ? {
              id: String(teacher.id),
              full_name: teacher.profile?.fullName ?? teacher.email,
              email: teacher.email,
            }
          : null,
      },
    };
  }

  @Post('schedules')
  async createSchedule(
    @CurrentUser() user: { id: number },
    @Body()
    body: {
      class_id?: string | null;
      teacher_id?: string | number | null;
      subject?: string;
      grade?: string;
      section?: string | null;
      day_of_week?: string;
      period_id?: string | null;
      room_id?: string | null;
      start_time?: string | null;
      end_time?: string | null;
      academic_year?: string | null;
      notes?: string | null;
      is_active?: boolean;
    },
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');
    const periodId = (body?.period_id as string | null) ?? null;
    const dayRaw = String(body?.day_of_week ?? 'Monday');
    const dayOfWeek = SchoolAdminExtraController.DAY_MAP[dayRaw] ?? 1;
    if (!periodId) throw new BadRequestException('period_id is required');
    const period = await this.db.period.findFirst({
      where: { id: periodId, schoolId },
    });
    if (!period) throw new BadRequestException('Invalid period_id');

    const teacherId =
      body?.teacher_id == null
        ? null
        : typeof body.teacher_id === 'number'
          ? body.teacher_id
          : parseInt(String(body.teacher_id), 10);
    const roomId = body?.room_id == null ? null : String(body.room_id);
    const grade = String(body?.grade ?? '').trim();
    const section = parseSection(body?.section);
    const subject = String(body?.subject ?? '').trim();
    if (!grade || !subject)
      throw new BadRequestException('grade and subject are required');
    await this.assertValidScheduleSection(schoolId, grade, section);
    if (teacherId == null || !Number.isFinite(teacherId) || teacherId <= 0) {
      throw new BadRequestException(
        'teacher_id is required — assign a teacher so the class can be pushed to their schedule',
      );
    }
    if (roomId) {
      const room = await this.db.room.findFirst({
        where: { id: roomId, schoolId },
      });
      if (!room) throw new BadRequestException('Invalid room_id');
    }
    await this.assertSchoolOperatesOnDay(schoolId, dayOfWeek);
    await this.assertTeacherSchedulable(
      schoolId,
      teacherId,
      dayOfWeek,
      periodId,
    );

    // Always the current year: the timetable only shows this year's classes, and
    // copying an older class used to send its old year, saving an invisible copy.
    const academicYear = currentAcademicYear();
    // Conflict checks: same room or teacher in same day+period+academic year
    // (previously unscoped by year, so the same teacher/day/period in a
    // DIFFERENT academic year falsely collided with an unrelated schedule).
    const conflictFilters = [{ teacherId }, ...(roomId ? [{ roomId }] : [])];
    if (conflictFilters.length > 0) {
      const conflict = await this.db.classSchedule.findFirst({
        where: {
          schoolId,
          dayOfWeek,
          periodId,
          academicYear,
          OR: conflictFilters,
        },
      });
      if (conflict)
        throw new BadRequestException(
          'Schedule conflict: teacher or room already assigned for this period',
        );
    }

    const schedule = await this.db.classSchedule.create({
      data: {
        schoolId,
        periodId,
        dayOfWeek,
        teacherId,
        roomId,
        grade,
        section,
        subject,
        classId: body?.class_id ?? null,
        academicYear,
        startTime: body?.start_time ?? null,
        endTime: body?.end_time ?? null,
        notes: body?.notes ?? null,
        isActive: typeof body?.is_active === 'boolean' ? body.is_active : true,
      },
    });
    return {
      schedule: {
        id: schedule.id,
        school_id: schedule.schoolId,
        class_id: (schedule as { classId?: string | null }).classId ?? null,
        teacher_id: schedule.teacherId ? String(schedule.teacherId) : null,
        subject: (schedule as { subject?: string | null }).subject ?? '',
        grade: (schedule as { grade?: string | null }).grade ?? '',
        section: (schedule as { section?: string | null }).section ?? null,
        period_id: schedule.periodId,
        day_of_week: dayRaw,
        room_id: schedule.roomId ?? null,
        start_time: schedule.startTime ?? period.startTime,
        end_time: schedule.endTime ?? period.endTime,
        academic_year:
          (schedule as { academicYear?: string | null }).academicYear ??
          currentAcademicYear(),
        is_active: (schedule as { isActive?: boolean }).isActive !== false,
        notes: (schedule as { notes?: string | null }).notes ?? null,
      },
    };
  }

  @Patch('schedules/:id')
  async updateSchedule(
    @CurrentUser() user: { id: number },
    @Param('id') id: string,
    @Body()
    body: {
      class_id?: string | null;
      teacher_id?: string | number | null;
      subject?: string;
      grade?: string;
      section?: string | null;
      day_of_week?: string;
      period_id?: string | null;
      room_id?: string | null;
      start_time?: string | null;
      end_time?: string | null;
      academic_year?: string | null;
      notes?: string | null;
      is_active?: boolean;
    },
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');
    const existing = await this.db.classSchedule.findFirst({
      where: { id, schoolId },
    });
    if (!existing) throw new BadRequestException('Schedule not found');
    const dayRaw =
      body?.day_of_week !== undefined ? String(body.day_of_week) : undefined;
    const dayOfWeek =
      dayRaw !== undefined
        ? (SchoolAdminExtraController.DAY_MAP[dayRaw] ?? existing.dayOfWeek)
        : existing.dayOfWeek;
    const periodId =
      body?.period_id !== undefined
        ? String(body.period_id ?? '')
        : existing.periodId;
    if (!periodId) throw new BadRequestException('period_id is required');
    if (periodId !== existing.periodId) {
      const period = await this.db.period.findFirst({
        where: { id: periodId, schoolId },
      });
      if (!period) throw new BadRequestException('Invalid period_id');
    }

    const teacherId =
      body?.teacher_id === undefined
        ? ((existing as { teacherId?: number | null }).teacherId ?? null)
        : body.teacher_id == null
          ? null
          : typeof body.teacher_id === 'number'
            ? body.teacher_id
            : parseInt(String(body.teacher_id), 10);
    const roomId =
      body?.room_id === undefined
        ? ((existing as { roomId?: string | null }).roomId ?? null)
        : body.room_id == null
          ? null
          : String(body.room_id);
    const grade =
      body?.grade === undefined
        ? ((existing as { grade?: string | null }).grade ?? '')
        : String(body.grade ?? '').trim();
    const section =
      body?.section === undefined
        ? ((existing as { section?: string | null }).section ?? null)
        : parseSection(body.section);
    const subject =
      body?.subject === undefined
        ? ((existing as { subject?: string | null }).subject ?? '')
        : String(body.subject ?? '').trim();
    if (!grade || !subject)
      throw new BadRequestException('grade and subject are required');
    await this.assertValidScheduleSection(schoolId, grade, section);
    if (teacherId == null || !Number.isFinite(teacherId) || teacherId <= 0) {
      throw new BadRequestException(
        'teacher_id is required — assign a teacher so the class can be pushed to their schedule',
      );
    }
    if (roomId) {
      const room = await this.db.room.findFirst({
        where: { id: roomId, schoolId },
      });
      if (!room) throw new BadRequestException('Invalid room_id');
    }
    await this.assertSchoolOperatesOnDay(schoolId, dayOfWeek);
    await this.assertTeacherSchedulable(
      schoolId,
      teacherId,
      dayOfWeek,
      periodId,
    );

    // Editing a class keeps it in (or brings it into) this year's timetable.
    const updateAcademicYear = currentAcademicYear();
    const updateConflictFilters = [
      ...(teacherId != null ? [{ teacherId }] : []),
      ...(roomId ? [{ roomId }] : []),
    ];
    if (updateConflictFilters.length > 0) {
      const conflict = await this.db.classSchedule.findFirst({
        where: {
          schoolId,
          dayOfWeek,
          periodId,
          academicYear: updateAcademicYear,
          id: { not: id },
          OR: updateConflictFilters,
        },
      });
      if (conflict)
        throw new BadRequestException(
          'Schedule conflict: teacher or room already assigned for this period',
        );
    }

    const updated = await this.db.classSchedule.update({
      where: { id },
      data: {
        periodId,
        dayOfWeek,
        teacherId,
        roomId,
        grade,
        section,
        subject,
        classId:
          body?.class_id !== undefined
            ? body.class_id
            : ((existing as { classId?: string | null }).classId ?? null),
        academicYear: updateAcademicYear,
        startTime:
          body?.start_time !== undefined
            ? body.start_time
            : ((existing as { startTime?: string | null }).startTime ?? null),
        endTime:
          body?.end_time !== undefined
            ? body.end_time
            : ((existing as { endTime?: string | null }).endTime ?? null),
        notes:
          body?.notes !== undefined
            ? body.notes
            : ((existing as { notes?: string | null }).notes ?? null),
        ...(typeof body?.is_active === 'boolean'
          ? { isActive: body.is_active }
          : {}),
      },
    });
    const period = await this.db.period.findFirst({
      where: { id: updated.periodId, schoolId },
    });
    return {
      schedule: {
        id: updated.id,
        school_id: updated.schoolId,
        class_id: (updated as { classId?: string | null }).classId ?? null,
        teacher_id: updated.teacherId ? String(updated.teacherId) : null,
        subject: (updated as { subject?: string | null }).subject ?? '',
        grade: (updated as { grade?: string | null }).grade ?? '',
        section: (updated as { section?: string | null }).section ?? null,
        period_id: updated.periodId,
        day_of_week:
          dayRaw ??
          Object.entries(SchoolAdminExtraController.DAY_MAP).find(
            ([, n]) => n === updated.dayOfWeek,
          )?.[0] ??
          'Monday',
        room_id: updated.roomId ?? null,
        start_time: updated.startTime ?? period?.startTime ?? null,
        end_time: updated.endTime ?? period?.endTime ?? null,
        academic_year:
          (updated as { academicYear?: string | null }).academicYear ??
          currentAcademicYear(),
        is_active: (updated as { isActive?: boolean }).isActive !== false,
        notes: (updated as { notes?: string | null }).notes ?? null,
      },
    };
  }

  @Delete('schedules/:id')
  async deleteSchedule(
    @CurrentUser() user: { id: number },
    @Param('id') id: string,
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');
    const existing = await this.db.classSchedule.findFirst({
      where: { id, schoolId },
    });
    if (!existing) throw new BadRequestException('Schedule not found');
    await this.db.classSchedule.delete({ where: { id } });
    return { success: true };
  }

  @Post('schedules/sync-to-teachers')
  async syncSchedulesToTeachers(
    @CurrentUser() user: { id: number },
    @Body() body?: { teacherIds?: string[] },
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');

    let teacherFilter: any = { not: null };
    if (
      body?.teacherIds &&
      Array.isArray(body.teacherIds) &&
      body.teacherIds.length > 0
    ) {
      const ids = body.teacherIds
        .map((id) => parseInt(String(id), 10))
        .filter((id) => !isNaN(id));
      if (ids.length > 0) {
        teacherFilter = { in: ids };
      }
    }

    console.log(
      `[SchoolAdminExtraController] syncSchedulesToTeachers: schoolId=${schoolId}, teacherFilter=${JSON.stringify(teacherFilter)}`,
    );
    const schedules = await this.db.classSchedule.findMany({
      where: { schoolId, isActive: true, teacherId: teacherFilter },
    });
    console.log(
      `[SchoolAdminExtraController] syncSchedulesToTeachers: found ${schedules.length} schedules to sync`,
    );

    // Group by teacher
    const byTeacher = new Map<number, typeof schedules>();
    for (const s of schedules) {
      if (s.teacherId == null) continue;
      if (!byTeacher.has(s.teacherId)) byTeacher.set(s.teacherId, []);
      byTeacher.get(s.teacherId)!.push(s);
    }

    const dayNames = Object.entries(SchoolAdminExtraController.DAY_MAP);
    let synced = 0;

    for (const [teacherId, teacherSchedules] of byTeacher) {
      const lines = teacherSchedules.map((s) => {
        const day =
          dayNames.find(([, n]) => n === s.dayOfWeek)?.[0] ??
          `Day ${s.dayOfWeek}`;
        const time =
          s.startTime && s.endTime ? ` (${s.startTime}-${s.endTime})` : '';
        return `${day}: ${s.subject ?? 'Class'} - ${s.grade ?? 'All'}${s.section ? `-${s.section}` : ''}${time}`;
      });

      await this.notificationsService.sendOne(user.id, teacherId, {
        title: 'Your Updated Schedule',
        message: `Your current schedule:\n${lines.join('\n')}`,
        type: 'schedule',
        allowReplies: false,
      });
      synced++;
    }

    return {
      synced,
      skipped: schedules.filter((s) => s.teacherId == null).length,
      success: true,
    };
  }

  // Notifications - list (sent/received/all), create (broadcast), recipients, PATCH

  @Get('notifications')
  async listNotifications(
    @CurrentUser() user: { id: number },
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('mode') mode?: string,
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('school_id') schoolIdParam?: string,
  ) {
    const take = Math.min(Math.max(parseInt(limit ?? '50', 10) || 50, 1), 100);
    const skip = Math.max(parseInt(offset ?? '0', 10) || 0, 0);
    const m = (mode ?? 'received').trim().toLowerCase() as
      | 'received'
      | 'sent'
      | 'all';
    const s = (status ?? 'all').trim().toLowerCase() as
      | 'all'
      | 'read'
      | 'unread';

    // For sent/all views, scope to this school's members only.
    let allowedRecipientIds: number[] | undefined;
    if (m === 'sent' || m === 'all') {
      const schoolId = schoolIdParam ?? (await this.getSchoolId(user.id));
      if (schoolId) {
        const [teacherRows, studentRows] = await Promise.all([
          this.db.teacherSchool.findMany({
            where: { schoolId },
            select: { teacherId: true },
          }),
          this.db.studentSchool.findMany({
            where: { schoolId },
            select: { studentId: true },
          }),
        ]);
        allowedRecipientIds = Array.from(
          new Set<number>([
            ...teacherRows.map((t) => t.teacherId),
            ...studentRows.map((s) => s.studentId),
          ]),
        );
      }
    }

    const { items, total } = await this.notificationsService.listWithProfiles(
      user.id,
      {
        mode: m,
        limit: take,
        offset: skip,
        search,
        status: s,
        allowedRecipientIds,
      },
    );
    return { notifications: items, total };
  }

  @Post('notifications')
  async createNotification(
    @CurrentUser() user: { id: number },
    @Body()
    body: {
      title?: string;
      message?: string;
      type?: string;
      recipientType?: string;
      recipients?: string[];
      school_id?: string;
      allowReplies?: boolean;
    },
  ) {
    const title = String(body?.title ?? '').trim();
    const message = String(body?.message ?? '').trim();
    if (!title || !message)
      throw new BadRequestException('Title and message are required');

    const recipientType = body?.recipientType ?? 'role';
    const recipients = Array.isArray(body?.recipients) ? body.recipients : [];
    const schoolId = body?.school_id ?? (await this.getSchoolId(user.id));
    let userIds: number[] = [];

    if (recipientType === 'role') {
      const queries = recipients.map((r) => {
        if (r === 'role:teacher') {
          return this.db.teacherSchool
            .findMany({
              where: { schoolId: schoolId ?? undefined },
              select: { teacherId: true },
            })
            .then((rows) => rows.map((t) => t.teacherId));
        }
        if (r === 'role:student') {
          return this.db.studentSchool
            .findMany({
              where: { schoolId: schoolId ?? undefined },
              select: { studentId: true },
            })
            .then((rows) => rows.map((s) => s.studentId));
        }
        return Promise.resolve([] as number[]);
      });
      userIds = (await Promise.all(queries)).flat();
    } else {
      // Individual recipients must belong to the caller's own school (same rule as
      // the teacher/student notification handlers) — never raw user ids.
      const requested = [
        ...new Set(
          recipients
            .map((id) => parseInt(id, 10))
            .filter((n) => Number.isInteger(n) && n > 0),
        ),
      ];
      const ownSchoolId = await this.getSchoolId(user.id);
      if (!ownSchoolId) throw new BadRequestException('School not found');
      const [teachers, students] = await Promise.all([
        this.db.teacherSchool.findMany({
          where: { schoolId: ownSchoolId, teacherId: { in: requested } },
          select: { teacherId: true },
        }),
        this.db.studentSchool.findMany({
          where: { schoolId: ownSchoolId, studentId: { in: requested } },
          select: { studentId: true },
        }),
      ]);
      userIds = [
        ...teachers.map((t) => t.teacherId),
        ...students.map((s) => s.studentId),
      ];
      if (userIds.length === 0)
        throw new BadRequestException('No valid recipients in your school');
    }

    const { sent } = await this.notificationsService.sendBroadcast(
      user.id,
      userIds,
      {
        title,
        message,
        type: body?.type,
        allowReplies: body?.allowReplies,
      },
    );
    return { sent, success: true };
  }

  @Get('notifications/recipients')
  async listNotificationRecipients(
    @CurrentUser() user: { id: number },
    @Query('school_id') schoolIdParam?: string,
  ) {
    const schoolId = schoolIdParam ?? (await this.getSchoolId(user.id));
    if (!schoolId) return { roles: [], users: [] };

    const [teacherCount, studentCount, teacherUsers, studentUsers] =
      await Promise.all([
        this.db.teacherSchool.count({
          where: { schoolId, teacher: { deletedAt: null } },
        }),
        this.db.studentSchool.count({
          where: { schoolId, student: { deletedAt: null } },
        }),
        this.db.teacherSchool.findMany({
          where: { schoolId, teacher: { deletedAt: null } },
        }),
        this.db.studentSchool.findMany({
          where: { schoolId, student: { deletedAt: null } },
          include: { student: { include: { profile: true } } },
        }),
      ]);

    const roles = [
      teacherCount > 0
        ? { id: 'role:teacher', name: 'All Teachers', count: teacherCount }
        : null,
      studentCount > 0
        ? { id: 'role:student', name: 'All Students', count: studentCount }
        : null,
    ].filter(
      (r): r is { id: string; name: string; count: number } => r !== null,
    );

    const teacherIds = Array.from(
      new Set(teacherUsers.map((t) => t.teacherId)),
    );
    const teachers =
      teacherIds.length > 0
        ? await this.db.user.findMany({
            where: { id: { in: teacherIds } },
            include: { profile: true },
          })
        : [];
    const teacherById = new Map(teachers.map((t) => [t.id, t]));

    const users = [
      ...teacherUsers
        .map((ts) => {
          const t = teacherById.get(ts.teacherId);
          return t
            ? {
                id: String(t.id),
                name: t.profile?.fullName ?? t.email,
                email: t.email,
                role: 'teacher' as const,
              }
            : null;
        })
        .filter((u): u is NonNullable<typeof u> => u !== null),
      ...studentUsers.map((ss) => ({
        id: String(ss.student.id),
        name: ss.student.profile?.fullName ?? ss.student.email,
        email: ss.student.email,
        role: 'student' as const,
      })),
    ];
    return { roles, users };
  }

  @Patch('notifications/:id')
  async updateNotification(
    @CurrentUser() user: { id: number },
    @Param('id') id: string,
    @Body() body: { is_read?: boolean; deleted?: boolean },
  ) {
    return this.notificationsService.markNotification(user.id, id, body);
  }

  // Reports - TeacherReport (school-scoped)

  @Get('reports')
  async getReports(
    @CurrentUser() user: { id: number },
    @Query('limit') limit?: string,
    @Query('pending') pending?: string,
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId)
      return {
        reports: [],
        stats: { total: 0, pending: 0, approved: 0, rejected: 0 },
      };
    // Cap raised to 500: the reports management page derives its own
    // Total/Pending/Approved/Rejected counts and per-teacher coverage from this
    // list, so a 100-row ceiling produced wrong numbers for busy schools.
    const take = limit
      ? Math.min(Math.max(parseInt(limit, 10) || 50, 1), 500)
      : 50;
    const where: { schoolId: string; status?: string } = { schoolId };
    if (pending === '1' || pending === 'true') where.status = 'submitted';
    const [reports, total, pendingCount, approvedCount, rejectedCount] =
      await Promise.all([
        this.db.teacherReport.findMany({
          where,
          orderBy: { reportDate: 'desc' },
          take,
        }),
        // Real COUNT(*) queries, scoped to the whole school — independent of
        // the `take` cap above, so stat cards stay accurate even when a
        // school has more reports than the list page fetches at once.
        this.db.teacherReport.count({ where: { schoolId } }),
        this.db.teacherReport.count({
          where: { schoolId, status: { in: ['submitted', 'reviewed'] } },
        }),
        this.db.teacherReport.count({
          where: { schoolId, status: 'approved' },
        }),
        this.db.teacherReport.count({
          where: { schoolId, status: 'rejected' },
        }),
      ]);
    const teacherIds = Array.from(new Set(reports.map((r) => r.teacherId)));
    const teachers =
      teacherIds.length > 0
        ? await this.db.user.findMany({
            where: { id: { in: teacherIds } },
            include: { profile: true },
          })
        : [];
    const teacherMap = new Map(teachers.map((t) => [t.id, t]));
    return {
      reports: reports.map((r) => {
        const t = teacherMap.get(r.teacherId);
        return {
          id: r.id,
          teacher_id: String(r.teacherId),
          school_id: r.schoolId,
          date: r.reportDate.toISOString(),
          grade: r.grade ?? '',
          section: r.section ?? '',
          period_id: r.periodId,
          status: toReportUiStatus(r.status as string),
          topics_taught: r.topicsTaught ?? '',
          subject: r.subject ?? '',
          activities: r.activities ?? '',
          student_count: r.studentCount ?? 0,
          duration_hours: r.durationHours ?? 0,
          notes: r.notes ?? '',
          teacher: {
            full_name: t?.profile?.fullName ?? t?.email ?? '',
            email: t?.email ?? '',
          },
        };
      }),
      stats: {
        total,
        pending: pendingCount,
        approved: approvedCount,
        rejected: rejectedCount,
      },
    };
  }

  @Get('reports/:id')
  async getReport(
    @CurrentUser() user: { id: number },
    @Param() params: ResourceIdParamDto,
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');
    const report = await this.db.teacherReport.findFirst({
      where: { id: params.id, schoolId },
    });
    if (!report) throw new BadRequestException('Report not found');
    const teacher = await this.db.user.findUnique({
      where: { id: report.teacherId },
      include: { profile: true },
    });
    return {
      report: {
        id: report.id,
        teacher_id: String(report.teacherId),
        school_id: report.schoolId,
        date: report.reportDate.toISOString(),
        grade: report.grade ?? '',
        section: report.section ?? '',
        period_id: report.periodId,
        status: toReportUiStatus(report.status as string),
        topics_taught: report.topicsTaught ?? '',
        subject: report.subject ?? '',
        activities: report.activities ?? '',
        student_count: report.studentCount ?? 0,
        duration_hours: report.durationHours ?? 0,
        notes: report.notes ?? '',
        teacher: {
          full_name: teacher?.profile?.fullName ?? teacher?.email ?? '',
          email: teacher?.email ?? '',
        },
      },
    };
  }

  @Patch('reports/bulk')
  async bulkUpdateReports(
    @CurrentUser() user: { id: number },
    @Body() body: { report_ids?: string[]; action?: string },
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');
    const ids = Array.isArray(body?.report_ids) ? body.report_ids : [];
    if (ids.length === 0) return { approved: 0 };
    // A missing/invalid action used to silently fall back to 'submitted' —
    // i.e. "Bulk Approve" would quietly no-op (reports were already
    // 'submitted') while still showing a success toast. Reject explicitly
    // instead so a caller bug like that surfaces immediately.
    if (body?.action !== 'approve' && body?.action !== 'reject') {
      throw new BadRequestException("action must be 'approve' or 'reject'");
    }
    const action = body.action === 'approve' ? 'approved' : 'rejected';
    await this.db.teacherReport.updateMany({
      where: { id: { in: ids }, schoolId },
      data: { status: action },
    });
    const affectedReports = await this.db.teacherReport.findMany({
      where: { id: { in: ids }, schoolId },
      select: { teacherId: true },
    });
    const [schoolAdmins, adminUsers] = await Promise.all([
      this.db.schoolAdmin.findMany({
        where: { schoolId },
        select: { userId: true },
      }),
      this.db.user.findMany({
        where: { role: Role.admin },
        select: { id: true },
      }),
    ]);
    await this.realtimeGateway.emitDashboardStatsForUsers([
      ...affectedReports.map((r) => r.teacherId),
      ...schoolAdmins.map((s) => s.userId),
      ...adminUsers.map((u) => u.id),
    ]);
    return { approved: ids.length };
  }

  @Patch('reports/:id')
  async updateReport(
    @CurrentUser() user: { id: number },
    @Param('id') id: string,
    @Body() body: { action?: string; status?: string },
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');
    const report = await this.db.teacherReport.findFirst({
      where: { id, schoolId },
    });
    if (!report) throw new BadRequestException('Report not found');
    const normalize = (s: string) => s.trim().toLowerCase();
    const status =
      body?.action === 'approve'
        ? 'approved'
        : body?.action === 'reject'
          ? 'rejected'
          : body?.status
            ? (() => {
                const v = normalize(body.status);
                if (v === 'approved') return 'approved';
                if (v === 'rejected') return 'rejected';
                if (v === 'pending' || v === 'submitted') return 'submitted';
                return report.status;
              })()
            : report.status;
    await this.db.teacherReport.update({
      where: { id },
      data: { status },
    });
    const [schoolAdmins, adminUsers] = await Promise.all([
      this.db.schoolAdmin.findMany({
        where: { schoolId },
        select: { userId: true },
      }),
      this.db.user.findMany({
        where: { role: Role.admin },
        select: { id: true },
      }),
    ]);
    const emitTargets = [
      report.teacherId,
      ...schoolAdmins.map((s) => s.userId),
      ...adminUsers.map((u) => u.id),
    ];
    try {
      await this.realtimeGateway.emitDashboardStatsForUsers(emitTargets);
    } catch {
      // Approval already persisted — never surface emit failures as HTTP 401.
    }
    return { success: true };
  }

  // Leaves - TeacherLeave (school-scoped)

  @Get('leaves')
  async listLeaves(
    @CurrentUser() user: { id: number },
    @Query('status') status?: string,
    @Query('limit') limit?: string,
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) return { leaves: [] };
    const take = limit
      ? Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100)
      : 50;
    const normalizeIn = (s: string) => s.trim().toLowerCase();
    const statusNorm = status ? normalizeIn(status) : '';
    const where: { schoolId: string; status?: string } = { schoolId };
    if (statusNorm && statusNorm !== 'all') where.status = statusNorm;
    const leaves = await this.db.teacherLeave.findMany({
      where,
      orderBy: { startDate: 'desc' },
      take,
      include: { teacher: { include: { profile: true } } },
    });
    const approverIds = Array.from(
      new Set(
        leaves
          .map((l) => (l.approvedBy ? parseInt(String(l.approvedBy), 10) : NaN))
          .filter((n) => Number.isFinite(n) && n > 0),
      ),
    );
    const approvers =
      approverIds.length > 0
        ? await this.db.user.findMany({
            where: { id: { in: approverIds } },
            include: { profile: true },
          })
        : [];
    const approverById = new Map<
      number,
      { id: string; full_name: string; email: string; role: string }
    >();
    for (const a of approvers) {
      approverById.set(a.id, {
        id: String(a.id),
        full_name: a.profile?.fullName ?? a.email,
        email: a.email,
        role: String(a.role),
      });
    }

    const toStatusOut = (s: string) => {
      const x = normalizeIn(s);
      if (x === 'approved') return 'Approved';
      if (x === 'rejected') return 'Rejected';
      if (x === 'cancelled') return 'Cancelled';
      return 'Pending';
    };
    return {
      leaves: leaves.map((l) => ({
        id: l.id,
        teacher_id: String(l.teacherId),
        school_id: l.schoolId,
        start_date: l.startDate.toISOString(),
        end_date: l.endDate.toISOString(),
        reason: l.reason,
        leave_type: (l as { leaveType?: string }).leaveType ?? 'General',
        ...leaveStageFields(l),
        status: toStatusOut(l.status),
        total_days: Math.max(
          1,
          Math.round(
            (Date.UTC(
              l.endDate.getUTCFullYear(),
              l.endDate.getUTCMonth(),
              l.endDate.getUTCDate(),
            ) -
              Date.UTC(
                l.startDate.getUTCFullYear(),
                l.startDate.getUTCMonth(),
                l.startDate.getUTCDate(),
              )) /
              (1000 * 60 * 60 * 24),
          ) + 1,
        ),
        substitute_required:
          (l as { substituteRequired?: boolean }).substituteRequired ?? false,
        created_at: l.createdAt.toISOString(),
        approved_by: l.approvedBy ?? null,
        approved_at: l.status === 'approved' ? l.updatedAt.toISOString() : null,
        // approvedBy records whoever last actioned the request (approve OR
        // reject — see updateLeave), so it doubles as the "reviewed by"
        // identity for a rejected leave too.
        reviewed_by: l.status === 'rejected' ? (l.approvedBy ?? null) : null,
        reviewed_at: l.status === 'rejected' ? l.updatedAt.toISOString() : null,
        profiles: {
          id: String(l.teacherId),
          full_name: l.teacher?.profile?.fullName ?? l.teacher?.email ?? '',
          email: l.teacher?.email ?? '',
        },
        reviewer: l.approvedBy
          ? (approverById.get(parseInt(String(l.approvedBy), 10)) ?? null)
          : null,
        approver: l.approvedBy
          ? (approverById.get(parseInt(String(l.approvedBy), 10)) ?? null)
          : null,
      })),
    };
  }

  @Get('leaves/:id')
  async getLeave(
    @CurrentUser() user: { id: number },
    @Param() params: ResourceIdParamDto,
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');
    const leave = await this.db.teacherLeave.findFirst({
      where: { id: params.id, schoolId },
      include: { teacher: { include: { profile: true } } },
    });
    if (!leave) throw new BadRequestException('Leave not found');
    return {
      leave: {
        id: leave.id,
        teacher_id: String(leave.teacherId),
        school_id: leave.schoolId,
        start_date: leave.startDate.toISOString(),
        end_date: leave.endDate.toISOString(),
        reason: leave.reason,
        leave_type: (leave as { leaveType?: string }).leaveType ?? 'General',
        status: leave.status,
        total_days: Math.max(
          1,
          Math.round(
            (Date.UTC(
              leave.endDate.getUTCFullYear(),
              leave.endDate.getUTCMonth(),
              leave.endDate.getUTCDate(),
            ) -
              Date.UTC(
                leave.startDate.getUTCFullYear(),
                leave.startDate.getUTCMonth(),
                leave.startDate.getUTCDate(),
              )) /
              (1000 * 60 * 60 * 24),
          ) + 1,
        ),
        created_at: leave.createdAt.toISOString(),
        approved_by: leave.approvedBy ?? null,
        approved_at:
          leave.status === 'approved' ? leave.updatedAt.toISOString() : null,
        profiles: {
          id: String(leave.teacherId),
          full_name:
            leave.teacher?.profile?.fullName ?? leave.teacher?.email ?? '',
          email: leave.teacher?.email ?? '',
        },
      },
    };
  }

  @Patch('leaves/:id')
  async updateLeave(
    @CurrentUser() user: { id: number },
    @Param('id') id: string,
    @Body()
    body: {
      action?: string;
      status?: string;
      admin_remarks?: string;
      approved_by?: string;
    },
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');
    const leave = await this.db.teacherLeave.findFirst({
      where: { id, schoolId },
    });
    if (!leave) throw new BadRequestException('Leave not found');
    if (leave.status === 'cancelled') {
      throw new BadRequestException(
        'This leave request was cancelled by the teacher.',
      );
    }
    // School admins can only act on a leave until 11pm IST the day before it
    // starts (same day for a leave starting today); after that only a system
    // admin can approve/reject it.
    if (isSchoolAdminLeaveDeadlinePassed(leave)) {
      throw new ForbiddenException(
        'The 11:00 PM deadline for school admins to act on this leave has passed. Please ask a system admin to approve or reject it.',
      );
    }
    const normalize = (s: string) => s.trim().toLowerCase();
    // An unrecognized action/status used to silently fall back to the
    // leave's current status and return 200 OK with no actual change —
    // matches admin's equivalent (AdminLeavesService.update) throwing
    // instead of guessing.
    if (body?.action === undefined && body?.status === undefined) {
      throw new BadRequestException('action or status is required');
    }
    const statusRaw =
      body?.action === 'approve'
        ? 'approved'
        : body?.action === 'reject'
          ? 'rejected'
          : body?.status
            ? normalize(body.status)
            : null;
    if (
      statusRaw !== 'approved' &&
      statusRaw !== 'rejected' &&
      statusRaw !== 'pending'
    ) {
      throw new BadRequestException(
        "action must be 'approve' or 'reject' (or status must be 'approved'/'rejected'/'pending')",
      );
    }
    // Emergency leave = two sequential approvals. The school admin is stage 1:
    // approving only records their stage — the leave stays pending (and no
    // attendance changes) until the system admin approves too. Rejecting at
    // either stage rejects the whole leave.
    const emergency = isEmergencyLeave(leave);
    if (emergency) {
      if (statusRaw === 'pending') {
        throw new BadRequestException(
          'An emergency leave can only be approved or rejected.',
        );
      }
      assertSchoolAdminStageOpen(leave);
    }
    // If the admin already approved (admin-filed leave), the school admin's
    // approval is the second one and finalises the leave.
    const status =
      emergency && statusRaw === 'approved' && leave.adminStatus !== 'approved'
        ? 'pending'
        : statusRaw;

    const updated = await this.db.teacherLeave.update({
      where: { id },
      data: {
        status,
        ...(emergency && {
          schoolAdminStatus: statusRaw,
          schoolAdminBy: String(user.id),
          schoolAdminAt: new Date(),
        }),
        ...(body?.admin_remarks !== undefined && {
          adminRemarks: body.admin_remarks,
        }),
        // Record whoever actioned the request for BOTH approve and reject —
        // previously this was nulled out on reject, silently discarding the
        // rejecter's identity ("Reviewed by" always showed N/A).
        approvedBy:
          status === 'approved' || status === 'rejected'
            ? (body?.approved_by ?? String(user.id))
            : undefined,
      },
    });

    // On approval, mark the leave's days Leave-Approved unless already Present.
    if (status === 'approved') {
      await applyApprovedLeaveToAttendance(this.db, updated);
    }

    // On rejection, revert any Leave-Approved days from a prior approval
    // (e.g. approve -> later flipped to reject) back to Unreported —
    // otherwise those Attendance rows stayed permanently stuck showing the
    // teacher as on approved leave for a leave that's no longer approved.
    if (status === 'rejected') {
      await revertLeaveApprovedAttendance(
        this.db,
        updated,
        getTodayIstDateStr(),
      );
    }

    // Notify the teacher when their leave is approved or rejected (in-app).
    // Skip no-op rewrites of the same status so retries don't spam the inbox.
    if (
      (status === 'approved' || status === 'rejected') &&
      leave.status !== status
    ) {
      const school = await this.db.school.findUnique({
        where: { id: updated.schoolId },
        select: { name: true },
      });
      const startLabel = updated.startDate.toISOString().split('T')[0];
      const endLabel = updated.endDate.toISOString().split('T')[0];
      const dateLabel =
        startLabel === endLabel ? startLabel : `${startLabel} to ${endLabel}`;
      const schoolLabel = school?.name?.trim() || 'your school';
      const statusLabel = status === 'approved' ? 'approved' : 'rejected';
      const remarks = updated.adminRemarks?.trim()
        ? ` Remarks: ${updated.adminRemarks.trim()}`
        : '';
      await this.notificationsService.sendOne(user.id, updated.teacherId, {
        title: `Leave request ${statusLabel}`,
        message: `Your leave request for ${dateLabel} at ${schoolLabel} has been ${statusLabel}.${remarks}`,
        type: 'system_alert',
        allowReplies: false,
      });
    }

    // Stage 1 of an emergency leave approved: tell the teacher it is now
    // waiting on the admin, and tell the admins their approval is needed.
    if (emergency && statusRaw === 'approved' && status === 'pending') {
      await this.notificationsService.sendOne(user.id, updated.teacherId, {
        title: 'Emergency leave: approved by school admin',
        message:
          "Your school admin approved your emergency leave. It is now waiting for the admin's approval — please contact the admin to request it.",
        type: 'system_alert',
        allowReplies: false,
      });
      const admins = await this.db.user.findMany({
        where: { role: Role.admin, isActive: true },
        select: { id: true },
      });
      await Promise.all(
        admins.map((a) =>
          this.notificationsService.sendOne(user.id, a.id, {
            title: 'Emergency leave awaiting your approval',
            message:
              "A school admin approved a teacher's emergency leave. Your approval is needed to finalise it.",
            type: 'system_alert',
            allowReplies: false,
          }),
        ),
      );
    }

    const [schoolAdmins, adminUsers] = await Promise.all([
      this.db.schoolAdmin.findMany({
        where: { schoolId },
        select: { userId: true },
      }),
      this.db.user.findMany({
        where: { role: Role.admin },
        select: { id: true },
      }),
    ]);
    await this.realtimeGateway.emitDashboardStatsForUsers([
      updated.teacherId,
      ...schoolAdmins.map((s) => s.userId),
      ...adminUsers.map((u) => u.id),
    ]);
    return { success: true };
  }

  /**
   * School admin files an EMERGENCY leave on behalf of a teacher (e.g. the
   * teacher phoned in). No time cutoff, but strict: reason required and the
   * start can be at most 2 days back. The school admin filing it is approval
   * stage 1; it stays pending until the system admin approves (stage 2), and
   * only then are the days marked Leave-Approved.
   */
  @Post('leaves')
  async createEmergencyLeave(
    @CurrentUser() user: { id: number },
    @Body()
    body: {
      teacher_id?: number | string;
      start_date?: string;
      end_date?: string;
      reason?: string;
    },
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');
    const teacherId = Number(body?.teacher_id);
    const { start_date, end_date, reason } = body ?? {};
    if (!Number.isInteger(teacherId) || !start_date || !end_date) {
      throw new BadRequestException(
        'teacher_id, start_date and end_date are required',
      );
    }
    const start = new Date(start_date + 'T00:00:00.000Z');
    const end = new Date(end_date + 'T23:59:59.999Z');
    if (isNaN(start.getTime()) || isNaN(end.getTime())) {
      throw new BadRequestException('Invalid date format. Use YYYY-MM-DD.');
    }
    if (start > end)
      throw new BadRequestException('End date must be on or after start date');
    assertLeaveSpan(start_date, end_date);
    assertEmergencyLeaveAllowed(start_date, reason, getTodayIstDateStr());

    const assigned = await this.db.teacherSchool.findFirst({
      where: { teacherId, schoolId },
      select: { schoolId: true },
    });
    if (!assigned)
      throw new BadRequestException('Teacher is not assigned to this school');

    const overlap = await this.db.teacherLeave.findFirst({
      where: {
        teacherId,
        schoolId,
        startDate: { lte: end },
        endDate: { gte: start },
        status: { in: ['pending', 'approved'] },
      },
      select: { id: true },
    });
    if (overlap) {
      throw new BadRequestException(
        'This teacher already has a pending or approved leave overlapping these dates.',
      );
    }

    // The school admin filing it IS stage 1 (approved). It stays pending until
    // the system admin approves — attendance only changes on final approval.
    const leave = await this.db.teacherLeave.create({
      data: {
        teacherId,
        schoolId,
        startDate: start,
        endDate: end,
        reason: reason!.trim(),
        leaveType: EMERGENCY_LEAVE_TYPE,
        status: 'pending',
        schoolAdminStatus: 'approved',
        schoolAdminBy: String(user.id),
        schoolAdminAt: new Date(),
        adminStatus: 'pending',
      },
    });

    await this.notificationsService.sendOne(user.id, teacherId, {
      title: 'Emergency leave recorded — awaiting admin approval',
      message: `Your school admin recorded an emergency leave for ${start_date} to ${end_date} (reason: ${reason!.trim()}). It is approved by the school admin and waiting for the admin's approval.`,
      type: 'system_alert',
      allowReplies: false,
    });
    const admins = await this.db.user.findMany({
      where: { role: Role.admin, isActive: true },
      select: { id: true },
    });
    await Promise.all(
      admins.map((a) =>
        this.notificationsService.sendOne(user.id, a.id, {
          title: 'Emergency leave awaiting your approval',
          message: `A school admin recorded an emergency leave for a teacher (${start_date} to ${end_date}). Your approval is needed to finalise it.`,
          type: 'system_alert',
          allowReplies: false,
        }),
      ),
    );
    await this.realtimeGateway.emitDashboardStatsForUsers([
      teacherId,
      user.id,
      ...admins.map((a) => a.id),
    ]);
    return { success: true, leave_id: leave.id };
  }

  // Password reset requests - scoped to this school admin's school

  // Mirrors admin's GET password-reset-requests/pending-count — the admin
  // sidebar shows a live-updating pending-request badge via this endpoint
  // (see usePendingPasswordResetCount), but school admins had no equivalent
  // to power the same badge, school-scoped to their own requests.
  @SkipThrottle({ default: true })
  @Get('password-reset-requests/pending-count')
  async pendingPasswordResetCount(@CurrentUser() user: { id: number }) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) return { count: 0 };
    const count = await this.db.passwordResetRequest.count({
      where: { status: 'pending', schoolId },
    });
    return { count };
  }

  @Get('password-reset-requests')
  async listPasswordResetRequests(
    @CurrentUser() user: { id: number },
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('search') search?: string,
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) return { requests: [], total: 0 };
    return this.passwordResetRequestService.list({
      status: status && status !== 'all' ? status : undefined,
      limit: limit ? Math.min(parseInt(limit, 10) || 100, 200) : 100,
      offset: offset ? Math.max(parseInt(offset, 10) || 0, 0) : 0,
      search: search || undefined,
      schoolId,
    });
  }

  @Patch('password-reset-requests')
  async updatePasswordResetRequests(
    @CurrentUser() user: { id: number },
    @Body()
    body: {
      id?: string;
      status?: string;
      notes?: string;
      approved_by?: string;
      temp_password?: string;
    },
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');
    return this.passwordResetRequestService.update(
      {
        id: String(body?.id ?? '').trim(),
        status: String(body?.status ?? '').trim(),
        notes: body?.notes,
        // Always the real actor: a client-supplied approved_by would let an admin attribute the approval to someone else.
        approved_by: String(user.id),
        temp_password: body?.temp_password,
      },
      { restrictToSchoolId: schoolId },
    );
  }

  @Delete('password-reset-requests')
  async deletePasswordResetRequests(
    @CurrentUser() user: { id: number },
    @Query('id') id?: string,
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');
    const trimmed = (id ?? '').trim();
    if (!trimmed) throw new BadRequestException('id is required');
    // Verify the request belongs to this school before deleting
    const request = await this.db.passwordResetRequest.findUnique({
      where: { id: trimmed },
      select: { schoolId: true },
    });
    if (!request)
      throw new BadRequestException('Password reset request not found');
    if (request.schoolId !== schoolId) {
      throw new ForbiddenException(
        'You do not have permission to delete this request',
      );
    }
    await this.passwordResetRequestService.delete(trimmed);
    return { success: true };
  }

  // Data export - stub for compatibility

  @Get('data/export')
  exportData(@CurrentUser() _user: { id: number }) {
    return { export: [], message: 'Export not implemented.' };
  }

  @Post('data/import')
  async importData(
    @CurrentUser() user: { id: number },
    @Body() dto: DataImportDto,
  ) {
    const schoolId = await this.getSchoolId(user.id);
    if (!schoolId) throw new BadRequestException('School not found');

    const rows = Array.isArray(dto.records) ? dto.records : [];

    if (dto.type === 'students') {
      if (rows.length === 0)
        throw new BadRequestException('No records provided');
      if (rows.length > 500)
        throw new BadRequestException(
          'Import limit is 500 records per request',
        );

      const results: Array<{
        index: number;
        email: string | null;
        success: boolean;
        error?: string;
        generated_password?: string;
      }> = [];

      for (let i = 0; i < rows.length; i++) {
        const r = rows[i] ?? {};
        const email = String(r.email ?? '')
          .trim()
          .toLowerCase();
        if (!email) {
          results.push({
            index: i,
            email: null,
            success: false,
            error: 'email is required',
          });
          continue;
        }
        const exists = await this.db.user.findUnique({ where: { email } });
        if (exists) {
          results.push({
            index: i,
            email,
            success: false,
            error: 'Email already exists',
          });
          continue;
        }
        const rawPassword = String(r.password ?? '').trim();
        const effectivePassword =
          rawPassword ||
          deriveFriendlyPassword(r.full_name as string | undefined);
        const hash = await bcrypt.hash(effectivePassword, 10);
        try {
          await this.db.$transaction(async (tx) => {
            const newUser = await tx.user.create({
              data: {
                email,
                password: hash,
                initialPassword: effectivePassword,
                mustChangePassword: true,
                role: Role.student,
                tenantId: schoolId,
                isActive: true,
              },
            });
            // Validate cross-tenant ownership using tx so the newly created user
            // (not yet committed) is visible to the lookup.
            await this.db.assertCrossTenantUserIds(
              [newUser.id],
              schoolId,
              tx as any,
            );
            await tx.profile.upsert({
              where: { userId: newUser.id },
              create: {
                userId: newUser.id,
                fullName: r.full_name != null ? String(r.full_name) : null,
                parentName:
                  r.parent_name != null ? String(r.parent_name) : null,
                parentPhone:
                  r.parent_phone != null ? String(r.parent_phone) : null,
                schoolId,
              },
              update: {
                fullName: r.full_name != null ? String(r.full_name) : null,
              },
            });
            await tx.studentSchool.create({
              data: {
                studentId: newUser.id,
                schoolId,
                grade: r.grade != null ? String(r.grade) : null,
                section: r.section != null ? String(r.section) : null,
                isActive: true,
              },
            });

            // Auto-enroll in courses for the school + grade
            await this.enrollmentService.enrollStudentInRelevantCourses(
              newUser.id,
              schoolId,
              r.grade != null ? String(r.grade) : null,
              r.section != null ? String(r.section) : null,
            );
          });
          results.push({
            index: i,
            email,
            success: true,
            generated_password: rawPassword ? undefined : effectivePassword,
          });
        } catch (e) {
          results.push({
            index: i,
            email,
            success: false,
            error: e instanceof Error ? e.message : 'Failed to create student',
          });
        }
      }

      return {
        success: true,
        school_id: schoolId,
        type: 'students',
        imported: results.filter((r) => r.success).length,
        failed: results.filter((r) => !r.success).length,
        results,
      };
    }

    throw new BadRequestException(
      `Import type "${dto.type}" is not supported. Supported: students`,
    );
  }
}
