/**
 * Staff-cost maths for school profitability (all money in paise).
 * A monthly cost is prorated by calendar days (12 months = 365 days) and then
 * split across schools by share; whatever isn't assigned is company overhead.
 */
export function prorate(monthlyPaise: number, days: number): number {
  return days > 0 ? Math.round((monthlyPaise * days * 12) / 365) : 0;
}

/** LMS teacher: share of each school = its working days / all their working days. */
export function teacherShares(
  assignments: { erpSchoolId: string; workingDays: number }[],
): Map<string, number> {
  const total = assignments.reduce((s, a) => s + a.workingDays, 0);
  const m = new Map<string, number>();
  if (!total) return m;
  for (const a of assignments)
    m.set(a.erpSchoolId, (m.get(a.erpSchoolId) ?? 0) + a.workingDays / total);
  return m;
}

/** Split a cost by fractional shares (≤ 1 in total). Rounding never creates or loses money. */
export function splitCost(
  total: number,
  shares: Map<string, number>,
): { bySchool: Map<string, number>; overhead: number } {
  const bySchool = new Map<string, number>();
  let used = 0;
  for (const [id, f] of shares) {
    const v = Math.round(total * Math.min(Math.max(f, 0), 1));
    bySchool.set(id, v);
    used += v;
  }
  if (used > total) {
    // Rounding overshoot (shares summing to 1): take it back from the largest share.
    const [big] = [...bySchool].sort((a, b) => b[1] - a[1]);
    bySchool.set(big[0], big[1] - (used - total));
    used = total;
  }
  return { bySchool, overhead: total - used };
}

/** Whole days of [from, to] (inclusive, UTC dates) that fall on or after `start`. */
export function daysCovered(from: Date, to: Date, start?: Date | null): number {
  const lo = start && start > from ? start : from;
  return lo > to
    ? 0
    : Math.floor((to.getTime() - lo.getTime()) / 86_400_000) + 1;
}
