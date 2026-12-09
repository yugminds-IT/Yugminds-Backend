/**
 * Moving-average unit cost after receiving `qty` at `unitCost` (all money in
 * paise). Stock already on hand keeps its value; zero/negative on-hand (or a
 * first receipt) just takes the new cost.
 */
export function movingAverage(
  onHand: number,
  oldCost: number,
  qty: number,
  unitCost: number,
): number {
  if (qty <= 0) return oldCost;
  if (onHand <= 0) return unitCost;
  return Math.round((onHand * oldCost + qty * unitCost) / (onHand + qty));
}

/** Split a bill's GST: same state → CGST + SGST (odd paisa to CGST), else IGST. Paise. */
export function splitTax(tax: number, intra: boolean) {
  if (!intra) return { cgst: 0, sgst: 0, igst: tax };
  const sgst = Math.floor(tax / 2);
  return { cgst: tax - sgst, sgst, igst: 0 };
}
