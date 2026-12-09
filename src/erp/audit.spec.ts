import { financialYear, nextDocNumber } from './audit';

describe('financialYear / nextDocNumber', () => {
  it('rolls over on 1 April IST', () => {
    expect(financialYear(new Date('2026-03-31T18:00:00Z'))).toBe('2025-26'); // 23:30 IST 31 Mar
    expect(financialYear(new Date('2026-03-31T18:31:00Z'))).toBe('2026-27'); // 00:01 IST 1 Apr
    expect(financialYear(new Date('2099-12-01T00:00:00Z'))).toBe('2099-00');
  });

  it('formats numbers per series and year', async () => {
    const tx: any = {
      erpCounter: { upsert: jest.fn(async () => ({ value: 7 })) },
    };
    await expect(
      nextDocNumber(tx, 'INV', new Date('2026-11-19T00:00:00Z')),
    ).resolves.toBe('INV/2026-27/0007');
    expect(tx.erpCounter.upsert.mock.calls[0][0].where).toEqual({
      key: 'INV/2026-27',
    });
  });
});
