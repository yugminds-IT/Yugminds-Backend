import { amountInWords, computeGst, rupees, stateCodeFor, toInt } from './gst';

describe('GST maths', () => {
  it('parses decimals without float drift', () => {
    expect(toInt('0.1')).toBe(10);
    expect(toInt('2450.555')).toBe(245056);
    expect(toInt(18)).toBe(1800);
    expect(toInt('0.25')).toBe(25);
    expect(() => toInt('abc')).toThrow();
  });

  it('splits intra-state tax into equal CGST + SGST', () => {
    const r = computeGst([{ qty: 10, unitPrice: '3999', gstRate: 18 }], true);
    expect(r.taxable).toBe(3999000);
    expect(r.cgst).toBe(359910);
    expect(r.sgst).toBe(359910);
    expect(r.igst).toBe(0);
    expect(r.total).toBe(4718800); // 47,188.20 → 47,188
    expect(r.roundOff).toBe(-20);
  });

  it('charges IGST inter-state with the same total', () => {
    const r = computeGst([{ qty: 10, unitPrice: '3999', gstRate: 18 }], false);
    expect([r.cgst, r.sgst, r.igst]).toEqual([0, 0, 719820]);
    expect(r.total).toBe(4718800);
  });

  it('handles discounts, mixed rates and rounds the total to the rupee', () => {
    const r = computeGst(
      [
        { qty: 3, unitPrice: '199.99', discountPct: '10', gstRate: 18 }, // 539.973 → 539.97
        { qty: '1.5', unitPrice: '1000', gstRate: 0 }, // service hours, exempt
        { qty: 1, unitPrice: '0.01', gstRate: '0.25' },
      ],
      true,
    );
    expect(r.lines.map((l) => l.taxable)).toEqual([53997, 150000, 1]);
    expect(r.lines[0].cgst).toBe(4860); // 539.97 × 9% = 48.5973
    expect(r.taxable + r.cgst + r.sgst + r.igst + r.roundOff).toBe(r.total);
    expect(r.total % 100).toBe(0);
    expect(r.total).toBe(213700); // 2137.18 → 2137
    expect(rupees(r.roundOff)).toBe('-0.18');
  });

  it('rejects bad lines', () => {
    expect(() =>
      computeGst(
        [{ qty: 1, unitPrice: 1, discountPct: 101, gstRate: 18 }],
        true,
      ),
    ).toThrow();
    expect(() =>
      computeGst([{ qty: -1, unitPrice: 1, gstRate: 18 }], true),
    ).toThrow();
  });

  it('writes amounts in Indian words', () => {
    expect(amountInWords(4718820)).toBe(
      'Rupees Forty Seven Thousand One Hundred Eighty Eight and Twenty Paise Only',
    );
    expect(amountInWords(1234567800)).toBe(
      'Rupees One Crore Twenty Three Lakh Forty Five Thousand Six Hundred Seventy Eight Only',
    );
    expect(amountInWords(0)).toBe('Rupees Zero Only');
  });

  it('maps state names to GST codes', () => {
    expect(stateCodeFor('Telangana')).toBe('36');
    expect(stateCodeFor(' tamil nadu ')).toBe('33');
    expect(stateCodeFor('Orissa')).toBe('21');
    expect(stateCodeFor('Narnia')).toBeNull();
  });
});
