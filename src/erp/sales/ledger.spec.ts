import { ageBucket, autoAllocate } from './ledger';

describe('ledger helpers', () => {
  const today = new Date('2026-11-19T15:00:00Z');
  const d = (s: string) => new Date(`${s}T00:00:00Z`);

  it('ages by whole days past due', () => {
    expect(ageBucket(d('2026-11-19'), today)).toBe('notDue');
    expect(ageBucket(d('2026-12-01'), today)).toBe('notDue');
    expect(ageBucket(d('2026-11-18'), today)).toBe('d0_30');
    expect(ageBucket(d('2026-10-20'), today)).toBe('d0_30'); // 30 days
    expect(ageBucket(d('2026-10-19'), today)).toBe('d31_60');
    expect(ageBucket(d('2026-08-21'), today)).toBe('d61_90'); // 90 days
    expect(ageBucket(d('2026-08-20'), today)).toBe('d90plus');
  });

  it('auto-allocates oldest due first and never over-settles', () => {
    const open = [
      { id: 'new', due: d('2026-11-30'), balance: 50000 },
      { id: 'old', due: d('2026-09-01'), balance: 30000 },
      { id: 'paid', due: d('2026-08-01'), balance: 0 },
    ];
    expect(autoAllocate(60000, open)).toEqual([
      { invoiceId: 'old', amount: 30000 },
      { invoiceId: 'new', amount: 30000 },
    ]);
    expect(autoAllocate(100000, open).reduce((s, a) => s + a.amount, 0)).toBe(
      80000,
    );
    expect(autoAllocate(0, open)).toEqual([]);
  });
});
