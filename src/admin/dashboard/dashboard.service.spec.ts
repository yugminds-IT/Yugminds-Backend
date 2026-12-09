import { Test, TestingModule } from '@nestjs/testing';
import { AdminDashboardService } from './dashboard.service';
import { AdminTeacherAttendanceService } from '../teacher-attendance/teacher-attendance.service';
import { DatabaseService } from '../../database/database.service';
import { MonitoringService } from '../../common/monitoring/monitoring.service';
import { MonitoringHistoryService } from '../../common/monitoring/monitoring-history.service';
import { ExamAnalyticsService } from '../../common/assignment/exam-analytics.service';
import { AssignmentReportService } from '../../common/assignment/assignment-report.service';
import { StudentRankingService } from '../../common/assignment/student-ranking.service';

describe('AdminDashboardService', () => {
  let service: AdminDashboardService;
  let monthlyData: Array<Record<string, unknown>>;
  let db: {
    tenant: { count: jest.Mock; findMany: jest.Mock };
    user: { count: jest.Mock; findMany: jest.Mock };
    course: { count: jest.Mock; findMany: jest.Mock };
    chapter: { findMany: jest.Mock };
    chapterContent: { findMany: jest.Mock };
    attendance: { findMany: jest.Mock };
    courseProgress: { findMany: jest.Mock };
    school: { findMany: jest.Mock };
    studentSchool: { groupBy: jest.Mock };
    studentCourse: { groupBy: jest.Mock; findMany: jest.Mock };
    $queryRaw: jest.Mock;
  };
  let monitoring: { getSnapshot: jest.Mock };

  // Tenant/user/course .count() is called twice each: once for the current
  // (unfiltered) total, once for the "as of last month" total (where.createdAt
  // set). Discriminate on that to return different numbers for each.
  function countMock(currentTotal: number, asOfLastMonth: number) {
    return jest.fn((args?: { where?: { createdAt?: unknown } }) =>
      Promise.resolve(args?.where?.createdAt ? asOfLastMonth : currentTotal),
    );
  }

  beforeEach(async () => {
    db = {
      tenant: {
        count: countMock(3, 0),
        findMany: jest.fn().mockResolvedValue([]),
      },
      user: {
        count: countMock(3, 0),
        findMany: jest.fn().mockResolvedValue([]),
      },
      course: {
        count: countMock(2, 0),
        findMany: jest.fn().mockResolvedValue([]),
      },
      chapter: { findMany: jest.fn().mockResolvedValue([]) },
      chapterContent: { findMany: jest.fn().mockResolvedValue([]) },
      attendance: { findMany: jest.fn().mockResolvedValue([]) },
      courseProgress: { findMany: jest.fn().mockResolvedValue([]) },
      school: { findMany: jest.fn().mockResolvedValue([]) },
      studentSchool: { groupBy: jest.fn().mockResolvedValue([]) },
      studentCourse: {
        groupBy: jest.fn().mockResolvedValue([]),
        findMany: jest.fn().mockResolvedValue([]),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    monitoring = {
      getSnapshot: jest.fn().mockReturnValue({
        metrics: { totalRequests: 0, successfulRequests: 0 },
      }),
    };

    monthlyData = [];
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminDashboardService,
        { provide: DatabaseService, useValue: db },
        { provide: MonitoringService, useValue: monitoring },
        { provide: MonitoringHistoryService, useValue: { history: jest.fn() } },
        {
          provide: AdminTeacherAttendanceService,
          useValue: {
            monthly: jest.fn(() => Promise.resolve({ monthlyData })),
          },
        },
        {
          provide: StudentRankingService,
          useValue: { getSystemLeaderboard: jest.fn().mockResolvedValue([]) },
        },
        { provide: ExamAnalyticsService, useValue: { compute: jest.fn() } },
        { provide: AssignmentReportService, useValue: { get: jest.fn() } },
      ],
    }).compile();

    service = module.get<AdminDashboardService>(AdminDashboardService);
  });

  describe('trends — cumulative total vs a month ago', () => {
    it('returns null (not a flat 100) when there is no prior-month baseline', async () => {
      // All entities: 3 now, 0 as of last month — a genuine zero baseline.
      const result = (await service.getAnalytics()) as {
        trends: { schoolsChange: number | null };
      };
      expect(result.trends.schoolsChange).toBeNull();
    });

    it('computes a real percentage from two non-zero cumulative totals', async () => {
      db.tenant.count = countMock(3, 2); // 2 -> 3 is +50%, not "+100%"
      const result = (await service.getAnalytics()) as {
        trends: { schoolsChange: number | null };
      };
      expect(result.trends.schoolsChange).toBe(50);
    });

    it('does not derive trends from monthly new-signup deltas', async () => {
      // Even if monthlyGrowth (from $queryRaw) reported a huge new-signup
      // spike, the cumulative-total-based trend must ignore it and use the
      // count()-based before/after totals instead.
      db.$queryRaw.mockResolvedValue([{ month: 'Jul 26', count: BigInt(999) }]);
      db.tenant.count = countMock(3, 3); // no actual change in the total
      const result = (await service.getAnalytics()) as {
        trends: { schoolsChange: number | null };
      };
      expect(result.trends.schoolsChange).toBe(0);
    });
  });

  describe('generatedAt', () => {
    it('includes a generatedAt timestamp in the response', async () => {
      const result = (await service.getAnalytics()) as { generatedAt?: string };
      expect(typeof result.generatedAt).toBe('string');
      expect(Number.isNaN(Date.parse(result.generatedAt!))).toBe(false);
    });
  });

  describe('health numbers', () => {
    it("averages the teachers' weighted month-to-date rate (missed days count as absent)", async () => {
      monthlyData = [
        { teacher_id: '1', total_working_days: 10, attendance_percentage: 60 },
        { teacher_id: '2', total_working_days: 10, attendance_percentage: 100 },
        { teacher_id: '3', total_working_days: 0, attendance_percentage: 0 }, // no working days: not rated
      ];
      const r = (await service.getAnalytics(undefined, undefined, true)) as {
        analytics: { avgAttendance: number };
      };
      expect(r.analytics.avgAttendance).toBe(80);
    });

    it('does not mark a teacher with no working days as needing attention', async () => {
      db.user.findMany.mockImplementation(
        (args: { where: { role?: string } }) =>
          Promise.resolve(
            args.where.role === 'teacher' ? [{ id: 1 }, { id: 2 }] : [],
          ),
      );
      monthlyData = [
        { teacher_id: '1', total_working_days: 10, attendance_percentage: 95 },
      ]; // teacher 2 has no row
      const r = (await service.getAnalytics(undefined, undefined, true)) as {
        teacherPerformance: {
          excellent: number;
          needsImprovement: number;
          noRecords: number;
        };
      };
      expect(r.teacherPerformance).toMatchObject({
        excellent: 1,
        needsImprovement: 0,
        noRecords: 1,
      });
    });

    it('measures progress across enrolments in live courses, not an average of recent lesson rows', async () => {
      // 1 student in 1 course with 2 lessons, 1 finished => 50%
      db.course.findMany.mockResolvedValue([{ id: 'c1' }]);
      db.user.findMany.mockImplementation(
        (args: { where: { role?: string } }) =>
          Promise.resolve(args.where.role === 'student' ? [{ id: 10 }] : []),
      );
      db.studentCourse.findMany.mockResolvedValue([
        { studentId: 10, courseId: 'c1', enrolledAt: new Date() },
      ]);
      db.chapter.findMany.mockResolvedValue([{ id: 'ch1', courseId: 'c1' }]);
      db.chapterContent.findMany.mockResolvedValue([
        {
          id: 'k1',
          chapterId: 'ch1',
          durationMinutes: null,
          chapter: { courseId: 'c1' },
        },
        {
          id: 'k2',
          chapterId: 'ch1',
          durationMinutes: null,
          chapter: { courseId: 'c1' },
        },
      ]);
      db.courseProgress.findMany.mockResolvedValue([
        {
          studentId: 10,
          courseId: 'c1',
          contentId: 'k1',
          chapterId: 'ch1',
          progress: 100,
          completedAt: new Date(),
          updatedAt: new Date(),
        },
      ]);
      const r = (await service.getAnalytics(undefined, undefined, true)) as {
        analytics: { completionRate: number };
      };
      expect(r.analytics.completionRate).toBe(50);
    });

    it('only lists popular courses that still exist', async () => {
      db.course.findMany.mockImplementation(
        (args: { where?: { deletedAt?: null; id?: unknown } }) =>
          Promise.resolve(
            args.where?.deletedAt === null
              ? [{ id: 'live' }]
              : [{ id: 'live', title: 'Level 1' }],
          ),
      );
      db.user.findMany.mockImplementation(
        (args: { where: { role?: string } }) =>
          Promise.resolve(args.where.role === 'student' ? [{ id: 10 }] : []),
      );
      await service.getAnalytics(undefined, undefined, true);
      const where = db.studentCourse.groupBy.mock.calls[0][0].where;
      expect(where.courseId).toEqual({ in: ['live'] });
      expect(where.studentId).toEqual({ in: [10] });
    });
  });

  describe('cache / force refresh', () => {
    it('serves cached data on a second default-range call within the TTL', async () => {
      await service.getAnalytics();
      const callsAfterFirst = db.tenant.count.mock.calls.length;

      await service.getAnalytics();
      expect(db.tenant.count.mock.calls.length).toBe(callsAfterFirst); // no new queries
    });

    it('bypasses the cache and re-queries when force=true', async () => {
      await service.getAnalytics();
      const callsAfterFirst = db.tenant.count.mock.calls.length;

      await service.getAnalytics(undefined, undefined, true);
      expect(db.tenant.count.mock.calls.length).toBeGreaterThan(
        callsAfterFirst,
      );
    });

    it('does not use the cache when a date range is given', async () => {
      await service.getAnalytics();
      const callsAfterFirst = db.tenant.count.mock.calls.length;

      await service.getAnalytics('2026-01-01', '2026-01-31');
      expect(db.tenant.count.mock.calls.length).toBeGreaterThan(
        callsAfterFirst,
      );
    });
  });
});

describe('buildSchoolPulse', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { buildSchoolPulse } = require('./dashboard.service');
  it('flags quiet schools and lists them first', () => {
    const r = buildSchoolPulse(
      [
        { id: 'a', name: 'Alpha' },
        { id: 'b', name: 'Beta' },
        { id: 'c', name: 'Gamma' },
        { id: 'd', name: 'Delta' },
      ],
      [
        { schoolId: 'a', studentId: 1 },
        { schoolId: 'a', studentId: 2 },
        { schoolId: 'b', studentId: 3 },
        { schoolId: 'b', studentId: 4 },
        { schoolId: 'b', studentId: 5 },
        { schoolId: 'b', studentId: 6 },
        { schoolId: 'b', studentId: 7 },
        { schoolId: 'c', studentId: 8 },
      ],
      new Set([1, 2, 3, 8]),
      new Map([
        ['a', 4],
        ['b', 2],
      ]),
      new Map([['a', { date: '2026-12-25', name: 'Christmas' }]]),
    );
    // Beta: 1 of 5 active (<25%). Gamma: everyone active but no reports.
    expect(
      r.schools.map((s: any) => [s.name, s.quiet, s.active, s.students]),
    ).toEqual([
      ['Beta', true, 1, 5],
      ['Gamma', true, 1, 1],
      ['Alpha', false, 2, 2],
      ['Delta', false, 0, 0], // no students: never quiet, listed last
    ]);
    expect(r.schools[2].next_closure).toEqual({
      date: '2026-12-25',
      name: 'Christmas',
    });
    expect([r.students, r.active, r.quiet]).toEqual([8, 4, 2]);
  });
});
