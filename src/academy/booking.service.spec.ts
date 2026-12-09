import {
  availabilityProblem,
  BookingService,
  timeOffProblem,
  generateSlots,
  BOOKING_LEAD_MS,
} from './booking.service';

// Monday 2026-11-02 00:00 IST = 2026-11-01T18:30Z
const MON_MIDNIGHT_IST = Date.UTC(2026, 10, 1, 18, 30);
const ist = (dayOffset: number, hh: number, mm = 0) =>
  new Date(MON_MIDNIGHT_IST + dayOffset * 86_400_000 + (hh * 60 + mm) * 60_000);

describe('generateSlots', () => {
  const monday10to12 = [{ dayOfWeek: 1, startTime: '10:00', endTime: '12:00' }];
  // "now" = the Saturday before, 09:00 IST — far enough ahead of the 12h lead.
  const now = ist(-2, 9);

  it('cuts IST windows into fixed-length slots, in UTC', () => {
    const slots = generateSlots(monday10to12, [], 60, now);
    expect(slots.map((s) => s.toISOString()).slice(0, 2)).toEqual([
      '2026-11-02T04:30:00.000Z', // 10:00 IST
      '2026-11-02T05:30:00.000Z', // 11:00 IST
    ]);
  });

  it('drops slots that overlap a live booking (any length)', () => {
    const busy = [{ startsAt: ist(0, 10, 30), endsAt: ist(0, 11) }];
    const slots = generateSlots(monday10to12, busy, 60, now, 3);
    expect(slots.map((s) => s.getTime())).toEqual([ist(0, 11).getTime()]);
  });

  it('respects the booking lead time', () => {
    const justBefore = new Date(
      ist(0, 10).getTime() - BOOKING_LEAD_MS + 60_000,
    );
    const slots = generateSlots(monday10to12, [], 60, justBefore, 1);
    expect(slots.map((s) => s.getTime())).toEqual([ist(0, 11).getTime()]);
  });

  it('never emits a slot that runs past the window end', () => {
    const slots = generateSlots(monday10to12, [], 45, now, 3);
    // 10:00, 10:45 fit; 11:30 would end 12:15.
    expect(slots.map((s) => s.getTime())).toEqual([
      ist(0, 10).getTime(),
      ist(0, 10, 45).getTime(),
    ]);
  });
});

describe('availabilityProblem', () => {
  const w = (dayOfWeek: number, startTime: string, endTime: string) => ({
    dayOfWeek,
    startTime,
    endTime,
  });

  it('accepts back-to-back and multi-day hours', () => {
    expect(
      availabilityProblem([
        w(1, '10:00', '12:00'),
        w(1, '12:00', '13:00'),
        w(2, '10:00', '12:00'),
      ]),
    ).toBeNull();
  });

  it('rejects a range that ends before it starts', () => {
    expect(availabilityProblem([w(1, '12:00', '10:00')])).toMatch(/end after/);
  });

  it('rejects overlapping ranges on the same day', () => {
    expect(
      availabilityProblem([w(1, '11:00', '13:00'), w(1, '10:00', '12:00')]),
    ).toBe('Monday has overlapping time ranges');
  });
});

describe('BookingService admin scheduling', () => {
  const HOUR = 3_600_000;
  const future = (h: number) => new Date(Date.now() + h * HOUR);

  const build = (
    o: {
      clash?: { tutorId: string } | null;
      credits?: { id: string; total: number; used: number; minutes: number }[];
      booking?: Record<string, unknown> | null;
      tutor?: Record<string, unknown> | null;
      claimed?: number;
    } = {},
  ) => {
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(o.claimed ?? 1),
      academyBooking: {
        findFirst: jest.fn().mockResolvedValue(o.clash ?? null),
        create: jest.fn().mockImplementation(({ data }) => data),
        update: jest.fn().mockImplementation(({ data }) => data),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const db = {
      academyTutorProfile: {
        findUnique: jest.fn().mockResolvedValue(
          o.tutor === undefined
            ? {
                id: 'p1',
                accountId: 't1',
                isActive: true,
                defaultMeetingLink: 'https://meet/t1',
              }
            : o.tutor,
        ),
      },
      academyAccount: { findFirst: jest.fn().mockResolvedValue({ id: 'l1' }) },
      academySessionCredit: {
        findMany: jest
          .fn()
          .mockResolvedValue(
            o.credits ?? [{ id: 'cr1', total: 4, used: 1, minutes: 45 }],
          ),
      },
      academyBooking: {
        findUnique: jest.fn().mockResolvedValue(o.booking ?? null),
      },
      $transaction: (fn: (t: typeof tx) => unknown) => fn(tx),
    };
    return { service: new BookingService(db as never, {} as never), tx, db };
  };

  describe('schedule', () => {
    const at = future(3).toISOString();

    it('books any future time, claims a credit and uses its length', async () => {
      const { service, tx } = build();
      const b = (await service.adminSchedule({
        learnerId: 'l1',
        tutorId: 'p1',
        startsAt: at,
      })) as unknown as { endsAt: Date; tutorId: string; creditId: string };
      expect(tx.$executeRaw).toHaveBeenCalled();
      expect(b.tutorId).toBe('t1');
      expect(b.creditId).toBe('cr1');
      expect(b.endsAt.getTime() - new Date(at).getTime()).toBe(45 * 60_000);
    });

    it('refuses a time in the past', async () => {
      const { service } = build();
      await expect(
        service.adminSchedule({
          learnerId: 'l1',
          tutorId: 'p1',
          startsAt: future(-1).toISOString(),
        }),
      ).rejects.toThrow(/future/);
    });

    it('needs a class credit', async () => {
      const { service } = build({
        credits: [{ id: 'cr1', total: 2, used: 2, minutes: 60 }],
      });
      await expect(
        service.adminSchedule({ learnerId: 'l1', tutorId: 'p1', startsAt: at }),
      ).rejects.toThrow(/credits/);
    });

    it('refuses when the tutor already has a class then', async () => {
      const { service, tx } = build({ clash: { tutorId: 't1' } });
      await expect(
        service.adminSchedule({ learnerId: 'l1', tutorId: 'p1', startsAt: at }),
      ).rejects.toThrow(/tutor already has a class/);
      expect(tx.academyBooking.create).not.toHaveBeenCalled();
    });

    it('refuses when the learner already has a class then', async () => {
      const { service } = build({ clash: { tutorId: 'other' } });
      await expect(
        service.adminSchedule({ learnerId: 'l1', tutorId: 'p1', startsAt: at }),
      ).rejects.toThrow(/learner already has a class/);
    });
  });

  describe('update', () => {
    const upcoming = {
      id: 'b1',
      tutorId: 't1',
      learnerId: 'l1',
      status: 'CONFIRMED',
      startsAt: future(5),
      endsAt: future(6),
      meetingLink: 'https://meet/old',
    };

    it('reschedules keeping the length, ignoring its own slot', async () => {
      const { service, tx } = build({ booking: upcoming });
      const to = future(30);
      const r = (await service.adminUpdate('b1', {
        startsAt: to.toISOString(),
      })) as unknown as { startsAt: Date; endsAt: Date };
      expect(r.endsAt.getTime() - r.startsAt.getTime()).toBe(HOUR);
      expect(tx.academyBooking.findFirst.mock.calls[0][0].where.id).toEqual({
        not: 'b1',
      });
    });

    it("moving to another tutor switches to that tutor's meeting link", async () => {
      const { service } = build({
        booking: upcoming,
        tutor: {
          id: 'p2',
          accountId: 't2',
          isActive: true,
          defaultMeetingLink: 'https://meet/t2',
        },
      });
      const r = (await service.adminUpdate('b1', {
        tutorId: 'p2',
      })) as unknown as { tutorId: string; meetingLink: string };
      expect(r).toMatchObject({
        tutorId: 't2',
        meetingLink: 'https://meet/t2',
      });
    });

    it('only moves upcoming, confirmed classes', async () => {
      const { service } = build({
        booking: { ...upcoming, startsAt: future(-2), endsAt: future(-1) },
      });
      await expect(
        service.adminUpdate('b1', { startsAt: future(30).toISOString() }),
      ).rejects.toThrow(/upcoming/);
    });

    it('maps a same-start race (unique index) to a friendly error', async () => {
      const { service, tx } = build({ booking: upcoming });
      tx.academyBooking.update.mockRejectedValue({ code: 'P2002' });
      await expect(
        service.adminUpdate('b1', { startsAt: future(30).toISOString() }),
      ).rejects.toThrow(/tutor already has a class/);
    });

    it('an empty meeting link clears it', async () => {
      const { service } = build({ booking: upcoming });
      await expect(
        service.adminUpdate('b1', { meetingLink: '' }),
      ).resolves.toMatchObject({ meetingLink: null });
    });

    it('records attendance only after the class started', async () => {
      const { service } = build({ booking: upcoming });
      await expect(
        service.adminUpdate('b1', { status: 'COMPLETED' }),
      ).rejects.toThrow(/after it starts/);
      const past = build({
        booking: { ...upcoming, status: 'COMPLETED', startsAt: future(-2) },
      });
      await expect(
        past.service.adminUpdate('b1', { status: 'NO_SHOW', summary: 'x' }),
      ).resolves.toMatchObject({ status: 'NO_SHOW', summary: 'x' });
    });
  });

  describe('admin cancel', () => {
    it('can cancel a class that already happened and returns the credit', async () => {
      const { service, tx } = build({
        booking: {
          id: 'b1',
          tutorId: 't1',
          learnerId: 'l1',
          creditId: 'cr1',
          status: 'COMPLETED',
          startsAt: future(-3),
        },
      });
      expect(await service.cancel({ id: 'a1', as: 'admin' }, 'b1')).toEqual({
        ok: true,
        creditReturned: true,
      });
      expect(tx.$executeRaw).toHaveBeenCalled();
    });

    it('a learner still cannot cancel a past class', async () => {
      const { service } = build({
        booking: {
          id: 'b1',
          learnerId: 'l1',
          status: 'CONFIRMED',
          startsAt: future(-1),
        },
      });
      await expect(
        service.cancel({ id: 'l1', as: 'learner' }, 'b1'),
      ).rejects.toThrow(/already started/);
    });
  });
});

describe('meeting link validation', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { plainToInstance } = require('class-transformer');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { validateSync } = require('class-validator');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { TutorProfileDto, UpdateBookingDto } = require('./academy.dto');
  const errors = (Dto: unknown, body: object) =>
    validateSync(plainToInstance(Dto, body)).length;

  it('accepts "" (clear), a https link or nothing; rejects junk', () => {
    expect(errors(UpdateBookingDto, { meetingLink: '' })).toBe(0);
    expect(
      errors(UpdateBookingDto, { meetingLink: 'https://meet.google.com/abc' }),
    ).toBe(0);
    expect(errors(UpdateBookingDto, {})).toBe(0);
    expect(errors(UpdateBookingDto, { meetingLink: 'not a url' })).toBe(1);
    expect(errors(TutorProfileDto, { defaultMeetingLink: '' })).toBe(0);
    expect(errors(TutorProfileDto, { defaultMeetingLink: 'http://x.y' })).toBe(
      1,
    );
  });
});

describe('time off', () => {
  const HOUR = 3_600_000;
  const now = new Date('2026-12-09T06:00:00Z');
  const at = (h: number) => new Date(now.getTime() + h * HOUR);

  it('validates ranges', () => {
    expect(timeOffProblem(at(5), at(4), now)).toMatch(/end after/);
    expect(timeOffProblem(at(-5), at(-1), now)).toMatch(/past/);
    expect(timeOffProblem(at(1), at(24 * 61), now)).toMatch(/60 days/);
    expect(timeOffProblem(at(-1), at(3), now)).toBeNull(); // already started is fine
  });

  it('learners cannot book slots inside time off', async () => {
    const tutor = {
      id: 'p1',
      accountId: 't1',
      availability: [{ dayOfWeek: 0, startTime: '00:00', endTime: '23:59' }],
    };
    for (let d = 1; d < 7; d++)
      tutor.availability.push({
        dayOfWeek: d,
        startTime: '00:00',
        endTime: '23:59',
      });
    const off = { startsAt: at(20), endsAt: at(30) };
    const db = {
      academyTutorProfile: { findFirst: jest.fn().mockResolvedValue(tutor) },
      academyBooking: { findMany: jest.fn().mockResolvedValue([]) },
      academyTutorTimeOff: { findMany: jest.fn().mockResolvedValue([off]) },
    };
    const service = new BookingService(db as never, {} as never);
    const slots = await service.slots('p1', 60);
    expect(slots.length).toBeGreaterThan(0);
    expect(
      slots.some(
        (s) =>
          s.getTime() < off.endsAt.getTime() &&
          s.getTime() + HOUR > off.startsAt.getTime(),
      ),
    ).toBe(false);
  });
});

describe('BookingService.tutorReschedule', () => {
  const HOUR = 3_600_000;
  const future = (h: number) => new Date(Date.now() + h * HOUR);
  const mine = {
    id: 'b1',
    tutorId: 't1',
    learnerId: 'l1',
    status: 'CONFIRMED',
    startsAt: future(5),
    endsAt: future(6),
  };
  const build = (
    o: { booking?: unknown; off?: unknown; clash?: unknown } = {},
  ) => {
    const tx = {
      academyBooking: {
        findFirst: jest.fn().mockResolvedValue(o.clash ?? null),
        update: jest.fn().mockImplementation(({ data }) => data),
      },
    };
    const db = {
      academyBooking: {
        findUnique: jest.fn().mockResolvedValue(o.booking ?? mine),
      },
      academyTutorProfile: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'p1',
          accountId: 't1',
          isActive: true,
          availability: [],
        }),
      },
      academyTutorTimeOff: {
        findFirst: jest.fn().mockResolvedValue(o.off ?? null),
      },
      $transaction: (fn: (t: typeof tx) => unknown) => fn(tx),
    };
    return { service: new BookingService(db as never, {} as never), tx };
  };

  it("can't touch another tutor's class", async () => {
    const { service } = build({ booking: { ...mine, tutorId: 'other' } });
    await expect(
      service.tutorReschedule('t1', 'b1', future(30).toISOString()),
    ).rejects.toThrow(/not found/i);
  });

  it('moves an upcoming class and keeps its length', async () => {
    const { service } = build();
    const r = (await service.tutorReschedule(
      't1',
      'b1',
      future(30).toISOString(),
    )) as unknown as { startsAt: Date; endsAt: Date };
    expect(r.endsAt.getTime() - r.startsAt.getTime()).toBe(HOUR);
  });

  it('refuses past classes, clashes and own time off', async () => {
    await expect(
      build({
        booking: { ...mine, startsAt: future(-2), endsAt: future(-1) },
      }).service.tutorReschedule('t1', 'b1', future(30).toISOString()),
    ).rejects.toThrow(/upcoming/);
    await expect(
      build({ clash: { tutorId: 't1' } }).service.tutorReschedule(
        't1',
        'b1',
        future(30).toISOString(),
      ),
    ).rejects.toThrow(/already have a class/);
    await expect(
      build({ off: { id: 'off1' } }).service.tutorReschedule(
        't1',
        'b1',
        future(30).toISOString(),
      ),
    ).rejects.toThrow(/time off/);
  });
});

describe('BookingService.learnerReschedule', () => {
  const HOUR = 3_600_000;
  const future = (h: number) => new Date(Date.now() + h * HOUR);
  const mine = {
    id: 'b1',
    tutorId: 't1',
    learnerId: 'l1',
    status: 'CONFIRMED',
    startsAt: future(48),
    endsAt: future(49),
    tutorNotes: 'private',
  };
  const open = future(72);
  const build = (o: { booking?: unknown; clash?: unknown } = {}) => {
    const tx = {
      academyBooking: {
        findFirst: jest.fn().mockResolvedValue(o.clash ?? null),
        update: jest
          .fn()
          .mockImplementation(({ data }) => ({ ...mine, ...data })),
      },
    };
    const db = {
      academyBooking: {
        findUnique: jest.fn().mockResolvedValue(o.booking ?? mine),
      },
      academyTutorProfile: {
        findFirst: jest.fn().mockResolvedValue({ id: 'p1' }),
      },
      $transaction: (fn: (t: typeof tx) => unknown) => fn(tx),
    };
    const service = new BookingService(db as never, {} as never);
    const slots = jest.spyOn(service, 'slots').mockResolvedValue([open]);
    return { service, slots };
  };

  it("can't move someone else's class", async () => {
    await expect(
      build({
        booking: { ...mine, learnerId: 'l2' },
      }).service.learnerReschedule('l1', 'b1', open.toISOString()),
    ).rejects.toThrow(/not found/i);
  });

  it('refuses inside 24 hours of the class', async () => {
    await expect(
      build({
        booking: { ...mine, startsAt: future(5), endsAt: future(6) },
      }).service.learnerReschedule('l1', 'b1', open.toISOString()),
    ).rejects.toThrow(/24 hours/);
  });

  it('only to an open slot of the same tutor, for the class length', async () => {
    const { service, slots } = build();
    await expect(
      service.learnerReschedule('l1', 'b1', future(80).toISOString()),
    ).rejects.toThrow(/no longer available/);
    expect(slots).toHaveBeenCalledWith('p1', 60);
  });

  it('moves the class, keeps its length and hides tutor notes', async () => {
    const r = await build().service.learnerReschedule(
      'l1',
      'b1',
      open.toISOString(),
    );
    expect(new Date(r.startsAt).getTime()).toBe(open.getTime());
    expect(new Date(r.endsAt).getTime() - open.getTime()).toBe(HOUR);
    expect('tutorNotes' in r).toBe(false);
  });

  it('refuses when the learner already has a class then', async () => {
    await expect(
      build({ clash: { learnerId: 'l1' } }).service.learnerReschedule(
        'l1',
        'b1',
        open.toISOString(),
      ),
    ).rejects.toThrow(/already have a class/);
  });
});

describe('BookingService.rate', () => {
  const DAY = 86_400_000;
  const done = {
    id: 'b1',
    learnerId: 'l1',
    status: 'COMPLETED',
    endsAt: new Date(Date.now() - DAY),
  };
  const build = (booking: unknown = done) => {
    const db = {
      academyBooking: {
        findUnique: jest.fn().mockResolvedValue(booking),
        update: jest.fn().mockImplementation(({ data }) => data),
      },
    };
    return new BookingService(db as never, {} as never);
  };

  it('rates your own attended class, 1 to 5', async () => {
    await expect(build().rate('l1', 'b1', 5, ' Great ')).resolves.toMatchObject(
      { rating: 5, feedback: 'Great' },
    );
    await expect(build().rate('l1', 'b1', 6)).rejects.toThrow(/1 to 5/);
    await expect(build().rate('l2', 'b1', 4)).rejects.toThrow(/not found/i);
  });

  it('refuses classes not attended, or older than 30 days', async () => {
    await expect(
      build({ ...done, status: 'CONFIRMED' }).rate('l1', 'b1', 4),
    ).rejects.toThrow(/attended/);
    await expect(
      build({ ...done, endsAt: new Date(Date.now() - 31 * DAY) }).rate(
        'l1',
        'b1',
        4,
      ),
    ).rejects.toThrow(/30 days/);
  });
});
