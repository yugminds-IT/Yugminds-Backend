import { TutorDeskService } from './tutor-desk.service';

describe('TutorDeskService access', () => {
  const build = (
    o: { course?: unknown; booking?: unknown; enrolled?: unknown } = {},
  ) => {
    const db = {
      academyCourse: {
        findFirst: jest.fn().mockResolvedValue(o.course ?? null),
        findMany: jest.fn().mockResolvedValue([{ id: 'c1' }]),
      },
      academyBooking: {
        findFirst: jest.fn().mockResolvedValue(o.booking ?? null),
      },
      academyEnrollment: {
        findFirst: jest.fn().mockResolvedValue(o.enrolled ?? null),
      },
    };
    const learning = {
      issueCertificate: jest
        .fn()
        .mockResolvedValue({ courseCompleted: true, certificateId: 'X' }),
    };
    return {
      service: new TutorDeskService(
        db as never,
        learning as never,
        {} as never,
        {} as never,
      ),
      db,
      learning,
    };
  };

  it('hides courses the tutor is not assigned to', async () => {
    const { service, db } = build();
    await expect(service.assertCourse('t1', 'c9')).rejects.toThrow(
      /not found/i,
    );
    expect(db.academyCourse.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'c9', tutorIds: { has: 't1' } },
      }),
    );
  });

  it('never certifies a learner in a course the tutor does not teach', async () => {
    const { service, learning } = build();
    await expect(service.certify('t1', 'l1', 'c9')).rejects.toThrow(
      /not found/i,
    );
    expect(learning.issueCertificate).not.toHaveBeenCalled();
  });

  it('certifies in an assigned course', async () => {
    const { service, learning } = build({ course: { id: 'c1' } });
    await service.certify('t1', 'l1', 'c1');
    expect(learning.issueCertificate).toHaveBeenCalledWith('l1', 'c1');
  });

  it('a learner with no class and no course of mine is not visible', async () => {
    const { service } = build();
    await expect(service.assertLearner('t1', 'l9')).rejects.toThrow(
      /not found/i,
    );
  });

  it('a learner I teach 1:1, or in one of my courses, is visible', async () => {
    await expect(
      build({ booking: { id: 'b1' } }).service.assertLearner('t1', 'l1'),
    ).resolves.toBeUndefined();
    await expect(
      build({ enrolled: { id: 'e1' } }).service.assertLearner('t1', 'l1'),
    ).resolves.toBeUndefined();
  });
});
