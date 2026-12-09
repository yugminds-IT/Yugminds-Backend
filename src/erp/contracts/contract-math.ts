import { toInt } from '../finance/gst';

/** Contract value before GST, in paise: (agreed × rate) + Σ(revision delta × revision rate). */
export function contractTotal(
  agreed: number,
  rate: string,
  revisions: { deltaStudents: number; ratePerStudent: string }[] = [],
): number {
  return (
    agreed * toInt(rate) +
    revisions.reduce((s, r) => s + r.deltaStudents * toInt(r.ratePerStudent), 0)
  );
}

/**
 * Take `amount` paise off unbilled instalments, latest first.
 * Returns the new amounts, or null if unbilled instalments can't absorb it.
 */
export function shrinkUnbilled(
  list: { id: string; amount: number; billed: boolean }[],
  amount: number,
): Map<string, number> | null {
  const out = new Map<string, number>();
  let left = amount;
  for (const i of [...list].reverse()) {
    if (left <= 0) break;
    if (i.billed) continue;
    const cut = Math.min(i.amount - 1, left); // keep ≥ ₹0.01 (amount > 0 constraint)
    if (cut <= 0) continue;
    out.set(i.id, i.amount - cut);
    left -= cut;
  }
  return left > 0 ? null : out;
}
