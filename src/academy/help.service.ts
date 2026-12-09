import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DatabaseService } from '../database/database.service';

export const HELP_TOPICS = [
  'BILLING',
  'CLASSES',
  'TECHNICAL',
  'OTHER',
] as const;
type Author = { id: string; team: boolean };

/**
 * Learner ↔ Academy team help requests. Status: OPEN (waiting on the team),
 * ANSWERED (team replied), CLOSED (team closed it; a learner reply reopens it).
 */
@Injectable()
export class HelpService {
  constructor(private readonly db: DatabaseService) {}

  async open(
    learnerId: string,
    dto: { topic: string; subject: string; body: string },
  ) {
    const body = dto.body.trim();
    if (!body) throw new BadRequestException('Write a message first');
    return this.db.academyHelpTicket.create({
      data: {
        learnerId,
        topic: dto.topic,
        subject: dto.subject.trim(),
        messages: { create: { authorId: learnerId, fromTeam: false, body } },
      },
      include: { messages: true },
    });
  }

  mine(learnerId: string) {
    return this.db.academyHelpTicket.findMany({
      where: { learnerId },
      orderBy: { updatedAt: 'desc' },
      include: { messages: { orderBy: { createdAt: 'asc' } } },
      take: 50,
    });
  }

  async list(status?: string) {
    const rows = await this.db.academyHelpTicket.findMany({
      where: status ? { status } : {},
      orderBy: { updatedAt: status === 'OPEN' ? 'asc' : 'desc' },
      include: { messages: { orderBy: { createdAt: 'asc' } } },
      take: 200,
    });
    const learners = await this.db.academyAccount.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.learnerId))] } },
      select: { id: true, fullName: true, email: true, phone: true },
    });
    const byId = new Map(learners.map((l) => [l.id, l]));
    return rows.map((r) => ({ ...r, learner: byId.get(r.learnerId) ?? null }));
  }

  /** A learner may only reply to their own request; the team to any. */
  async reply(ticketId: string, author: Author, text: string) {
    const body = text.trim();
    if (!body) throw new BadRequestException('Write a message first');
    const t = await this.db.academyHelpTicket.findUnique({
      where: { id: ticketId },
    });
    if (!t || (!author.team && t.learnerId !== author.id))
      throw new NotFoundException('Request not found');
    return this.db.$transaction(async (tx) => {
      const message = await tx.academyHelpMessage.create({
        data: { ticketId, authorId: author.id, fromTeam: author.team, body },
      });
      await tx.academyHelpTicket.update({
        where: { id: ticketId },
        data: { status: author.team ? 'ANSWERED' : 'OPEN' },
      });
      return message;
    });
  }

  async close(ticketId: string) {
    const done = await this.db.academyHelpTicket.updateMany({
      where: { id: ticketId },
      data: { status: 'CLOSED' },
    });
    if (!done.count) throw new NotFoundException('Request not found');
    return { ok: true };
  }
}
