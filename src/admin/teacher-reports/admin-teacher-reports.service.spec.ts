import { Test, TestingModule } from '@nestjs/testing';
import { AdminTeacherReportsService } from './admin-teacher-reports.service';
import { DatabaseService } from '../../database/database.service';
import { AdminCalendarService } from '../calendar/calendar.service';

describe('AdminTeacherReportsService', () => {
  let service: AdminTeacherReportsService;
  let db: {
    teacherReport: {
      findMany: jest.Mock;
      deleteMany: jest.Mock;
      count: jest.Mock;
    };
    user: { findMany: jest.Mock };
    school: { findMany: jest.Mock };
  };

  beforeEach(async () => {
    db = {
      teacherReport: {
        findMany: jest.fn().mockResolvedValue([]),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        count: jest.fn().mockResolvedValue(0),
      },
      user: { findMany: jest.fn().mockResolvedValue([]) },
      school: { findMany: jest.fn().mockResolvedValue([]) },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminTeacherReportsService,
        { provide: DatabaseService, useValue: db },
        { provide: AdminCalendarService, useValue: {} },
      ],
    }).compile();

    service = module.get<AdminTeacherReportsService>(
      AdminTeacherReportsService,
    );
  });

  describe('subject', () => {
    const report = (over: Record<string, unknown> = {}) => ({
      id: 'r1',
      teacherId: 5,
      schoolId: 's1',
      periodId: 'p1',
      reportDate: new Date('2026-11-10T00:00:00Z'),
      grade: 'Grade 4',
      section: 'Section A',
      topicsTaught: 'Physical Education and maths',
      studentCount: 1,
      durationHours: 1,
      notes: null,
      adminNotes: null,
      status: 'submitted',
      createdAt: new Date(),
      subject: null,
      subjectSource: null,
      ...over,
    });

    it('returns the subject the teacher chose, and where it came from', async () => {
      db.teacherReport.findMany.mockResolvedValue([
        report({ subject: 'Robotics', subjectSource: 'teacher' }),
      ]);
      const r = (await service.list({})).reports[0];
      expect(r.subject).toBe('Robotics');
      expect(r.subject_source).toBe('teacher');
    });

    it('marks reports filled in from the timetable', async () => {
      db.teacherReport.findMany.mockResolvedValue([
        report({ subject: 'Coding', subjectSource: 'timetable' }),
      ]);
      expect((await service.list({})).reports[0].subject_source).toBe(
        'timetable',
      );
    });

    it('leaves the subject empty when none was recorded, and never reads it from the topic text', async () => {
      db.teacherReport.findMany.mockResolvedValue([report()]);
      const r = (await service.list({})).reports[0];
      expect(r.subject).toBe('');
      expect(r.subject_source).toBe('');
    });
  });

  describe('list', () => {
    it('marks a report as teacher_deleted/school_deleted when the ids no longer resolve', async () => {
      db.teacherReport.findMany.mockResolvedValue([
        {
          id: 'r1',
          teacherId: 999,
          schoolId: 'missing-school',
          reportDate: new Date('2026-07-27T12:00:00Z'),
          grade: 'Grade 1',
          topicsTaught: 'Fractions',
          studentCount: null,
          durationHours: null,
          notes: null,
          adminNotes: null,
          status: 'submitted',
          createdAt: new Date(),
        },
      ]);
      db.user.findMany.mockResolvedValue([]);
      db.school.findMany.mockResolvedValue([]);

      const result = await service.list({});

      expect(result.reports[0].teacher_deleted).toBe(true);
      expect(result.reports[0].school_deleted).toBe(true);
      expect(result.reports[0].teacher_name).toBe('');
      expect(result.reports[0].school_name).toBe('');
      expect(result.reports[0].profiles).toBeNull();
    });

    it('does not flag a report whose teacher/school still exist', async () => {
      db.teacherReport.findMany.mockResolvedValue([
        {
          id: 'r1',
          teacherId: 1,
          schoolId: 'school-1',
          reportDate: new Date('2026-07-27T12:00:00Z'),
          grade: 'Grade 1',
          topicsTaught: 'Fractions',
          studentCount: 20,
          durationHours: 1,
          notes: null,
          adminNotes: null,
          status: 'submitted',
          createdAt: new Date(),
        },
      ]);
      db.user.findMany.mockResolvedValue([
        { id: 1, email: 'teacher@x.com', profile: { fullName: 'Teacher One' } },
      ]);
      db.school.findMany.mockResolvedValue([
        { id: 'school-1', name: 'Sunrise Academy', schoolCode: 'SUN' },
      ]);

      const result = await service.list({});

      expect(result.reports[0].teacher_deleted).toBe(false);
      expect(result.reports[0].school_deleted).toBe(false);
      expect(result.reports[0].teacher_name).toBe('Teacher One');
    });

    it('filters server-side by search term across teacher/school/grade/topics/notes', async () => {
      db.teacherReport.findMany.mockResolvedValue([
        {
          id: 'r1',
          teacherId: 1,
          schoolId: 'school-1',
          reportDate: new Date('2026-07-27T12:00:00Z'),
          grade: 'Grade 1',
          topicsTaught: 'Fractions',
          studentCount: 20,
          durationHours: 1,
          notes: null,
          adminNotes: null,
          status: 'submitted',
          createdAt: new Date(),
        },
      ]);
      db.user.findMany.mockResolvedValue([
        { id: 1, email: 'teacher@x.com', profile: { fullName: 'Teacher One' } },
      ]);
      db.school.findMany.mockResolvedValue([
        { id: 'school-1', name: 'Sunrise Academy', schoolCode: 'SUN' },
      ]);

      const noMatch = await service.list({ search: 'nonexistent' });
      expect(noMatch.reports).toHaveLength(0);

      const match = await service.list({ search: 'fractions' });
      expect(match.reports).toHaveLength(1);
    });
  });

  describe('stats — real COUNT(*), independent of the `limit`-capped list', () => {
    it('returns stats computed via count(), not derived from the findMany result', async () => {
      // findMany (the actual list, capped at `limit`) returns just 1 row...
      db.teacherReport.findMany.mockResolvedValue([
        {
          id: 'r1',
          teacherId: 1,
          schoolId: 'school-1',
          reportDate: new Date('2026-07-27T12:00:00Z'),
          grade: 'Grade 1',
          topicsTaught: 'Fractions',
          studentCount: 20,
          durationHours: 1,
          notes: null,
          adminNotes: null,
          status: 'submitted',
          createdAt: new Date(),
        },
      ]);
      // ...but the real school-wide counts are much larger, proving stats
      // don't come from the capped in-memory array.
      db.teacherReport.count
        .mockResolvedValueOnce(120) // total
        .mockResolvedValueOnce(50) // submitted
        .mockResolvedValueOnce(10) // reviewed
        .mockResolvedValueOnce(40) // approved
        .mockResolvedValueOnce(20); // rejected

      const result = await service.list({ limit: '1' });

      expect(result.reports).toHaveLength(1);
      expect(result.stats).toEqual({
        total: 120,
        submitted: 50,
        reviewed: 10,
        approved: 40,
        rejected: 20,
      });
    });

    it('count() queries omit the status filter so stats reflect all statuses, even when the list itself is status-filtered', async () => {
      await service.list({ status: 'approved', schoolId: 'school-1' });

      const countCalls = db.teacherReport.count.mock.calls.map(
        (c) => c[0].where,
      );
      // None of the 5 count() calls should be scoped to only 'approved' as
      // the sole where.status — the "total" call in particular must not
      // inherit the list's status filter.
      expect(countCalls[0]).not.toHaveProperty('status', 'approved');
      expect(countCalls[0]).toEqual({ schoolId: 'school-1' });
    });

    it('ignores an invalid status value on the list itself (falls back to unfiltered)', async () => {
      await service.list({ status: 'not-a-real-status' });
      const findManyWhere = db.teacherReport.findMany.mock.calls[0][0].where;
      expect(findManyWhere).not.toHaveProperty('status');
    });

    it('applies a valid status filter to the list query', async () => {
      await service.list({ status: 'reviewed' });
      const findManyWhere = db.teacherReport.findMany.mock.calls[0][0].where;
      expect(findManyWhere).toEqual({ status: 'reviewed' });
    });
  });

  describe('cleanupOrphaned', () => {
    it('deletes only the reports whose teacher or school no longer exists', async () => {
      db.teacherReport.findMany.mockResolvedValue([
        { id: 'r1', teacherId: 1, schoolId: 'school-1' },
        { id: 'r2', teacherId: 999, schoolId: 'school-1' },
        { id: 'r3', teacherId: 1, schoolId: 'missing-school' },
      ]);
      db.user.findMany.mockResolvedValue([{ id: 1 }]);
      db.school.findMany.mockResolvedValue([{ id: 'school-1' }]);

      const result = await service.cleanupOrphaned();

      expect(result).toEqual({ success: true, deleted: 2 });
      expect(db.teacherReport.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: ['r2', 'r3'] } },
      });
    });

    it('does not call deleteMany when nothing is orphaned', async () => {
      db.teacherReport.findMany.mockResolvedValue([
        { id: 'r1', teacherId: 1, schoolId: 'school-1' },
      ]);
      db.user.findMany.mockResolvedValue([{ id: 1 }]);
      db.school.findMany.mockResolvedValue([{ id: 'school-1' }]);

      const result = await service.cleanupOrphaned();

      expect(result).toEqual({ success: true, deleted: 0 });
      expect(db.teacherReport.deleteMany).not.toHaveBeenCalled();
    });

    it('short-circuits with 0 when there are no reports at all', async () => {
      db.teacherReport.findMany.mockResolvedValue([]);

      const result = await service.cleanupOrphaned();

      expect(result).toEqual({ success: true, deleted: 0 });
      expect(db.user.findMany).not.toHaveBeenCalled();
    });
  });
});

describe('buildSubmissionStatus', () => {
  // 2026-12-09 is a Wednesday; Dec 1-9 has 7 Mon-Fri days.
  const { buildSubmissionStatus } = jest.requireActual(
    './admin-teacher-reports.service',
  );
  const t = (id: number, workingDays: number[]) => ({
    id,
    name: `T${id}`,
    email: `t${id}@x`,
    schools: ['S'],
    calendars: [
      {
        history: [{ effectiveFrom: new Date(0), workingDays }],
        closed: [] as string[],
        extra: [] as string[],
      },
    ],
  });
  it('splits today into submitted / missing / off and counts month days', () => {
    const r = buildSubmissionStatus(
      [t(1, [1, 2, 3, 4, 5]), t(2, [1, 2, 3, 4, 5]), t(3, [6])],
      [
        { teacherId: 1, date: '2026-12-09' },
        { teacherId: 1, date: '2026-12-08' },
        { teacherId: 2, date: '2026-12-01' },
      ],
      '2026-12-09',
    );
    expect(r.today).toEqual({ submitted: 1, missing: 1, leave: 0, off: 1 });
    expect(
      r.teachers.map((x: any) => [
        x.id,
        x.status,
        x.month_reported,
        x.month_expected,
      ]),
    ).toEqual([
      [2, 'missing', 1, 7],
      [1, 'submitted', 2, 7],
      [3, 'off', 0, 1],
    ]);
    expect(r.month).toEqual({ reported: 3, expected: 15 });
    // Dec 1-9: Tue..Wed; T2 reported Dec 1 only, Dec 5-6 is the weekend.
    expect(r.teachers[0].register).toEqual([
      'submitted',
      'missing',
      'missing',
      'missing',
      'off',
      'off',
      'missing',
      'missing',
      'missing',
    ]);
  });
  it('treats approved leave days as off, not missing', () => {
    const r = buildSubmissionStatus([t(1, [1, 2, 3, 4, 5])], [], '2026-12-09', [
      { teacherId: 1, start: '2026-12-08', end: '2026-12-09' },
    ]);
    expect(r.today).toEqual({ submitted: 0, missing: 0, leave: 1, off: 0 });
    expect(r.teachers[0].month_expected).toBe(5);
  });
  it('only expects a teacher inside the school assignment window', () => {
    const r = buildSubmissionStatus(
      [
        {
          ...t(1, [1, 2, 3, 4, 5]),
          calendars: [
            { ...t(1, [1, 2, 3, 4, 5]).calendars[0], until: '2026-12-04' },
          ],
        },
        {
          ...t(2, [1, 2, 3, 4, 5]),
          calendars: [
            { ...t(2, [1, 2, 3, 4, 5]).calendars[0], from: '2026-12-08' },
          ],
        },
      ],
      [],
      '2026-12-09',
    );
    // T1 left after Dec 4 (Dec 1-4 = 4, today off); T2 started Dec 8 (2 days).
    expect(
      r.teachers.map((x: any) => [x.id, x.status, x.month_expected]),
    ).toEqual([
      [2, 'missing', 2],
      [1, 'off', 4],
    ]);
  });
  it('uses the working-days pattern in effect on each day', () => {
    // Mon-Fri until Dec 6, then Mon-Tue only from Dec 7. Today Dec 9 is Wed.
    const r = buildSubmissionStatus(
      [
        {
          ...t(1, []),
          calendars: [
            {
              history: [
                {
                  effectiveFrom: new Date('2026-01-01'),
                  workingDays: [1, 2, 3, 4, 5],
                },
                {
                  effectiveFrom: new Date('2026-12-07'),
                  workingDays: [1, 2],
                },
              ],
              closed: [],
              extra: [],
            },
          ],
        },
        // Assigned only from Dec 8: earlier days aren't expected.
        {
          ...t(2, []),
          calendars: [
            {
              history: [
                {
                  effectiveFrom: new Date('2026-12-08'),
                  workingDays: [1, 2, 3, 4, 5],
                },
              ],
              closed: [],
              extra: [],
            },
          ],
        },
      ],
      [],
      '2026-12-09',
    );
    // T1: Dec 1-4 (4) + Dec 7-8 (2) = 6, today off. T2: Dec 8-9 = 2.
    expect(
      r.teachers.map((x: any) => [x.id, x.status, x.month_expected]),
    ).toEqual([
      [2, 'missing', 2],
      [1, 'off', 6],
    ]);
  });
  it('skips school holidays, counts compensatory days, and needs every school closed', () => {
    const cal = (closed: string[], extra: string[] = []) => ({
      history: [{ effectiveFrom: new Date(0), workingDays: [1, 2, 3, 4, 5] }],
      closed,
      extra,
    });
    const r = buildSubmissionStatus(
      [
        { ...t(1, []), calendars: [cal(['2026-12-09'], ['2026-12-05'])] },
        { ...t(2, []), calendars: [cal(['2026-12-09']), cal([])] },
      ],
      [],
      '2026-12-09',
    );
    // T1: today closed -> off; Dec 5 (Sat) compensatory -> expected. 7 - 1 + 1 = 7.
    // T2: second school open today -> missing, 7 days.
    expect(
      r.teachers.map((x: any) => [x.id, x.status, x.month_expected]),
    ).toEqual([
      [2, 'missing', 7],
      [1, 'off', 7],
    ]);
  });
});
