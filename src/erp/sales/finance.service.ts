import { Injectable, NotFoundException } from '@nestjs/common';
import { ErpDocKind as K, ErpDocStatus as S } from '@prisma/client';
import { DatabaseService } from '../../database/database.service';
import { rupees, toInt } from '../finance/gst';
import { AGE_BUCKETS, AgeBucket, ageBucket, invoiceBalances } from './ledger';

const d = (iso: string) => new Date(`${iso.slice(0, 10)}T00:00:00Z`);
const P = (v: { toString(): string } | null | undefined) =>
  v ? toInt(v.toString()) : 0;

@Injectable()
export class FinanceService {
  constructor(private readonly db: DatabaseService) {}

  /** Every school's receivable: open invoices aged by due date, minus unallocated money. */
  async outstanding(today = new Date()) {
    const invoices = await this.db.erpSalesDoc.findMany({
      where: { kind: K.INVOICE, status: S.ISSUED },
      select: {
        id: true,
        number: true,
        erpSchoolId: true,
        issueDate: true,
        dueDate: true,
      },
    });
    const bal = await invoiceBalances(
      this.db,
      invoices.map((i) => i.id),
    );
    const payments = await this.db.erpPayment.findMany({
      select: {
        erpSchoolId: true,
        amount: true,
        tds: true,
        allocations: { select: { amount: true } },
      },
    });
    const schools = await this.db.erpSchool.findMany({
      select: { id: true, name: true },
    });

    type Row = {
      erpSchoolId: string;
      name: string;
      outstanding: number;
      overdue: number;
      unallocated: number;
      openInvoices: number;
    } & Record<AgeBucket, number>;
    const rows = new Map<string, Row>();
    const row = (id: string) => {
      if (!rows.has(id)) {
        const r = {
          erpSchoolId: id,
          name: schools.find((s) => s.id === id)?.name ?? '?',
          outstanding: 0,
          overdue: 0,
          unallocated: 0,
          openInvoices: 0,
        } as Row;
        AGE_BUCKETS.forEach((b) => (r[b] = 0));
        rows.set(id, r);
      }
      return rows.get(id)!;
    };
    for (const inv of invoices) {
      const b = bal.get(inv.id)!.balance;
      if (b === 0) continue;
      const r = row(inv.erpSchoolId);
      const bucket = ageBucket(inv.dueDate ?? inv.issueDate, today);
      r[bucket] += b;
      r.outstanding += b;
      r.openInvoices += 1;
      if (bucket !== 'notDue') r.overdue += b;
    }
    for (const p of payments) {
      const un =
        P(p.amount) +
        P(p.tds) -
        p.allocations.reduce((s, a) => s + P(a.amount), 0);
      if (un !== 0) row(p.erpSchoolId).unallocated += un;
    }
    const list = [...rows.values()].sort(
      (a, b) => b.outstanding - a.outstanding,
    );
    const sum = (k: keyof Row) =>
      list.reduce((s, r) => s + (r[k] as number), 0);
    const money = (r: Row) => ({
      ...r,
      ...Object.fromEntries(
        (
          ['outstanding', 'overdue', 'unallocated', ...AGE_BUCKETS] as const
        ).map((k) => [k, rupees(r[k])]),
      ),
    });
    return {
      schools: list.map(money),
      totals: Object.fromEntries(
        (
          ['outstanding', 'overdue', 'unallocated', ...AGE_BUCKETS] as const
        ).map((k) => [k, rupees(sum(k))]),
      ),
    };
  }

  /** Chronological account of one school: invoices debit, credit notes and payments credit. */
  async statement(erpSchoolId: string, from?: string, to?: string) {
    const school = await this.db.erpSchool.findUnique({
      where: { id: erpSchoolId },
    });
    if (!school) throw new NotFoundException('School not found');
    const [docs, payments] = await Promise.all([
      this.db.erpSalesDoc.findMany({
        where: {
          erpSchoolId,
          kind: { in: [K.INVOICE, K.CREDIT_NOTE] },
          status: S.ISSUED,
        },
        select: {
          id: true,
          kind: true,
          number: true,
          issueDate: true,
          dueDate: true,
          total: true,
        },
      }),
      this.db.erpPayment.findMany({
        where: { erpSchoolId },
        select: {
          id: true,
          number: true,
          receivedOn: true,
          amount: true,
          tds: true,
          mode: true,
          reference: true,
          reversesId: true,
        },
      }),
    ]);
    type E = {
      date: Date;
      kind: string;
      id: string;
      number: string;
      detail: string;
      debit: number;
      credit: number;
    };
    const all: E[] = [
      ...docs.map((x) => ({
        date: x.issueDate,
        kind: x.kind === K.INVOICE ? 'invoice' : 'credit-note',
        id: x.id,
        number: x.number ?? '',
        detail:
          x.kind === K.INVOICE && x.dueDate
            ? `Due ${x.dueDate.toISOString().slice(0, 10)}`
            : '',
        debit: x.kind === K.INVOICE ? P(x.total) : 0,
        credit: x.kind === K.CREDIT_NOTE ? P(x.total) : 0,
      })),
      ...payments.flatMap((p) => {
        const out: E[] = [
          {
            date: p.receivedOn,
            kind: p.reversesId ? 'payment-reversal' : 'payment',
            id: p.id,
            number: p.number,
            detail: [p.mode, p.reference].filter(Boolean).join(' '),
            debit: 0,
            credit: P(p.amount),
          },
        ];
        if (P(p.tds))
          out.push({
            date: p.receivedOn,
            kind: 'tds',
            id: p.id,
            number: p.number,
            detail: 'TDS deducted',
            debit: 0,
            credit: P(p.tds),
          });
        return out;
      }),
    ].sort((a, b) => +a.date - +b.date || a.number.localeCompare(b.number));

    const lo = from ? d(from) : null;
    const hi = to ? d(to) : null;
    let running = 0;
    let opening = 0;
    const entries: (E & { balance: number })[] = [];
    for (const e of all) {
      if (hi && e.date > hi) break;
      running += e.debit - e.credit;
      if (lo && e.date < lo) opening = running;
      else entries.push({ ...e, balance: running });
    }
    return {
      school: {
        id: school.id,
        name: school.name,
        gstin: school.gstin,
        billingName: school.billingName,
      },
      from: from ?? null,
      to: to ?? null,
      opening: rupees(opening),
      closing: rupees(running),
      entries: entries.map((e) => ({
        ...e,
        date: e.date.toISOString().slice(0, 10),
        debit: rupees(e.debit),
        credit: rupees(e.credit),
        balance: rupees(e.balance),
      })),
    };
  }

  /**
   * GSTR-1 style summary for a period: issued invoices minus credit notes,
   * by rate, B2B (buyer has a GSTIN) per document, B2C by place of supply,
   * and the HSN summary. Cancelled invoices are excluded.
   */
  async gst(from: string, to: string) {
    const docs = await this.db.erpSalesDoc.findMany({
      where: {
        kind: { in: [K.INVOICE, K.CREDIT_NOTE] },
        status: S.ISSUED,
        issueDate: { gte: d(from), lte: d(to) },
      },
      include: { lines: true, sourceDoc: { select: { number: true } } },
      orderBy: [{ issueDate: 'asc' }, { number: 'asc' }],
    });
    const sign = (k: K) => (k === K.CREDIT_NOTE ? -1 : 1);
    type T = { taxable: number; cgst: number; sgst: number; igst: number };
    const add = (
      m: Map<string, T & Record<string, unknown>>,
      key: string,
      seed: Record<string, unknown>,
      s: number,
      l: T,
    ) => {
      const r = m.get(key) ?? {
        ...seed,
        taxable: 0,
        cgst: 0,
        sgst: 0,
        igst: 0,
      };
      r.taxable += s * l.taxable;
      r.cgst += s * l.cgst;
      r.sgst += s * l.sgst;
      r.igst += s * l.igst;
      m.set(key, r);
      return r;
    };
    const byRate = new Map<string, T & Record<string, unknown>>();
    const b2c = new Map<string, T & Record<string, unknown>>();
    const hsn = new Map<string, T & Record<string, unknown>>();
    const b2b: Record<string, unknown>[] = [];
    for (const doc of docs) {
      const s = sign(doc.kind);
      for (const l of doc.lines) {
        const t = {
          taxable: P(l.taxable),
          cgst: P(l.cgst),
          sgst: P(l.sgst),
          igst: P(l.igst),
        };
        const rate = l.gstRate.toString();
        add(byRate, rate, { rate }, s, t);
        if (!doc.buyerGstin)
          add(
            b2c,
            `${doc.placeOfSupply}|${rate}`,
            { placeOfSupply: doc.placeOfSupply, rate },
            s,
            t,
          );
        const h = add(
          hsn,
          `${l.hsnSac ?? '-'}|${rate}`,
          { hsnSac: l.hsnSac ?? '', rate, unit: l.unit, qty: 0 },
          s,
          t,
        );
        h.qty = (h.qty as number) + s * P(l.qty);
      }
      if (doc.buyerGstin)
        b2b.push({
          type: doc.kind === K.INVOICE ? 'Invoice' : 'Credit note',
          number: doc.number,
          against: doc.sourceDoc?.number ?? null,
          date: doc.issueDate.toISOString().slice(0, 10),
          gstin: doc.buyerGstin,
          name: doc.billingName,
          placeOfSupply: doc.placeOfSupply,
          taxable: rupees(s * P(doc.taxable)),
          cgst: rupees(s * P(doc.cgst)),
          sgst: rupees(s * P(doc.sgst)),
          igst: rupees(s * P(doc.igst)),
          total: rupees(s * P(doc.total)),
        });
    }
    const fmt = (m: Map<string, T & Record<string, unknown>>) =>
      [...m.values()].map((r) => ({
        ...r,
        ...(typeof r.qty === 'number' ? { qty: rupees(r.qty) } : {}),
        taxable: rupees(r.taxable),
        cgst: rupees(r.cgst),
        sgst: rupees(r.sgst),
        igst: rupees(r.igst),
      }));
    const tot = [...byRate.values()].reduce(
      (a, r) => ({
        taxable: a.taxable + r.taxable,
        cgst: a.cgst + r.cgst,
        sgst: a.sgst + r.sgst,
        igst: a.igst + r.igst,
      }),
      { taxable: 0, cgst: 0, sgst: 0, igst: 0 },
    );
    return {
      from,
      to,
      documents: docs.length,
      totals: {
        taxable: rupees(tot.taxable),
        cgst: rupees(tot.cgst),
        sgst: rupees(tot.sgst),
        igst: rupees(tot.igst),
      },
      byRate: fmt(
        new Map([...byRate].sort((a, b) => Number(a[0]) - Number(b[0]))),
      ),
      b2b,
      b2c: fmt(b2c),
      hsn: fmt(hsn),
    };
  }
}
