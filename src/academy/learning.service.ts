import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomBytes } from 'crypto';
import type { AcademyLessonQuestion } from '@prisma/client';
import { DatabaseService } from '../database/database.service';

type CourseTutor = { id: string; fullName: string; photoUrl: string | null };

export const QUIZ_PASS_PERCENT = 60;

type QuizQuestion = { question: string; options: string[]; answer: number };

/** What a learner may see of a quiz: never the answers. */
export function publicQuiz(
  quiz: unknown,
): { question: string; options: string[] }[] {
  return ((quiz as QuizQuestion[] | null) ?? []).map(
    ({ question, options }) => ({ question, options }),
  );
}

/** Server-side grading; `correct` is only revealed after submitting. */
export function gradeQuiz(quiz: unknown, answers: number[]) {
  const questions = (quiz as QuizQuestion[] | null) ?? [];
  if (questions.length === 0)
    throw new BadRequestException('This quiz has no questions');
  const correct = questions.map((q, i) => answers[i] === q.answer);
  const score = Math.round(
    (correct.filter(Boolean).length / questions.length) * 100,
  );
  return { score, passed: score >= QUIZ_PASS_PERCENT, correct };
}

const shortId = () => randomBytes(5).toString('hex').toUpperCase(); // 10 chars

@Injectable()
export class LearningService {
  constructor(private readonly db: DatabaseService) {}

  private async enrollment(learnerId: string, courseId: string) {
    return this.db.academyEnrollment.findUnique({
      where: { learnerId_courseId: { learnerId, courseId } },
    });
  }

  async myCourses(learnerId: string) {
    const enrollments = await this.db.academyEnrollment.findMany({
      where: { learnerId },
      orderBy: { enrolledAt: 'desc' },
    });
    const ids = enrollments.map((e) => e.courseId);
    const [courses, done] = await Promise.all([
      this.db.academyCourse.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          title: true,
          thumbnailUrl: true,
          tutorIds: true,
          modules: { select: { _count: { select: { lessons: true } } } },
        },
      }),
      this.db.academyLessonProgress.groupBy({
        by: ['courseId'],
        where: { learnerId, courseId: { in: ids } },
        _count: true,
      }),
    ]);
    const doneBy = new Map(done.map((d) => [d.courseId, d._count]));
    const byId = new Map(courses.map((c) => [c.id, c]));
    const tutorOf = await this.tutorsFor(courses.flatMap((c) => c.tutorIds));
    return enrollments.flatMap((e) => {
      const c = byId.get(e.courseId);
      if (!c) return [];
      const total = c.modules.reduce((n, m) => n + m._count.lessons, 0);
      const completed = doneBy.get(c.id) ?? 0;
      return [
        {
          id: c.id,
          title: c.title,
          thumbnailUrl: c.thumbnailUrl,
          totalLessons: total,
          completedLessons: completed,
          progress: total ? Math.round((completed / total) * 100) : 0,
          completedAt: e.completedAt,
          source: e.source,
          orderId: e.orderId,
          tutors: c.tutorIds.flatMap((t) => tutorOf.get(t) ?? []),
        },
      ];
    });
  }

  /** Active tutor profiles by account id: what a learner sees about a course's tutors. */
  private async tutorsFor(accountIds: string[]) {
    const ids = [...new Set(accountIds)];
    if (!ids.length) return new Map<string, CourseTutor>();
    const profiles = await this.db.academyTutorProfile.findMany({
      where: { accountId: { in: ids }, isActive: true },
      select: { id: true, accountId: true, photoUrl: true },
    });
    const names = await this.db.academyAccount.findMany({
      where: { id: { in: profiles.map((p) => p.accountId) } },
      select: { id: true, fullName: true },
    });
    const nameOf = new Map(names.map((a) => [a.id, a.fullName]));
    return new Map<string, CourseTutor>(
      profiles.map((p) => [
        p.accountId,
        {
          id: p.id,
          fullName: nameOf.get(p.accountId) ?? 'Tutor',
          photoUrl: p.photoUrl,
        },
      ]),
    );
  }

  /**
   * The player's view of a course. Enrolled learners get every lesson;
   * otherwise only `isPreview` lessons carry content. Quiz answers never leave.
   */
  async course(courseId: string, learnerId: string | null) {
    const course = await this.db.academyCourse.findUnique({
      where: { id: courseId },
      include: {
        modules: {
          orderBy: { sortOrder: 'asc' },
          include: { lessons: { orderBy: { sortOrder: 'asc' } } },
        },
      },
    });
    const enrolled =
      course && learnerId ? await this.enrollment(learnerId, courseId) : null;
    // Unpublished courses stay open to the learners who already own them.
    if (!course || (!course.isPublished && !enrolled))
      throw new NotFoundException('Course not found');
    const done = enrolled
      ? await this.db.academyLessonProgress.findMany({
          where: { learnerId: learnerId!, courseId },
          select: { lessonId: true, quizScore: true },
        })
      : [];
    const doneBy = new Map(done.map((d) => [d.lessonId, d]));
    return {
      id: course.id,
      title: course.title,
      description: course.description,
      enrolled: Boolean(enrolled),
      completedAt: enrolled?.completedAt ?? null,
      tutors: [...(await this.tutorsFor(course.tutorIds)).values()],
      modules: course.modules.map((m) => ({
        id: m.id,
        title: m.title,
        lessons: m.lessons.map((l) => {
          const open = Boolean(enrolled) || l.isPreview;
          return {
            id: l.id,
            title: l.title,
            type: l.type,
            durationMinutes: l.durationMinutes,
            isPreview: l.isPreview,
            locked: !open,
            completed: doneBy.has(l.id),
            quizScore: doneBy.get(l.id)?.quizScore ?? null,
            ...(open
              ? {
                  contentUrl: l.contentUrl,
                  body: l.body,
                  quiz: l.type === 'QUIZ' ? publicQuiz(l.quiz) : null,
                }
              : {}),
          };
        }),
      })),
    };
  }

  private async lessonFor(learnerId: string, lessonId: string) {
    const lesson = await this.db.academyLesson.findUnique({
      where: { id: lessonId },
      include: { module: { select: { courseId: true } } },
    });
    if (!lesson) throw new NotFoundException('Lesson not found');
    if (!(await this.enrollment(learnerId, lesson.module.courseId))) {
      throw new ForbiddenException('Buy this course to continue');
    }
    return lesson;
  }

  async completeLesson(learnerId: string, lessonId: string) {
    const lesson = await this.lessonFor(learnerId, lessonId);
    if (lesson.type === 'QUIZ')
      throw new BadRequestException('Pass the quiz to complete this lesson');
    await this.record(learnerId, lesson.module.courseId, lessonId, null);
    return this.afterProgress(learnerId, lesson.module.courseId);
  }

  async submitQuiz(learnerId: string, lessonId: string, answers: number[]) {
    const lesson = await this.lessonFor(learnerId, lessonId);
    if (lesson.type !== 'QUIZ') throw new BadRequestException('Not a quiz');
    const result = gradeQuiz(lesson.quiz, answers);
    if (result.passed)
      await this.record(
        learnerId,
        lesson.module.courseId,
        lessonId,
        result.score,
      );
    return {
      ...result,
      ...(await this.afterProgress(learnerId, lesson.module.courseId)),
    };
  }

  private record(
    learnerId: string,
    courseId: string,
    lessonId: string,
    quizScore: number | null,
  ) {
    return this.db.academyLessonProgress.upsert({
      where: { learnerId_lessonId: { learnerId, lessonId } },
      create: { learnerId, courseId, lessonId, quizScore },
      update: quizScore === null ? {} : { quizScore },
    });
  }

  /** When every lesson is done: mark the enrollment complete and issue the certificate (once). */
  async afterProgress(learnerId: string, courseId: string) {
    const [total, done] = await Promise.all([
      this.db.academyLesson.count({ where: { module: { courseId } } }),
      this.db.academyLessonProgress.count({ where: { learnerId, courseId } }),
    ]);
    if (total === 0 || done < total)
      return { courseCompleted: false, certificateId: null };
    return this.certify(learnerId, courseId);
  }

  /** Admin: issue a certificate for an enrolled learner who finished offline. */
  async issueCertificate(learnerId: string, courseId: string) {
    if (!(await this.enrollment(learnerId, courseId)))
      throw new BadRequestException('Give the learner this course first');
    return this.certify(learnerId, courseId);
  }

  /** Mark the enrolment complete and issue the certificate (once). */
  private async certify(learnerId: string, courseId: string) {
    const existing = await this.db.academyCertificate.findUnique({
      where: { learnerId_courseId: { learnerId, courseId } },
    });
    if (existing)
      return { courseCompleted: true, certificateId: existing.shortId };

    const [account, course] = await Promise.all([
      this.db.academyAccount.findUnique({
        where: { id: learnerId },
        select: { fullName: true },
      }),
      this.db.academyCourse.findUnique({
        where: { id: courseId },
        select: { title: true },
      }),
    ]);
    await this.db.academyEnrollment.updateMany({
      where: { learnerId, courseId, completedAt: null },
      data: { completedAt: new Date() },
    });
    try {
      const cert = await this.db.academyCertificate.create({
        data: {
          shortId: shortId(),
          learnerId,
          courseId,
          learnerName: account?.fullName ?? 'Learner',
          courseTitle: course?.title ?? 'Course',
        },
      });
      return { courseCompleted: true, certificateId: cert.shortId };
    } catch (e) {
      // Two lessons finished at once: the other request already issued it.
      if ((e as { code?: string }).code !== 'P2002') throw e;
      const cert = await this.db.academyCertificate.findUnique({
        where: { learnerId_courseId: { learnerId, courseId } },
      });
      return { courseCompleted: true, certificateId: cert?.shortId ?? null };
    }
  }

  // ─── Lesson Q&A ──────────────────────────────────────────────────────────

  /** An enrolled learner asks under a lesson; the course's tutor (or an admin) answers. */
  async ask(learnerId: string, lessonId: string, body: string) {
    const text = body.trim();
    if (!text) throw new BadRequestException('Write your question first');
    const lesson = await this.lessonFor(learnerId, lessonId);
    return this.db.academyLessonQuestion.create({
      data: {
        lessonId,
        courseId: lesson.module.courseId,
        learnerId,
        body: text,
      },
    });
  }

  myQuestions(learnerId: string, courseId: string) {
    return this.db.academyLessonQuestion.findMany({
      where: { learnerId, courseId },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Questions inbox. `courseIds` limits it (a tutor's courses); null = every
   * course (admin). Adds learner, lesson and course names.
   */
  async questions(courseIds: string[] | null, open?: boolean) {
    const rows = await this.db.academyLessonQuestion.findMany({
      where: {
        ...(courseIds ? { courseId: { in: courseIds } } : {}),
        ...(open === undefined
          ? {}
          : { answeredAt: open ? null : { not: null } }),
      },
      orderBy: { createdAt: open ? 'asc' : 'desc' },
      take: 200,
    });
    return this.withNames(rows);
  }

  /** Every question the learner asked, newest first, with course and lesson names. */
  async allMyQuestions(learnerId: string) {
    return this.withNames(
      await this.db.academyLessonQuestion.findMany({
        where: { learnerId },
        orderBy: { createdAt: 'desc' },
        take: 200,
      }),
    );
  }

  private async withNames(rows: AcademyLessonQuestion[]) {
    const [learners, lessons, courses] = await Promise.all([
      this.db.academyAccount.findMany({
        where: {
          id: {
            in: [
              ...new Set(
                rows.flatMap((r) => [r.learnerId, r.answererId ?? r.learnerId]),
              ),
            ],
          },
        },
        select: { id: true, fullName: true },
      }),
      this.db.academyLesson.findMany({
        where: { id: { in: [...new Set(rows.map((r) => r.lessonId))] } },
        select: { id: true, title: true },
      }),
      this.db.academyCourse.findMany({
        where: { id: { in: [...new Set(rows.map((r) => r.courseId))] } },
        select: { id: true, title: true },
      }),
    ]);
    const name = new Map(learners.map((a) => [a.id, a.fullName]));
    const lesson = new Map(lessons.map((l) => [l.id, l.title]));
    const course = new Map(courses.map((c) => [c.id, c.title]));
    return rows.map((r) => ({
      ...r,
      learnerName: name.get(r.learnerId) ?? 'Learner',
      answererName: r.answererId ? (name.get(r.answererId) ?? null) : null,
      lessonTitle: lesson.get(r.lessonId) ?? 'Lesson',
      courseTitle: course.get(r.courseId) ?? 'Course',
    }));
  }

  /** `courseIds` = the tutor's courses (outside → not found); null = admin, any course. */
  async answer(
    questionId: string,
    answererId: string,
    text: string,
    courseIds: string[] | null,
  ) {
    const answer = text.trim();
    if (!answer) throw new BadRequestException('Write an answer first');
    const q = await this.db.academyLessonQuestion.findUnique({
      where: { id: questionId },
    });
    if (!q || (courseIds && !courseIds.includes(q.courseId)))
      throw new NotFoundException('Question not found');
    return this.db.academyLessonQuestion.update({
      where: { id: q.id },
      data: { answer, answererId, answeredAt: new Date() },
    });
  }

  /** Admin: everyone enrolled in a course, with progress and certificate. */
  async courseLearners(courseId: string) {
    const [enrollments, total, done, certs] = await Promise.all([
      this.db.academyEnrollment.findMany({
        where: { courseId },
        orderBy: { enrolledAt: 'desc' },
      }),
      this.db.academyLesson.count({ where: { module: { courseId } } }),
      this.db.academyLessonProgress.groupBy({
        by: ['learnerId'],
        where: { courseId },
        _count: true,
        _max: { completedAt: true },
      }),
      this.db.academyCertificate.findMany({
        where: { courseId },
        select: { learnerId: true, shortId: true },
      }),
    ]);
    const accounts = await this.db.academyAccount.findMany({
      where: { id: { in: enrollments.map((e) => e.learnerId) } },
      select: { id: true, fullName: true, email: true },
    });
    const who = new Map(accounts.map((a) => [a.id, a]));
    const doneBy = new Map(done.map((d) => [d.learnerId, d]));
    const certBy = new Map(certs.map((c) => [c.learnerId, c.shortId]));
    return enrollments.map((e) => {
      const d = doneBy.get(e.learnerId);
      const completed = d?._count ?? 0;
      return {
        learnerId: e.learnerId,
        fullName: who.get(e.learnerId)?.fullName ?? 'Learner',
        email: who.get(e.learnerId)?.email ?? '',
        source: e.source,
        enrolledAt: e.enrolledAt,
        completedAt: e.completedAt,
        completedLessons: completed,
        totalLessons: total,
        progress: total ? Math.round((completed / total) * 100) : 0,
        lastActivityAt: d?._max.completedAt ?? null,
        certificateId: certBy.get(e.learnerId) ?? null,
      };
    });
  }

  myCertificates(learnerId: string) {
    return this.db.academyCertificate.findMany({
      where: { learnerId },
      orderBy: { issuedAt: 'desc' },
    });
  }

  /** Public verification by short id. */
  async certificate(shortIdValue: string) {
    const cert = await this.db.academyCertificate.findUnique({
      where: { shortId: shortIdValue.toUpperCase() },
      select: {
        shortId: true,
        learnerName: true,
        courseTitle: true,
        issuedAt: true,
      },
    });
    if (!cert) throw new NotFoundException('Certificate not found');
    return cert;
  }
}
