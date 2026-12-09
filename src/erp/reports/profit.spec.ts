import { daysCovered, prorate, splitCost, teacherShares } from './profit';

describe('profitability maths', () => {
  const d = (s: string) => new Date(`${s}T00:00:00Z`);

  it('prorates a monthly cost by days', () => {
    expect(prorate(3_000_000, 365)).toBe(36_000_000);
    expect(prorate(3_000_000, 30)).toBe(2_958_904);
    expect(prorate(3_000_000, 0)).toBe(0);
  });

  it('counts covered days, honouring a later joining date', () => {
    expect(daysCovered(d('2026-04-01'), d('2027-03-31'))).toBe(365);
    expect(daysCovered(d('2026-04-01'), d('2026-04-30'), d('2026-04-21'))).toBe(
      10,
    );
    expect(daysCovered(d('2026-04-01'), d('2026-04-30'), d('2026-05-01'))).toBe(
      0,
    );
  });

  it('splits LMS teachers by working days and keeps rupees whole', () => {
    const shares = teacherShares([
      { erpSchoolId: 'a', workingDays: 3 },
      { erpSchoolId: 'b', workingDays: 2 },
      { erpSchoolId: 'a', workingDays: 1 }, // same ERP school twice
    ]);
    expect(shares.get('a')).toBeCloseTo(4 / 6);
    const r = splitCost(100, shares);
    expect(r.bySchool.get('a')! + r.bySchool.get('b')! + r.overhead).toBe(100);
    expect(r.overhead).toBe(0);
    expect(teacherShares([]).size).toBe(0);
  });

  it('leaves unallocated percentage as overhead', () => {
    const r = splitCost(
      10_000,
      new Map([
        ['a', 0.6],
        ['b', 0.25],
      ]),
    );
    expect(r.bySchool.get('a')).toBe(6_000);
    expect(r.bySchool.get('b')).toBe(2_500);
    expect(r.overhead).toBe(1_500);
  });

  it('never splits out more than the total, even with rounding', () => {
    const r = splitCost(
      1,
      new Map([
        ['a', 0.5],
        ['b', 0.5],
      ]),
    );
    expect(r.bySchool.get('a')! + r.bySchool.get('b')! + r.overhead).toBe(1);
    expect(r.overhead).toBeGreaterThanOrEqual(0);
  });
});
