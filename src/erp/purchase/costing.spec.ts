import { movingAverage, splitTax } from './costing';

describe('purchase costing', () => {
  it('blends new receipts into the average cost', () => {
    expect(movingAverage(10, 10000, 10, 20000)).toBe(15000);
    expect(movingAverage(3, 10000, 1, 10001)).toBe(10000); // 40001/4 rounds
    expect(movingAverage(0, 10000, 5, 12000)).toBe(12000);
    expect(movingAverage(-2, 10000, 5, 12000)).toBe(12000);
    expect(movingAverage(5, 10000, 0, 99999)).toBe(10000);
  });

  it('splits bill GST by place of supply', () => {
    expect(splitTax(1801, true)).toEqual({ cgst: 901, sgst: 900, igst: 0 });
    expect(splitTax(1800, false)).toEqual({ cgst: 0, sgst: 0, igst: 1800 });
  });
});
