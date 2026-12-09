import { Injectable, NotFoundException } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import { LearningService } from './learning.service';
import { CourseBuilderService } from './course-builder.service';
import { BookingService } from './booking.service';

/**
 * What a tutor may see: courses the admin assigned them (`AcademyCourse.tutorIds`)
 * and learners they teach 1:1 or who are enrolled in those courses. Anything
 * else is "not found". Tutors only read course content; they never edit it.
 */
@Injectable()
export class TutorDeskService {
  constructor(
    private readonly db: DatabaseService,
    private readonly learning: LearningService,
    private readonly builder: CourseBuilderService,
    private readonly bookings: BookingService,
  ) {}

  // ─── Access ──────────────────────────────────────────────────────────────

  async courseIdsFor(tutorId: string) {
    const rows = await this.db.academyCourse.findMany({
      where: { tutorIds: { has: tutorId } },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  async assertCourse(tutorId: string, courseId: string) {
    const course = await this.db.academyCourse.findFirst({
      where: { id: courseId, tutorIds: { has: tutorId } },
      select: { id: true },
    });
    if (!course) throw new NotFoundException('Course not found');
  }

  async assertLearner(tutorId: string, learnerId: string) {
    const [booking, enrolled] = await Promise.all([
      this.db.academyBooking.findFirst({
        where: { tutorId, learnerId },
        select: { id: true },
      }),
      this.db.academyEnrollment.findFirst({
        where: {
          learnerId,
          courseId: { in: await this.courseIdsFor(tutorId) },
        },
        select: { id: true },
      }),
    ]);
    if (!booking && !enrolled) throw new NotFoundException('Learner not found');
  }

  // ─── Courses ─────────────────────────────────────────────────────────────

  async courses(tutorId: string) {
    const courses = await this.db.academyCourse.findMany({
      where: { tutorIds: { has: tutorId } },
      orderBy: { title: 'asc' },
      select: {
        id: true,
        title: true,
        thumbnailUrl: true,
        isPublished: true,
        modules: { select: { _count: { select: { lessons: true } } } },
      },
    });
    const ids = courses.map((c) => c.id);
    const [learners, open] = await Promise.all([
      this.db.academyEnrollment.groupBy({
        by: ['courseId'],
        where: { courseId: { in: ids } },
        _count: true,
      }),
      this.db.academyLessonQuestion.groupBy({
        by: ['courseId'],
        where: { courseId: { in: ids }, answeredAt: null },
        _count: true,
      }),
    ]);
    const learnersBy = new Map(learners.map((l) => [l.courseId, l._count]));
    const openBy = new Map(open.map((q) => [q.courseId, q._count]));
    return courses.map(({ modules, ...c }) => ({
      ...c,
      lessonCount: modules.reduce((n, m) => n + m._count.lessons, 0),
      learnerCount: learnersBy.get(c.id) ?? 0,
      openQuestions: openBy.get(c.id) ?? 0,
    }));
  }

  async course(tutorId: string, courseId: string) {
    await this.assertCourse(tutorId, courseId);
    const [course, learners] = await Promise.all([
      this.builder.getCourse(courseId),
      this.learning.courseLearners(courseId),
    ]);
    const { tutorIds: _private, ...outline } = course;
    // Tutors reach learners through the Academy, not by email.
    return {
      course: outline,
      learners: learners.map(({ email: _email, ...l }) => l),
    };
  }

  async certify(tutorId: string, learnerId: string, courseId: string) {
    await this.assertCourse(tutorId, courseId);
    // issueCertificate itself requires the learner to be enrolled in the course.
    return this.learning.issueCertificate(learnerId, courseId);
  }

  // ─── Learners ────────────────────────────────────────────────────────────

  /** Everyone I teach 1:1 or who is enrolled in one of my courses. */
  async learners(tutorId: string) {
    const courseIds = await this.courseIdsFor(tutorId);
    const [classes, enrollments, courses] = await Promise.all([
      this.db.academyBooking.findMany({
        where: { tutorId, status: { not: 'CANCELLED' } },
        select: { learnerId: true, startsAt: true, status: true },
        orderBy: { startsAt: 'asc' },
      }),
      this.db.academyEnrollment.findMany({
        where: { courseId: { in: courseIds } },
        select: { learnerId: true, courseId: true },
      }),
      this.db.academyCourse.findMany({
        where: { id: { in: courseIds } },
        select: {
          id: true,
          title: true,
          modules: { select: { _count: { select: { lessons: true } } } },
        },
      }),
    ]);
    const ids = [
      ...new Set([...classes, ...enrollments].map((r) => r.learnerId)),
    ];
    const [accounts, progress] = await Promise.all([
      this.db.academyAccount.findMany({
        where: { id: { in: ids } },
        select: { id: true, fullName: true, parentName: true, phone: true },
        orderBy: { fullName: 'asc' },
      }),
      this.db.academyLessonProgress.groupBy({
        by: ['learnerId', 'courseId'],
        where: { learnerId: { in: ids }, courseId: { in: courseIds } },
        _count: true,
      }),
    ]);
    const totalOf = new Map(
      courses.map((c) => [
        c.id,
        {
          title: c.title,
          total: c.modules.reduce((n, m) => n + m._count.lessons, 0),
        },
      ]),
    );
    const doneOf = new Map(
      progress.map((p) => [`${p.learnerId}:${p.courseId}`, p._count]),
    );
    const now = Date.now();
    return accounts.map((a) => {
      const mine = classes.filter((c) => c.learnerId === a.id);
      const upcoming = mine.find(
        (c) => c.status === 'CONFIRMED' && c.startsAt.getTime() > now,
      );
      const past = mine.filter((c) => c.startsAt.getTime() <= now);
      return {
        ...a,
        classes: mine.length,
        nextClassAt: upcoming?.startsAt ?? null,
        lastClassAt: past.at(-1)?.startsAt ?? null,
        courses: enrollments
          .filter((e) => e.learnerId === a.id)
          .map((e) => {
            const c = totalOf.get(e.courseId);
            const done = doneOf.get(`${a.id}:${e.courseId}`) ?? 0;
            return {
              courseId: e.courseId,
              title: c?.title ?? 'Course',
              progress: c?.total ? Math.round((done / c.total) * 100) : 0,
            };
          }),
      };
    });
  }

  /** A learner's profile, limited to my courses and my classes; no email or money. */
  async learner(tutorId: string, learnerId: string) {
    await this.assertLearner(tutorId, learnerId);
    const mine = new Set(await this.courseIdsFor(tutorId));
    const [account, courses, certificates, classes, credits, questions] =
      await Promise.all([
        this.db.academyAccount.findUnique({
          where: { id: learnerId },
          select: {
            id: true,
            fullName: true,
            parentName: true,
            phone: true,
            createdAt: true,
          },
        }),
        this.learning.myCourses(learnerId),
        this.learning.myCertificates(learnerId),
        this.db.academyBooking.findMany({
          where: { tutorId, learnerId },
          orderBy: { startsAt: 'desc' },
        }),
        this.bookings.myCredits(learnerId),
        this.db.academyLessonQuestion.findMany({
          where: { learnerId, courseId: { in: [...mine] } },
          orderBy: { createdAt: 'desc' },
          take: 50,
        }),
      ]);
    return {
      account,
      courses: courses
        .filter((c) => mine.has(c.id))
        .map(({ orderId: _money, source: _source, ...c }) => c),
      certificates: certificates.filter((c) => mine.has(c.courseId)),
      classes,
      creditsLeft: credits.reduce((n, c) => n + c.remaining, 0),
      questions,
    };
  }
}
