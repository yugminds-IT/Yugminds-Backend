import { contractTotal, shrinkUnbilled } from './contract-math';

describe('contract maths', () => {
  it('totals agreed students plus revisions (paise)', () => {
    expect(contractTotal(100, '1500.00')).toBe(15_000_000);
    expect(
      contractTotal(100, '1500', [
        { deltaStudents: 40, ratePerStudent: '1500' },
        { deltaStudents: -10, ratePerStudent: '1500' },
      ]),
    ).toBe(19_500_000);
  });

  it('shrinks latest unbilled instalments first, never billed ones', () => {
    const l = [
      { id: 'a', amount: 1000, billed: true },
      { id: 'b', amount: 500, billed: false },
      { id: 'c', amount: 300, billed: false },
    ];
    const m = shrinkUnbilled(l, 400)!;
    expect(m.get('c')).toBe(1);
    expect(m.get('b')).toBe(500 - 101);
    expect(shrinkUnbilled(l, 5000)).toBeNull();
  });
});
