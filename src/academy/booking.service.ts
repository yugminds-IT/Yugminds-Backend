import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { AcademyBookingStatus, AcademyRole, Prisma } from '@prisma/client';
import { DatabaseService } from '../database/database.service';
import { AcademyAuthService } from './academy-auth.service';
import type {
  AdminBookingDto,
  AvailabilityWindowDto,
  CreateTutorDto,
  TutorProfileDto,
  UpdateBookingDto,
} from './academy.dto';

// India has no DST, so IST is a fixed offset. ponytail: single timezone; store a
// tz per tutor and use Intl if tutors outside India are ever added.
const IST_OFFSET_MS = 330 * 60_000;
const DAY_MS = 86_400_000;
export const BOOKING_LEAD_MS = 12 * 3_600_000; // earliest bookable: 12h from now
export const BOOKING_HORIZON_DAYS = 14;
export const FREE_CANCEL_MS = 24 * 3_600_000;
const RATE_WINDOW_MS = 30 * 86_400_000;
const LIVE: AcademyBookingStatus[] = ['CONFIRMED', 'COMPLETED', 'NO_SHOW'];

type Window = { dayOfWeek: number; startTime: string; endTime: string };
type Busy = { startsAt: Date; endsAt: Date };

const minutesOf = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

/**
 * Bookable session starts (UTC) for one tutor: weekly IST windows cut into
 * `minutes`-long slots, minus anything overlapping a live booking, inside
 * [now + lead, now + horizon].
 */
export function generateSlots(
  windows: Window[],
  busy: Busy[],
  minutes: number,
  now: Date,
  horizonDays = BOOKING_HORIZON_DAYS,
): Date[] {
  const earliest = now.getTime() + BOOKING_LEAD_MS;
  const latest = now.getTime() + horizonDays * DAY_MS;
  // Midnight IST of "today", expressed in UTC ms.
  const istMidnight =
    Math.floor((now.getTime() + IST_OFFSET_MS) / DAY_MS) * DAY_MS -
    IST_OFFSET_MS;
  const slots: Date[] = [];
  for (let d = 0; d <= horizonDays; d++) {
    const dayStart = istMidnight + d * DAY_MS;
    const weekday = new Date(dayStart + IST_OFFSET_MS).getUTCDay();
    for (const w of windows) {
      if (w.dayOfWeek !== weekday) continue;
      const end = minutesOf(w.endTime);
      for (let m = minutesOf(w.startTime); m + minutes <= end; m += minutes) {
        const start = dayStart + m * 60_000;
        const stop = start + minutes * 60_000;
        if (start < earliest || start > latest) continue;
        const clash = busy.some(
          (b) => b.startsAt.getTime() < stop && b.endsAt.getTime() > start,
        );
        if (!clash) slots.push(new Date(start));
      }
    }
  }
  return slots.sort((a, b) => a.getTime() - b.getTime());
}

/** A cleared form field arrives as "": store it as null (no link). */
const blankToNull = <T extends object>(dto: T, key: keyof T): T =>
  dto[key] === '' ? { ...dto, [key]: null } : dto;

export const MAX_TIME_OFF_DAYS = 60;

/** Time off must run forwards, not be over already, and last at most 60 days. */
export function timeOffProblem(
  startsAt: Date,
  endsAt: Date,
  now = new Date(),
): string | null {
  if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime()))
    return 'Pick a start and an end';
  if (endsAt <= startsAt) return 'Time off must end after it starts';
  if (endsAt <= now) return 'That time is already in the past';
  if (endsAt.getTime() - startsAt.getTime() > MAX_TIME_OFF_DAYS * DAY_MS)
    return `Time off can be at most ${MAX_TIME_OFF_DAYS} days at once`;
  return null;
}

const DAY_NAMES = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];

/** Weekly hours must run forwards and not overlap on the same day. */
export function availabilityProblem(windows: Window[]): string | null {
  const sorted = [...windows].sort(
    (a, b) =>
      a.dayOfWeek - b.dayOfWeek ||
      minutesOf(a.startTime) - minutesOf(b.startTime),
  );
  for (let i = 0; i < sorted.length; i++) {
    const w = sorted[i];
    if (minutesOf(w.startTime) >= minutesOf(w.endTime))
      return 'Each time range must end after it starts';
    const prev = sorted[i - 1];
    if (
      prev?.dayOfWeek === w.dayOfWeek &&
      minutesOf(w.startTime) < minutesOf(prev.endTime)
    )
      return `${DAY_NAMES[w.dayOfWeek]} has overlapping time ranges`;
  }
  return null;
}

@Injectable()
export class BookingService {
  private readonly logger = new Logger(BookingService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly auth: AcademyAuthService,
  ) {}

  // ─── Public ──────────────────────────────────────────────────────────────

  async listTutors() {
    const tutors = await this.db.academyTutorProfile.findMany({
      where: { isActive: true },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        accountId: true,
        headline: true,
        bio: true,
        subjects: true,
        photoUrl: true,
      },
    });
    const names = await this.namesOf(tutors.map((t) => t.accountId));
    return tutors.map(({ accountId, ...t }) => ({
      ...t,
      name: names.get(accountId) ?? 'Tutor',
    }));
  }

  async getTutor(id: string) {
    const tutor = (await this.listTutors()).find((t) => t.id === id);
    if (!tutor) throw new NotFoundException('Tutor not found');
    return tutor;
  }

  async slots(tutorProfileId: string, minutes: number) {
    const tutor = await this.db.academyTutorProfile.findFirst({
      where: { id: tutorProfileId, isActive: true },
      include: { availability: true },
    });
    if (!tutor) throw new NotFoundException('Tutor not found');
    const now = new Date();
    const busy = await this.db.academyBooking.findMany({
      where: {
        tutorId: tutor.accountId,
        status: { in: LIVE },
        endsAt: { gt: now },
        startsAt: {
          lt: new Date(now.getTime() + (BOOKING_HORIZON_DAYS + 1) * DAY_MS),
        },
      },
      select: { startsAt: true, endsAt: true },
    });
    const off = await this.db.academyTutorTimeOff.findMany({
      where: { tutorId: tutor.id, endsAt: { gt: now } },
      select: { startsAt: true, endsAt: true },
    });
    return generateSlots(tutor.availability, [...busy, ...off], minutes, now);
  }

  // ─── Learner ─────────────────────────────────────────────────────────────

  async myCredits(learnerId: string) {
    const credits = await this.db.academySessionCredit.findMany({
      where: { learnerId },
      orderBy: { createdAt: 'asc' },
      select: { id: true, total: true, used: true, minutes: true },
    });
    return credits.map((c) => ({
      ...c,
      remaining: Math.max(c.total - c.used, 0),
    }));
  }

  async myBookings(learnerId: string) {
    const rows = await this.db.academyBooking.findMany({
      where: { learnerId },
      orderBy: { startsAt: 'desc' },
      take: 100,
    });
    const names = await this.namesOf(rows.map((r) => r.tutorId));
    const profiles = await this.db.academyTutorProfile.findMany({
      where: { accountId: { in: [...new Set(rows.map((r) => r.tutorId))] } },
      select: { id: true, accountId: true },
    });
    const profileOf = new Map(profiles.map((p) => [p.accountId, p.id]));
    return rows.map(({ tutorNotes: _private, ...b }) => ({
      ...b,
      tutorName: names.get(b.tutorId) ?? 'Tutor',
      // For the reschedule slot picker (public slots are per profile).
      tutorProfileId: profileOf.get(b.tutorId) ?? null,
    }));
  }

  async book(learnerId: string, tutorProfileId: string, startsAtIso: string) {
    const startsAt = new Date(startsAtIso);
    const credit = (await this.myCredits(learnerId)).find(
      (c) => c.remaining > 0,
    );
    if (!credit)
      throw new BadRequestException(
        'No class credits left — buy a class pack first',
      );

    const tutor = await this.db.academyTutorProfile.findFirst({
      where: { id: tutorProfileId, isActive: true },
    });
    if (!tutor) throw new NotFoundException('Tutor not found');
    const open = await this.slots(tutorProfileId, credit.minutes);
    if (!open.some((s) => s.getTime() === startsAt.getTime())) {
      throw new BadRequestException('That slot is no longer available');
    }
    return this.insertBooking(
      {
        tutorId: tutor.accountId,
        learnerId,
        creditId: credit.id,
        startsAt,
        endsAt: new Date(startsAt.getTime() + credit.minutes * 60_000),
        meetingLink: tutor.defaultMeetingLink,
      },
      {
        tutor: 'That slot was just booked',
        learner: 'You already have a class at that time',
      },
    );
  }

  /**
   * Claim one credit and create the booking in one transaction, re-checking that
   * neither the tutor nor the learner has an overlapping live class.
   */
  private async insertBooking(
    data: {
      tutorId: string;
      learnerId: string;
      creditId: string;
      startsAt: Date;
      endsAt: Date;
      meetingLink: string | null;
    },
    clashText: { tutor: string; learner: string },
  ) {
    try {
      return await this.db.$transaction(async (tx) => {
        const took = await tx.$executeRaw`
          UPDATE "AcademySessionCredit" SET "used" = "used" + 1
          WHERE "id" = ${data.creditId} AND "used" < "total"`;
        if (took === 0) throw new BadRequestException('No class credits left');
        // ponytail: overlap re-check + the partial unique index on (tutor, start) cover
        // same-start races; mixed-length overlapping races need an exclusion constraint.
        await this.assertFree(tx, data, clashText);
        return tx.academyBooking.create({ data });
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002')
        throw new BadRequestException(clashText.tutor);
      throw e;
    }
  }

  private async assertFree(
    tx: Prisma.TransactionClient,
    b: {
      tutorId: string;
      learnerId: string;
      startsAt: Date;
      endsAt: Date;
      exceptId?: string;
    },
    clashText: { tutor: string; learner: string },
  ) {
    const clash = await tx.academyBooking.findFirst({
      where: {
        ...(b.exceptId ? { id: { not: b.exceptId } } : {}),
        status: { in: LIVE },
        startsAt: { lt: b.endsAt },
        endsAt: { gt: b.startsAt },
        OR: [{ tutorId: b.tutorId }, { learnerId: b.learnerId }],
      },
      select: { tutorId: true },
    });
    if (clash)
      throw new BadRequestException(
        clash.tutorId === b.tutorId ? clashText.tutor : clashText.learner,
      );
  }

  /**
   * Learners get the credit back when cancelling ≥24h ahead; a tutor or admin
   * cancelling always returns it. Only an admin can cancel a class that already
   * started or ended (e.g. the tutor didn't turn up).
   */
  async cancel(
    actor: { id: string; as: 'learner' | 'tutor' | 'admin' },
    bookingId: string,
  ) {
    const b = await this.db.academyBooking.findUnique({
      where: { id: bookingId },
    });
    if (!b) throw new NotFoundException('Booking not found');
    if (actor.as === 'learner' && b.learnerId !== actor.id)
      throw new NotFoundException('Booking not found');
    if (actor.as === 'tutor' && b.tutorId !== actor.id)
      throw new NotFoundException('Booking not found');
    if (actor.as === 'admin') {
      if (b.status === 'CANCELLED')
        throw new BadRequestException('This class is already cancelled');
    } else {
      if (b.status !== 'CONFIRMED')
        throw new BadRequestException('Only upcoming classes can be cancelled');
      if (b.startsAt.getTime() <= Date.now())
        throw new BadRequestException('This class has already started');
    }

    const refund =
      actor.as !== 'learner' ||
      b.startsAt.getTime() - Date.now() >= FREE_CANCEL_MS;
    await this.db.$transaction(async (tx) => {
      const done = await tx.academyBooking.updateMany({
        where: { id: b.id, status: b.status },
        data: { status: 'CANCELLED', cancelledBy: actor.id },
      });
      if (done.count && refund) {
        await tx.$executeRaw`UPDATE "AcademySessionCredit" SET "used" = GREATEST("used" - 1, 0) WHERE "id" = ${b.creditId}`;
      }
    });
    return { ok: true, creditReturned: refund };
  }

  // ─── Tutor ───────────────────────────────────────────────────────────────

  /** Tutor endpoints need an admin-created, active profile. */
  async requireTutor(accountId: string) {
    const t = await this.db.academyTutorProfile.findUnique({
      where: { accountId },
      include: { availability: true },
    });
    if (!t || !t.isActive)
      throw new ForbiddenException('Not an active Academy tutor');
    return t;
  }

  async setAvailability(accountId: string, windows: AvailabilityWindowDto[]) {
    const tutor = await this.requireTutor(accountId);
    return this.saveAvailability(tutor.id, windows);
  }

  /** Replace a tutor's weekly hours (tutor or admin). `profileId` = AcademyTutorProfile.id. */
  async saveAvailability(profileId: string, windows: AvailabilityWindowDto[]) {
    const problem = availabilityProblem(windows);
    if (problem) throw new BadRequestException(problem);
    const tutor = await this.db.academyTutorProfile.findUnique({
      where: { id: profileId },
      select: { id: true },
    });
    if (!tutor) throw new NotFoundException('Tutor not found');
    await this.db.$transaction([
      this.db.academyTutorAvailability.deleteMany({
        where: { tutorId: profileId },
      }),
      this.db.academyTutorAvailability.createMany({
        data: windows.map(({ dayOfWeek, startTime, endTime }) => ({
          tutorId: profileId,
          dayOfWeek,
          startTime,
          endTime,
        })),
      }),
    ]);
    return this.db.academyTutorAvailability.findMany({
      where: { tutorId: profileId },
      orderBy: [{ dayOfWeek: 'asc' }, { startTime: 'asc' }],
    });
  }

  async updateOwnProfile(accountId: string, dto: TutorProfileDto) {
    const tutor = await this.requireTutor(accountId);
    const { isActive: _adminOnly, ...data } = dto;
    return this.db.academyTutorProfile.update({
      where: { id: tutor.id },
      data: blankToNull(data, 'defaultMeetingLink'),
    });
  }

  async tutorBookings(
    tutorId: string,
    scope: 'upcoming' | 'past' | 'all' = 'upcoming',
  ) {
    const now = new Date();
    const rows = await this.db.academyBooking.findMany({
      where: {
        tutorId,
        ...(scope === 'upcoming'
          ? { endsAt: { gte: now }, status: 'CONFIRMED' }
          : {}),
        ...(scope === 'past'
          ? { OR: [{ endsAt: { lt: now } }, { status: { not: 'CONFIRMED' } }] }
          : {}),
      },
      orderBy: { startsAt: scope === 'upcoming' ? 'asc' : 'desc' },
      take: 200,
    });
    return this.withLearners(rows);
  }

  async updateBooking(
    tutorId: string,
    bookingId: string,
    dto: UpdateBookingDto,
  ) {
    const b = await this.db.academyBooking.findUnique({
      where: { id: bookingId },
    });
    if (!b || b.tutorId !== tutorId)
      throw new NotFoundException('Booking not found');
    if (dto.status === 'CANCELLED')
      throw new BadRequestException('Use cancel to cancel a class');
    if (
      dto.status &&
      dto.status !== 'CONFIRMED' &&
      b.startsAt.getTime() > Date.now()
    ) {
      throw new BadRequestException(
        'A class can be marked done only after it starts',
      );
    }
    return this.db.academyBooking.update({
      where: { id: b.id },
      data: blankToNull(dto, 'meetingLink'),
    });
  }

  // ─── Admin ───────────────────────────────────────────────────────────────

  async adminTutors() {
    const tutors = await this.db.academyTutorProfile.findMany({
      orderBy: { createdAt: 'asc' },
      include: { availability: true },
    });
    const accounts = await this.db.academyAccount.findMany({
      where: { id: { in: tutors.map((t) => t.accountId) } },
      select: {
        id: true,
        email: true,
        fullName: true,
        phone: true,
        isActive: true,
      },
    });
    const byId = new Map(accounts.map((a) => [a.id, a]));
    const ratings = await this.db.academyBooking.groupBy({
      by: ['tutorId'],
      where: { rating: { not: null } },
      _avg: { rating: true },
      _count: { rating: true },
    });
    const ratingOf = new Map(ratings.map((r) => [r.tutorId, r]));
    return tutors.map((t) => ({
      ...t,
      account: byId.get(t.accountId) ?? null,
      avgRating: ratingOf.get(t.accountId)?._avg.rating ?? null,
      ratingCount: ratingOf.get(t.accountId)?._count.rating ?? 0,
    }));
  }

  /** New tutor = TUTOR account + profile. Returns a one-time password. */
  async createTutor(dto: CreateTutorDto) {
    const { fullName, email, phone, ...profile } = dto;
    const { account, tempPassword } = await this.auth.createAccount({
      email,
      fullName,
      phone,
      role: AcademyRole.TUTOR,
    });
    await this.db.academyTutorProfile.create({
      data: { accountId: account.id, ...profile },
    });
    return { accountId: account.id, email: account.email, tempPassword };
  }

  adminUpdateTutor(id: string, dto: TutorProfileDto) {
    return this.db.academyTutorProfile.update({
      where: { id },
      data: blankToNull(dto, 'defaultMeetingLink'),
    });
  }

  private static readonly ADMIN_CLASH = {
    tutor: 'The tutor already has a class at that time',
    learner: 'The learner already has a class at that time',
  };

  private async activeTutor(profileId: string) {
    const tutor = await this.db.academyTutorProfile.findUnique({
      where: { id: profileId },
    });
    if (!tutor) throw new NotFoundException('Tutor not found');
    if (!tutor.isActive)
      throw new BadRequestException(
        'This tutor is hidden. Turn them on before scheduling classes.',
      );
    return tutor;
  }

  private static futureStart(iso: string) {
    const at = new Date(iso);
    if (Number.isNaN(at.getTime()) || at.getTime() <= Date.now())
      throw new BadRequestException('Pick a time in the future');
    return at;
  }

  /**
   * Admin books a class for a learner at any future time (agreed by phone etc.).
   * Skips the tutor's weekly hours and the 12h lead; still needs a credit and no clash.
   */
  async adminSchedule(dto: {
    learnerId: string;
    tutorId: string;
    startsAt: string;
  }) {
    const startsAt = BookingService.futureStart(dto.startsAt);
    const tutor = await this.activeTutor(dto.tutorId);
    const learner = await this.db.academyAccount.findFirst({
      where: { id: dto.learnerId, role: AcademyRole.LEARNER },
      select: { id: true },
    });
    if (!learner) throw new NotFoundException('Learner not found');
    const credit = (await this.myCredits(learner.id)).find(
      (c) => c.remaining > 0,
    );
    if (!credit)
      throw new BadRequestException(
        'This learner has no class credits. Give credits or record a class pack payment first.',
      );
    return this.insertBooking(
      {
        tutorId: tutor.accountId,
        learnerId: learner.id,
        creditId: credit.id,
        startsAt,
        endsAt: new Date(startsAt.getTime() + credit.minutes * 60_000),
        meetingLink: tutor.defaultMeetingLink,
      },
      BookingService.ADMIN_CLASH,
    );
  }

  /** Admin: reschedule / reassign an upcoming class, record attendance, notes and summary. */
  async adminUpdate(id: string, dto: AdminBookingDto) {
    const b = await this.db.academyBooking.findUnique({ where: { id } });
    if (!b) throw new NotFoundException('Booking not found');
    const { startsAt: startsAtIso, tutorId: profileId, ...rest } = dto;
    const data: Prisma.AcademyBookingUpdateInput & { tutorId?: string } =
      blankToNull(rest, 'meetingLink');

    if (rest.status) {
      if (rest.status !== 'COMPLETED' && rest.status !== 'NO_SHOW')
        throw new BadRequestException(
          'Mark a class attended or no-show; use cancel to cancel it',
        );
      if (b.status === 'CANCELLED')
        throw new BadRequestException('This class was cancelled');
      if (b.startsAt.getTime() > Date.now())
        throw new BadRequestException(
          'A class can be marked done only after it starts',
        );
    }

    const moving = Boolean(startsAtIso || profileId);
    if (moving) {
      if (b.status !== 'CONFIRMED' || b.startsAt.getTime() <= Date.now())
        throw new BadRequestException('Only upcoming classes can be moved');
      const startsAt = startsAtIso
        ? BookingService.futureStart(startsAtIso)
        : b.startsAt;
      const endsAt = new Date(
        startsAt.getTime() + (b.endsAt.getTime() - b.startsAt.getTime()),
      );
      data.startsAt = startsAt;
      data.endsAt = endsAt;
      if (profileId) {
        const tutor = await this.activeTutor(profileId);
        if (tutor.accountId !== b.tutorId) {
          data.tutorId = tutor.accountId;
          // The old tutor's room means nothing to the new one.
          if (rest.meetingLink === undefined)
            data.meetingLink = tutor.defaultMeetingLink;
        }
      }
    }

    return this.saveBooking(
      b,
      data,
      moving
        ? {
            tutorId: data.tutorId ?? b.tutorId,
            startsAt: data.startsAt as Date,
            endsAt: data.endsAt as Date,
          }
        : null,
      BookingService.ADMIN_CLASH,
    );
  }

  /**
   * Update a booking; when it moves, re-check overlaps (ignoring itself) in the
   * same transaction. A same-start race on the unique index becomes a clash error.
   */
  private async saveBooking(
    b: { id: string; learnerId: string },
    data: Prisma.AcademyBookingUpdateInput & { tutorId?: string },
    move: { tutorId: string; startsAt: Date; endsAt: Date } | null,
    clashText: { tutor: string; learner: string },
  ) {
    try {
      return await this.db.$transaction(async (tx) => {
        if (move)
          await this.assertFree(
            tx,
            { ...move, learnerId: b.learnerId, exceptId: b.id },
            clashText,
          );
        return tx.academyBooking.update({ where: { id: b.id }, data });
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002')
        throw new BadRequestException(clashText.tutor);
      throw e;
    }
  }

  // ─── Tutor: reschedule + time off ────────────────────────────────────────

  /** A tutor moves their own upcoming class to any free future time outside their time off. */
  async tutorReschedule(
    tutorId: string,
    bookingId: string,
    startsAtIso: string,
  ) {
    const b = await this.db.academyBooking.findUnique({
      where: { id: bookingId },
    });
    if (!b || b.tutorId !== tutorId)
      throw new NotFoundException('Booking not found');
    if (b.status !== 'CONFIRMED' || b.startsAt.getTime() <= Date.now())
      throw new BadRequestException('Only upcoming classes can be moved');
    const tutor = await this.requireTutor(tutorId);
    const startsAt = BookingService.futureStart(startsAtIso);
    const endsAt = new Date(
      startsAt.getTime() + (b.endsAt.getTime() - b.startsAt.getTime()),
    );
    const off = await this.db.academyTutorTimeOff.findFirst({
      where: {
        tutorId: tutor.id,
        startsAt: { lt: endsAt },
        endsAt: { gt: startsAt },
      },
      select: { id: true },
    });
    if (off) throw new BadRequestException('That time is inside your time off');
    return this.saveBooking(
      b,
      { startsAt, endsAt },
      { tutorId, startsAt, endsAt },
      {
        tutor: 'You already have a class at that time',
        learner: 'The learner already has a class at that time',
      },
    );
  }

  // ─── Learner: reschedule + rate ──────────────────────────────────────────

  /**
   * A learner moves their own class to another open slot of the same tutor,
   * up to 24h before it starts (the free-cancel window). Keeps the length.
   */
  async learnerReschedule(
    learnerId: string,
    bookingId: string,
    startsAtIso: string,
  ) {
    const b = await this.db.academyBooking.findUnique({
      where: { id: bookingId },
    });
    if (!b || b.learnerId !== learnerId)
      throw new NotFoundException('Booking not found');
    if (b.status !== 'CONFIRMED')
      throw new BadRequestException('Only upcoming classes can be moved');
    if (b.startsAt.getTime() - Date.now() < FREE_CANCEL_MS)
      throw new BadRequestException(
        'Classes can be moved up to 24 hours before they start. Message the Academy team for help.',
      );
    const tutor = await this.db.academyTutorProfile.findFirst({
      where: { accountId: b.tutorId, isActive: true },
      select: { id: true },
    });
    if (!tutor)
      throw new BadRequestException(
        'This tutor is not taking classes right now',
      );
    const length = b.endsAt.getTime() - b.startsAt.getTime();
    const startsAt = new Date(startsAtIso);
    // ponytail: the class's own time counts as busy, so it can't move to an overlapping slot.
    const open = await this.slots(tutor.id, Math.round(length / 60_000));
    if (!open.some((s) => s.getTime() === startsAt.getTime()))
      throw new BadRequestException('That time is no longer available');
    const endsAt = new Date(startsAt.getTime() + length);
    const { tutorNotes: _private, ...moved } = await this.saveBooking(
      b,
      { startsAt, endsAt },
      { tutorId: b.tutorId, startsAt, endsAt },
      {
        tutor: 'That slot was just booked',
        learner: 'You already have a class at that time',
      },
    );
    return moved;
  }

  /** A learner rates their own attended class (1–5), up to 30 days after. Can be changed. */
  async rate(
    learnerId: string,
    bookingId: string,
    rating: number,
    feedback?: string,
  ) {
    if (!Number.isInteger(rating) || rating < 1 || rating > 5)
      throw new BadRequestException('Pick 1 to 5 stars');
    const b = await this.db.academyBooking.findUnique({
      where: { id: bookingId },
    });
    if (!b || b.learnerId !== learnerId)
      throw new NotFoundException('Booking not found');
    if (b.status !== 'COMPLETED')
      throw new BadRequestException(
        'You can rate a class once your tutor marks it attended',
      );
    if (Date.now() - b.endsAt.getTime() > RATE_WINDOW_MS)
      throw new BadRequestException('Classes can be rated up to 30 days after');
    return this.db.academyBooking.update({
      where: { id: b.id },
      data: { rating, feedback: feedback?.trim() || null, ratedAt: new Date() },
      select: { id: true, rating: true, feedback: true, ratedAt: true },
    });
  }

  /** Upcoming and current time off. `profileId` = AcademyTutorProfile.id. */
  listTimeOff(profileId: string) {
    return this.db.academyTutorTimeOff.findMany({
      where: { tutorId: profileId, endsAt: { gt: new Date() } },
      orderBy: { startsAt: 'asc' },
    });
  }

  /** Adds time off and returns the confirmed classes inside it (to move or cancel). */
  async addTimeOff(
    profileId: string,
    dto: { startsAt: string; endsAt: string; reason?: string },
  ) {
    const startsAt = new Date(dto.startsAt);
    const endsAt = new Date(dto.endsAt);
    const problem = timeOffProblem(startsAt, endsAt);
    if (problem) throw new BadRequestException(problem);
    const tutor = await this.db.academyTutorProfile.findUnique({
      where: { id: profileId },
      select: { id: true, accountId: true },
    });
    if (!tutor) throw new NotFoundException('Tutor not found');
    const timeOff = await this.db.academyTutorTimeOff.create({
      data: {
        tutorId: tutor.id,
        startsAt,
        endsAt,
        reason: dto.reason?.trim() || null,
      },
    });
    const clashes = await this.db.academyBooking.findMany({
      where: {
        tutorId: tutor.accountId,
        status: 'CONFIRMED',
        startsAt: { lt: endsAt },
        endsAt: { gt: startsAt },
      },
      orderBy: { startsAt: 'asc' },
    });
    return { timeOff, clashes: await this.withLearners(clashes) };
  }

  async deleteTimeOff(profileId: string, id: string) {
    const done = await this.db.academyTutorTimeOff.deleteMany({
      where: { id, tutorId: profileId },
    });
    if (!done.count) throw new NotFoundException('Time off not found');
    return { ok: true };
  }

  /** Admin list. Without from/learner/tutor it starts a week ago. */
  async adminBookings(
    q: {
      from?: string;
      to?: string;
      learnerId?: string;
      tutorId?: string;
    } = {},
  ) {
    const scoped = Boolean(q.learnerId || q.tutorId);
    const from = q.from
      ? new Date(q.from)
      : scoped
        ? undefined
        : new Date(Date.now() - 7 * DAY_MS);
    const rows = await this.db.academyBooking.findMany({
      where: {
        ...(q.learnerId ? { learnerId: q.learnerId } : {}),
        ...(q.tutorId ? { tutorId: q.tutorId } : {}),
        startsAt: {
          ...(from ? { gte: from } : {}),
          ...(q.to ? { lt: new Date(q.to) } : {}),
        },
      },
      orderBy: { startsAt: 'asc' },
      take: 500,
    });
    const [withLearners, tutors] = await Promise.all([
      this.withLearners(rows),
      this.namesOf(rows.map((r) => r.tutorId)),
    ]);
    return withLearners.map((b) => ({
      ...b,
      tutorName: tutors.get(b.tutorId) ?? 'Tutor',
    }));
  }

  /** Classes that ended without the tutor marking them get closed automatically. */
  @Cron('*/15 * * * *')
  async closeFinishedClasses() {
    try {
      await this.db.academyBooking.updateMany({
        where: {
          status: 'CONFIRMED',
          endsAt: { lt: new Date(Date.now() - 30 * 60_000) },
        },
        data: { status: 'COMPLETED' },
      });
    } catch (e) {
      this.logger.warn(`Academy booking cleanup failed: ${String(e)}`);
    }
  }

  // ─── helpers ─────────────────────────────────────────────────────────────

  private async namesOf(accountIds: string[]) {
    const accounts = await this.db.academyAccount.findMany({
      where: { id: { in: [...new Set(accountIds)] } },
      select: { id: true, fullName: true },
    });
    return new Map(accounts.map((a) => [a.id, a.fullName]));
  }

  private async withLearners<T extends { learnerId: string }>(rows: T[]) {
    const learners = await this.db.academyAccount.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.learnerId))] } },
      select: { id: true, fullName: true, phone: true, parentName: true },
    });
    const byId = new Map(learners.map((l) => [l.id, l]));
    return rows.map((r) => ({ ...r, learner: byId.get(r.learnerId) ?? null }));
  }
}
