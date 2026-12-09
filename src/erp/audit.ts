import { Prisma } from '@prisma/client';
import type { ErpActor } from './access/erp.guard';

export type Tx = Prisma.TransactionClient;

/** JSON-safe snapshot (Decimal → string, Date → ISO) for audit payloads. */
const snap = (v: unknown) =>
  v === undefined ? undefined : JSON.parse(JSON.stringify(v));

/**
 * Write one ERP audit event. Always call with the same `tx` as the change it
 * records, so the history can never disagree with the data.
 */
export function erpAudit(
  tx: Tx,
  actor: Pick<ErpActor, 'lmsUserId' | 'email'> | null,
  e: {
    entity: string;
    entityId: string;
    action: string;
    before?: unknown;
    after?: unknown;
    reason?: string | null;
  },
) {
  return tx.erpAuditEvent.create({
    data: {
      entity: e.entity,
      entityId: e.entityId,
      action: e.action,
      reason: e.reason ?? null,
      payload: { before: snap(e.before), after: snap(e.after) },
      actorLmsUserId: actor?.lmsUserId ?? null,
      actorEmail: actor?.email ?? null,
    },
  });
}

/** Indian financial year label for a date: Apr 2026 – Mar 2027 → "2026-27". */
export function financialYear(d: Date): string {
  // IST so a 31 Mar 23:00 IST document isn't filed in the next year.
  const ist = new Date(d.getTime() + 330 * 60_000);
  const y =
    ist.getUTCMonth() >= 3 ? ist.getUTCFullYear() : ist.getUTCFullYear() - 1;
  return `${y}-${String((y + 1) % 100).padStart(2, '0')}`;
}

/** Next number in a series, e.g. nextDocNumber(tx, 'INV') → "INV/2026-27/0001". Atomic per row. */
export async function nextDocNumber(tx: Tx, series: string, at = new Date()) {
  const key = `${series}/${financialYear(at)}`;
  const c = await tx.erpCounter.upsert({
    where: { key },
    create: { key, value: 1 },
    update: { value: { increment: 1 } },
  });
  return `${key}/${String(c.value).padStart(4, '0')}`;
}
