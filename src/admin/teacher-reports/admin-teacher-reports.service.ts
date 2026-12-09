import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../../database/database.service';
import { getTodayIstDateStr } from '../../common/utils/date.util';

export type DayStatus = 'submitted' | 'missing' | 'off';

/**
 * Today's report status and month-to-date tally per teacher. A teacher is
 * expected on a weekday in any of their schools' workingDays.
 * ponytail: uses current workingDays and ignores holidays/leaves; switch to
 * the attendance working-days history + calendar if the month tally must match attendance.
 */
export function buildSubmissionStatus(
  teachers: { id: number; name: string; email: string; schools: string[]; workingDays: number[] }[],
  reportDates: { teacherId: number; date: string }[],
  today: string,
) {
  const [y, m, d] = today.split('-').map(Number);
  const weekdayOf = (day: number) => new Date(Date.UTC(y, m - 1, day)).getUTCDay();
  const datesBy = new Map<number, Set<string>>();
  for (const r of reportDates) {
    if (!datesBy.has(r.teacherId)) datesBy.set(r.teacherId, new Set());
    datesBy.get(r.teacherId)!.add(r.date);
  }
  const rank: Record<DayStatus, number> = { missing: 0, submitted: 1, off: 2 };
  const rows = teachers
    .map((t) => {
      const days = new Set(t.workingDays);
      const dates = datesBy.get(t.id) ?? new Set<string>();
      // One entry per day of the month so far: the register strip on the overview.
      const register: DayStatus[] = [];
      for (let day = 1; day <= d; day++) {
        const iso = `${today.slice(0, 8)}${String(day).padStart(2, '0')}`;
        register.push(dates.has(iso) ? 'submitted' : days.has(weekdayOf(day)) ? 'missing' : 'off');
      }
      const expected = register.filter((x, i) => days.has(weekdayOf(i + 1))).length;
      const status: DayStatus = dates.has(today) ? 'submitted' : days.has(weekdayOf(d)) ? 'missing' : 'off';
      return { id: t.id, name: t.name, email: t.email, schools: t.schools, status, month_reported: dates.size, month_expected: expected, register };
    })
    .sort((a, b) => rank[a.status] - rank[b.status] || a.name.localeCompare(b.name));
  const count = (s: DayStatus) => rows.filter((r) => r.status === s).length;
  return {
    date: today,
    today: { submitted: count('submitted'), missing: count('missing'), off: count('off') },
    month: {
      reported: rows.reduce((n, r) => n + r.month_reported, 0),
      expected: rows.reduce((n, r) => n + r.month_expected, 0),
    },
    teachers: rows,
  };
}

export interface ListTeacherReportsOptions {
  schoolId?: string;
  teacherId?: string;
  grade?: string;
  section?: string;
  date?: string;
  from?: string;
  to?: string;
  search?: string;
  limit?: string;
  status?: string;
}

@Injectable()
export class AdminTeacherReportsService {
  constructor(private readonly db: DatabaseService) {}

  private static readonly VALID_STATUSES = [
    'submitted',
    'reviewed',
    'approved',
    'rejected',
  ];

  async list(opts: ListTeacherReportsOptions) {
    const {
      schoolId,
      teacherId: teacherIdParam,
      grade,
      section,
      date,
      from,
      to,
      search,
      limit,
      status,
    } = opts;

    const where: {
      schoolId?: string;
      teacherId?: number;
      grade?: string;
      section?: string;
      reportDate?: { gte?: Date; lte?: Date };
      status?: string;
    } = {};

    if (schoolId) {
      where.schoolId = schoolId;
    }

    if (teacherIdParam) {
      const parsedTeacherId = parseInt(teacherIdParam, 10);
      if (!Number.isNaN(parsedTeacherId)) {
        where.teacherId = parsedTeacherId;
      }
    }

    if (grade) {
      where.grade = grade;
    }

    if (section) {
      where.section = section;
    }

    if (date) {
      const start = new Date(`${date}T00:00:00.000Z`);
      const end = new Date(`${date}T23:59:59.999Z`);
      where.reportDate = { gte: start, lte: end };
    } else if (from || to) {
      where.reportDate = {};
      if (from) where.reportDate.gte = new Date(`${from}T00:00:00.000Z`);
      if (to) where.reportDate.lte = new Date(`${to}T23:59:59.999Z`);
    }

    if (status && AdminTeacherReportsService.VALID_STATUSES.includes(status)) {
      where.status = status;
    }

    const take = limit
      ? Math.min(Math.max(parseInt(limit, 10) || 100, 1), 500)
      : 100;

    // `where` without `status` — the stats breakdown always reflects every
    // status for the current structural filters (school/teacher/grade/date),
    // regardless of which status the list itself is currently filtered to.
    const { status: _statusFilter, ...statsWhere } = where;
    const [
      reports,
      total,
      submittedCount,
      reviewedCount,
      approvedCount,
      rejectedCount,
    ] = await Promise.all([
      this.db.teacherReport.findMany({
        where,
        orderBy: { reportDate: 'desc' },
        take,
      }),
      // Real COUNT(*) queries — independent of the `take` cap above, so
      // stats stay accurate even when a school/date range has more reports
      // than a single page fetches (previously derived only from the
      // capped in-memory list, silently undercounting past the cap).
      this.db.teacherReport.count({ where: statsWhere }),
      this.db.teacherReport.count({
        where: { ...statsWhere, status: 'submitted' },
      }),
      this.db.teacherReport.count({
        where: { ...statsWhere, status: 'reviewed' },
      }),
      this.db.teacherReport.count({
        where: { ...statsWhere, status: 'approved' },
      }),
      this.db.teacherReport.count({
        where: { ...statsWhere, status: 'rejected' },
      }),
    ]);

    const teacherIds = Array.from(new Set(reports.map((r) => r.teacherId)));
    const schoolIds = Array.from(new Set(reports.map((r) => r.schoolId)));

    const [teachers, schools] = await Promise.all([
      teacherIds.length
        ? this.db.user.findMany({
            where: { id: { in: teacherIds } },
            include: { profile: true },
          })
        : Promise.resolve([] as any[]),
      schoolIds.length
        ? this.db.school.findMany({
            where: { id: { in: schoolIds } },
            select: { id: true, name: true, schoolCode: true },
          })
        : Promise.resolve([] as any[]),
    ]);

    const teacherMap = new Map<
      number,
      { id: number; full_name: string; email: string }
    >();
    for (const t of teachers) {
      teacherMap.set(t.id, {
        id: t.id,
        full_name: t.profile?.fullName ?? t.email ?? '',
        email: t.email ?? '',
      });
    }

    const schoolMap = new Map<
      string,
      { id: string; name: string; school_code: string | null }
    >();
    for (const s of schools) {
      schoolMap.set(s.id, {
        id: s.id,
        name: s.name,
        school_code: s.schoolCode ?? null,
      });
    }

    const searchLower = (search || '').trim().toLowerCase();

    const result = reports
      .map((r) => {
        const teacher = teacherMap.get(r.teacherId);
        const school = schoolMap.get(r.schoolId);
        const dateOnly = r.reportDate.toISOString().split('T')[0];
        return {
          id: r.id,
          teacher_id: String(r.teacherId),
          school_id: r.schoolId,
          date: dateOnly,
          grade: r.grade ?? '',
          section: r.section ?? '',
          topics_taught: r.topicsTaught ?? '',
          // chosen by the teacher on the report; 'timetable' marks older reports filled in from the timetable
          subject: r.subject ?? '',
          subject_source: r.subjectSource ?? '',
          activities: r.activities ?? '',
          student_count: r.studentCount ?? 0,
          duration_hours: r.durationHours ?? 0,
          notes: r.notes ?? '',
          admin_notes: (r as any).adminNotes ?? '',
          status: r.status ?? 'submitted',
          created_at: r.createdAt.toISOString(),
          profiles: teacher
            ? {
                id: String(teacher.id),
                full_name: teacher.full_name,
                email: teacher.email,
              }
            : null,
          schools: school ?? null,
          teacher_name: teacher?.full_name ?? '',
          teacher_email: teacher?.email ?? '',
          school_name: school?.name ?? '',
          class_name: r.grade ?? '',
          // The teacher/school row no longer exists (hard-deleted) — "Unknown"
          // isn't a data-loading glitch, it's genuinely unresolvable. Surfaced
          // so the UI can label it clearly and offer cleanup instead of
          // silently showing an ambiguous "Unknown".
          teacher_deleted: !teacher,
          school_deleted: !school,
        };
      })
      .filter((report) => {
        if (!searchLower) return true;
        const haystack = [
          report.teacher_name,
          report.teacher_email,
          report.school_name,
          report.grade,
          report.topics_taught,
          report.notes,
        ]
          .join(' ')
          .toLowerCase();
        return haystack.includes(searchLower);
      });

    return {
      reports: result,
      stats: {
        total,
        submitted: submittedCount,
        reviewed: reviewedCount,
        approved: approvedCount,
        rejected: rejectedCount,
      },
    };
  }

  /**
   * Purges TeacherReport rows whose teacherId/schoolId no longer resolve to
   * an existing User/School — a permanent hard delete (e.g. via Trash purge)
   * of a teacher or school before the cascade-on-purge fix existed. Opt-in
   * and explicit, so existing history is never silently discarded.
   */
  async cleanupOrphaned() {
    const reports = await this.db.teacherReport.findMany({
      select: { id: true, teacherId: true, schoolId: true },
    });
    if (reports.length === 0) return { success: true, deleted: 0 };

    const teacherIds = Array.from(new Set(reports.map((r) => r.teacherId)));
    const schoolIds = Array.from(new Set(reports.map((r) => r.schoolId)));
    const [existingTeachers, existingSchools] = await Promise.all([
      this.db.user.findMany({
        where: { id: { in: teacherIds } },
        select: { id: true },
      }),
      this.db.school.findMany({
        where: { id: { in: schoolIds } },
        select: { id: true },
      }),
    ]);
    const teacherSet = new Set(existingTeachers.map((t) => t.id));
    const schoolSet = new Set(existingSchools.map((s) => s.id));

    const orphanedIds = reports
      .filter((r) => !teacherSet.has(r.teacherId) || !schoolSet.has(r.schoolId))
      .map((r) => r.id);
    if (orphanedIds.length === 0) return { success: true, deleted: 0 };

    await this.db.teacherReport.deleteMany({
      where: { id: { in: orphanedIds } },
    });
    return { success: true, deleted: orphanedIds.length };
  }

  /** Who sent a report today, and each teacher's days reported this month. */
  async submissionStatus() {
    const today = getTodayIstDateStr();
    const monthStart = new Date(`${today.slice(0, 8)}01T00:00:00.000Z`);
    const dayEnd = new Date(`${today}T23:59:59.999Z`);
    const [links, reports] = await Promise.all([
      this.db.teacherSchool.findMany({
        where: { teacher: { isActive: true, deletedAt: null } },
        select: {
          teacherId: true,
          workingDays: true,
          school: { select: { name: true } },
          teacher: { select: { email: true, profile: { select: { fullName: true } } } },
        },
      }),
      this.db.teacherReport.groupBy({
        by: ['teacherId', 'reportDate'],
        where: { reportDate: { gte: monthStart, lte: dayEnd } },
      }),
    ]);
    const byTeacher = new Map<number, { id: number; name: string; email: string; schools: string[]; workingDays: number[] }>();
    for (const l of links) {
      const t = byTeacher.get(l.teacherId) ?? {
        id: l.teacherId,
        name: l.teacher.profile?.fullName || l.teacher.email,
        email: l.teacher.email,
        schools: [],
        workingDays: [],
      };
      t.schools.push(l.school.name);
      t.workingDays.push(...l.workingDays);
      byTeacher.set(l.teacherId, t);
    }
    return buildSubmissionStatus(
      [...byTeacher.values()],
      reports.map((r) => ({ teacherId: r.teacherId, date: r.reportDate.toISOString().slice(0, 10) })),
      today,
    );
  }
}
