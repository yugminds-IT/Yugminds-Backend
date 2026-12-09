import { gradeQuiz, LearningService, publicQuiz } from './learning.service';
import { lessonTypeFromLms, publishProblems } from './course-builder.service';

const quiz = [
  { question: '2+2?', options: ['3', '4'], answer: 1 },
  { question: 'Robot brain?', options: ['MCU', 'Wheel', 'Tyre'], answer: 0 },
];

describe('quiz', () => {
  it('learners never receive answers', () => {
    expect(JSON.stringify(publicQuiz(quiz))).not.toContain('answer');
    expect(publicQuiz(quiz)[1]).toEqual({
      question: 'Robot brain?',
      options: ['MCU', 'Wheel', 'Tyre'],
    });
  });

  it('grades server-side with a 60% pass mark', () => {
    expect(gradeQuiz(quiz, [1, 0])).toEqual({
      score: 100,
      passed: true,
      correct: [true, true],
    });
    expect(gradeQuiz(quiz, [1, 2])).toEqual({
      score: 50,
      passed: false,
      correct: [true, false],
    });
    expect(() => gradeQuiz([], [])).toThrow();
  });
});

describe('LearningService.afterProgress', () => {
  const build = (total: number, done: number, existing: unknown = null) => {
    const db = {
      academyLesson: { count: jest.fn().mockResolvedValue(total) },
      academyLessonProgress: { count: jest.fn().mockResolvedValue(done) },
      academyCertificate: {
        findUnique: jest.fn().mockResolvedValue(existing),
        create: jest
          .fn()
          .mockImplementation(({ data }) => Promise.resolve(data)),
      },
      academyAccount: {
        findUnique: jest.fn().mockResolvedValue({ fullName: 'Asha' }),
      },
      academyCourse: {
        findUnique: jest.fn().mockResolvedValue({ title: 'Robotics 101' }),
      },
      academyEnrollment: { updateMany: jest.fn() },
    };
    return { service: new LearningService(db as never), db };
  };

  it('does nothing until every lesson is done', async () => {
    const { service, db } = build(5, 4);
    expect(await service.afterProgress('l1', 'c1')).toEqual({
      courseCompleted: false,
      certificateId: null,
    });
    expect(db.academyCertificate.create).not.toHaveBeenCalled();
  });

  it('completes the course and issues one certificate with snapshotted names', async () => {
    const { service, db } = build(5, 5);
    const r = await service.afterProgress('l1', 'c1');
    expect(r.courseCompleted).toBe(true);
    expect(db.academyCertificate.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        learnerName: 'Asha',
        courseTitle: 'Robotics 101',
        learnerId: 'l1',
      }),
    });
  });

  it('reuses an existing certificate', async () => {
    const { service, db } = build(5, 5, { shortId: 'ABC' });
    expect(await service.afterProgress('l1', 'c1')).toEqual({
      courseCompleted: true,
      certificateId: 'ABC',
    });
    expect(db.academyCertificate.create).not.toHaveBeenCalled();
  });
});

describe('LearningService.issueCertificate (admin, manual)', () => {
  const build = (enrolled: unknown, existing: unknown = null) => {
    const db = {
      academyEnrollment: {
        findUnique: jest.fn().mockResolvedValue(enrolled),
        updateMany: jest.fn(),
      },
      academyCertificate: {
        findUnique: jest.fn().mockResolvedValue(existing),
        create: jest
          .fn()
          .mockImplementation(({ data }) => Promise.resolve(data)),
      },
      academyAccount: {
        findUnique: jest.fn().mockResolvedValue({ fullName: 'Asha' }),
      },
      academyCourse: {
        findUnique: jest.fn().mockResolvedValue({ title: 'Robotics 101' }),
      },
    };
    return { service: new LearningService(db as never), db };
  };

  it('needs the learner to own the course', async () => {
    const { service, db } = build(null);
    await expect(service.issueCertificate('l1', 'c1')).rejects.toThrow(
      /course first/,
    );
    expect(db.academyCertificate.create).not.toHaveBeenCalled();
  });

  it('issues without every lesson done and marks the enrolment complete', async () => {
    const { service, db } = build({ id: 'e1' });
    const r = await service.issueCertificate('l1', 'c1');
    expect(r.courseCompleted).toBe(true);
    expect(db.academyEnrollment.updateMany).toHaveBeenCalled();
    expect(db.academyCertificate.create).toHaveBeenCalledTimes(1);
  });

  it('is idempotent: returns the existing certificate', async () => {
    const { service, db } = build({ id: 'e1' }, { shortId: 'ABC' });
    expect((await service.issueCertificate('l1', 'c1')).certificateId).toBe(
      'ABC',
    );
    expect(db.academyCertificate.create).not.toHaveBeenCalled();
  });
});

describe('LMS import type mapping', () => {
  it('maps LMS content types onto Academy lesson types', () => {
    expect(lessonTypeFromLms('video_link')).toBe('VIDEO');
    expect(lessonTypeFromLms('pdf')).toBe('PDF');
    expect(lessonTypeFromLms('html')).toBe('TEXT');
    expect(lessonTypeFromLms('audio')).toBe('LINK');
  });
});

describe('publishProblems', () => {
  const lesson = (over: Record<string, unknown>) => ({
    title: 'L',
    type: 'TEXT',
    contentUrl: null,
    body: 'hi',
    quiz: null,
    ...over,
  });

  it('needs at least one lesson', () => {
    expect(publishProblems([])).toEqual([
      'Add at least one lesson before publishing',
    ]);
  });

  it('lists lessons with nothing to show', () => {
    expect(
      publishProblems([
        lesson({ title: 'Intro' }),
        lesson({ title: 'Video', type: 'VIDEO' }),
        lesson({ title: 'Notes', body: ' ' }),
        lesson({ title: 'Check', type: 'QUIZ', quiz: [] }),
      ]),
    ).toEqual([
      '"Video" has no video or file',
      '"Notes" has no text',
      '"Check" has no questions',
    ]);
  });

  it('passes a complete course', () => {
    expect(
      publishProblems([
        lesson({ type: 'LINK', contentUrl: 'https://x.y' }),
        lesson({ type: 'QUIZ', quiz: [{ question: 'q' }] }),
      ]),
    ).toEqual([]);
  });
});

describe('LearningService.course access', () => {
  const build = (isPublished: boolean, enrolled: boolean) => {
    const db = {
      academyCourse: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'c1',
          title: 'Robotics',
          description: null,
          isPublished,
          modules: [],
        }),
      },
      academyEnrollment: {
        findUnique: jest
          .fn()
          .mockResolvedValue(enrolled ? { completedAt: null } : null),
      },
      academyLessonProgress: { findMany: jest.fn().mockResolvedValue([]) },
    };
    return new LearningService(db as never);
  };

  it('owners keep access after the course is unpublished', async () => {
    expect((await build(false, true).course('c1', 'l1')).enrolled).toBe(true);
  });

  it('hides an unpublished course from everyone else', async () => {
    await expect(build(false, false).course('c1', 'l1')).rejects.toThrow(
      /not found/i,
    );
    await expect(build(false, false).course('c1', null)).rejects.toThrow(
      /not found/i,
    );
  });
});

describe('lesson Q&A', () => {
  const build = (o: { enrolled?: boolean; question?: unknown } = {}) => {
    const db = {
      academyLesson: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'les1',
          module: { courseId: 'c1' },
        }),
      },
      academyEnrollment: {
        findUnique: jest
          .fn()
          .mockResolvedValue(o.enrolled === false ? null : { id: 'e1' }),
      },
      academyLessonQuestion: {
        create: jest.fn().mockImplementation(({ data }) => data),
        findUnique: jest.fn().mockResolvedValue(o.question ?? null),
        update: jest.fn().mockImplementation(({ data }) => data),
      },
    };
    return { service: new LearningService(db as never), db };
  };

  it('only enrolled learners can ask, and not an empty question', async () => {
    await expect(
      build({ enrolled: false }).service.ask('l1', 'les1', 'Why?'),
    ).rejects.toThrow(/buy this course/i);
    await expect(build().service.ask('l1', 'les1', '   ')).rejects.toThrow(
      /write your question/i,
    );
    await expect(build().service.ask('l1', 'les1', ' Why? ')).resolves.toEqual({
      lessonId: 'les1',
      courseId: 'c1',
      learnerId: 'l1',
      body: 'Why?',
    });
  });

  it("a tutor can't answer outside their courses; an admin can answer any", async () => {
    const question = { id: 'q1', courseId: 'c9' };
    await expect(
      build({ question }).service.answer('q1', 't1', 'Because', ['c1']),
    ).rejects.toThrow(/not found/i);
    await expect(
      build({ question }).service.answer('q1', 'a1', 'Because', null),
    ).resolves.toMatchObject({ answer: 'Because', answererId: 'a1' });
  });
});

describe('LearningService.myCourses tutors', () => {
  it('names only active tutors assigned to the course', async () => {
    const db = {
      academyEnrollment: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ courseId: 'c1', completedAt: null }]),
      },
      academyCourse: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'c1',
            title: 'C',
            thumbnailUrl: null,
            tutorIds: ['t1', 't2'],
            modules: [],
          },
        ]),
      },
      academyLessonProgress: { groupBy: jest.fn().mockResolvedValue([]) },
      academyAccount: {
        findMany: jest.fn().mockResolvedValue([{ id: 't1', fullName: 'Asha' }]),
      },
      academyTutorProfile: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'p1',
            accountId: 't1',
            photoUrl: null,
            account: { fullName: 'Asha' },
          },
        ]),
      },
    };
    const [course] = await new LearningService(db as never).myCourses('l1');
    expect(db.academyTutorProfile.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { accountId: { in: ['t1', 't2'] }, isActive: true },
      }),
    );
    expect(course.tutors).toEqual([
      { id: 'p1', fullName: 'Asha', photoUrl: null },
    ]);
  });
});
