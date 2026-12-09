import { HelpService } from './help.service';

describe('HelpService', () => {
  const build = (
    ticket: unknown = { id: 'h1', learnerId: 'l1', status: 'OPEN' },
  ) => {
    const tx = {
      academyHelpMessage: {
        create: jest.fn().mockImplementation(({ data }) => data),
      },
      academyHelpTicket: {
        update: jest.fn().mockImplementation(({ data }) => data),
      },
    };
    const db = {
      academyHelpTicket: {
        findUnique: jest.fn().mockResolvedValue(ticket),
        create: jest.fn().mockImplementation(({ data }) => data),
      },
      $transaction: (fn: (t: typeof tx) => unknown) => fn(tx),
    };
    return { service: new HelpService(db as never), tx, db };
  };

  it("a learner can't see or answer another learner's request", async () => {
    await expect(
      build().service.reply('h1', { id: 'l2', team: false }, 'Hi'),
    ).rejects.toThrow(/not found/i);
  });

  it('a team reply marks it answered; the learner replying reopens it', async () => {
    const team = build();
    await team.service.reply('h1', { id: 'a1', team: true }, 'Fixed');
    expect(team.tx.academyHelpTicket.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: 'ANSWERED' } }),
    );
    const closed = build({ id: 'h1', learnerId: 'l1', status: 'CLOSED' });
    await closed.service.reply('h1', { id: 'l1', team: false }, 'Still broken');
    expect(closed.tx.academyHelpTicket.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: 'OPEN' } }),
    );
  });

  it('refuses empty messages', async () => {
    await expect(
      build().service.reply('h1', { id: 'l1', team: false }, '   '),
    ).rejects.toThrow(/write a message/i);
    await expect(
      build().service.open('l1', { topic: 'OTHER', subject: 'Hi', body: ' ' }),
    ).rejects.toThrow(/write a message/i);
  });
});
