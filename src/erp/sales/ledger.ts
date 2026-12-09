import { ErpDocKind, ErpDocStatus } from '@prisma/client';
import type { Tx } from '../audit';
import { toInt } from '../finance/gst';

export interface InvoiceBalance {
  total: number; // paise
  paid: number; // allocations incl. TDS, net of reversals
  credited: number; // issued credit notes
  balance: number;
}

/** What is still owed on each invoice (paise). Missing ids → not present in the map. */
export async function invoiceBalances(
  tx: Tx,
  invoiceIds: string[],
): Promise<Map<string, InvoiceBalance>> {
  if (!invoiceIds.length) return new Map();
  const [docs, paid, credited] = await Promise.all([
    tx.erpSalesDoc.findMany({
      where: { id: { in: invoiceIds } },
      select: { id: true, total: true },
    }),
    tx.erpPaymentAllocation.groupBy({
      by: ['invoiceId'],
      where: { invoiceId: { in: invoiceIds } },
      _sum: { amount: true },
    }),
    tx.erpSalesDoc.groupBy({
      by: ['sourceDocId'],
      where: {
        sourceDocId: { in: invoiceIds },
        kind: ErpDocKind.CREDIT_NOTE,
        status: ErpDocStatus.ISSUED,
      },
      _sum: { total: true },
    }),
  ]);
  const m = new Map<string, InvoiceBalance>();
  for (const d of docs) {
    const p = paid.find((x) => x.invoiceId === d.id)?._sum.amount;
    const c = credited.find((x) => x.sourceDocId === d.id)?._sum.total;
    const b = {
      total: toInt(d.total.toString()),
      paid: p ? toInt(p.toString()) : 0,
      credited: c ? toInt(c.toString()) : 0,
      balance: 0,
    };
    b.balance = b.total - b.paid - b.credited;
    m.set(d.id, b);
  }
  return m;
}

export const AGE_BUCKETS = [
  'notDue',
  'd0_30',
  'd31_60',
  'd61_90',
  'd90plus',
] as const;
export type AgeBucket = (typeof AGE_BUCKETS)[number];

/** Which ageing bucket an unpaid amount falls in, by days past its due date. */
export function ageBucket(due: Date, today: Date): AgeBucket {
  const days = Math.floor(
    (Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()) -
      Date.UTC(due.getUTCFullYear(), due.getUTCMonth(), due.getUTCDate())) /
      86_400_000,
  );
  if (days <= 0) return 'notDue';
  if (days <= 30) return 'd0_30';
  if (days <= 60) return 'd31_60';
  if (days <= 90) return 'd61_90';
  return 'd90plus';
}

/** Split a payment's unallocated amount over open invoices, oldest due first. */
export function autoAllocate(
  available: number,
  open: { id: string; due: Date; balance: number }[],
): { invoiceId: string; amount: number }[] {
  const out: { invoiceId: string; amount: number }[] = [];
  let left = available;
  for (const inv of [...open].sort((a, b) => +a.due - +b.due)) {
    if (left <= 0) break;
    if (inv.balance <= 0) continue;
    const amt = Math.min(left, inv.balance);
    out.push({ invoiceId: inv.id, amount: amt });
    left -= amt;
  }
  return out;
}
