import { BadRequestException, Injectable } from '@nestjs/common';
import {
  ErpDocKind as K,
  ErpDocStatus as S,
  ErpEventStatus,
  ErpExpenseStatus,
  ErpLocationKind,
  ErpMovementType as T,
} from '@prisma/client';
import { DatabaseService } from '../../database/database.service';
import { financialYear } from '../audit';
import { rupees, toInt } from '../finance/gst';
import { InventoryService } from '../inventory/inventory.service';
import { LmsGateway } from '../lms/lms.gateway';
import { ContractsService } from '../contracts/contracts.service';
import { PurchaseService } from '../purchase/purchase.service';
import { FinanceService } from '../sales/finance.service';
import { daysCovered, prorate, splitCost, teacherShares } from './profit';

const P = (v: { toString(): string } | null | undefined) =>
  v ? toInt(v.toString()) : 0;
const day = (iso: string) => new Date(`${iso.slice(0, 10)}T00:00:00Z`);
const endOfDay = (d: Date) => new Date(d.getTime() + 86_400_000 - 1);
const istToday = () => {
  const ist = new Date(Date.now() + 330 * 60_000);
  return new Date(
    Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()),
  );
};
/** First day of the Indian financial year containing `d`. */
const fyStart = (d: Date) =>
  new Date(Date.UTC(Number(financialYear(d).slice(0, 4)), 3, 1));
const ym = (d: Date) => d.toISOString().slice(0, 7);

type Cost = {
  revenue: number;
  cogs: number;
  expenses: number;
  material: number;
  staff: number;
};
const zero = (): Cost => ({
  revenue: 0,
  cogs: 0,
  expenses: 0,
  material: 0,
  staff: 0,
});

@Injectable()
export class ReportsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly lms: LmsGateway,
    private readonly finance: FinanceService,
    private readonly purchase: PurchaseService,
    private readonly inventory: InventoryService,
    private readonly contracts: ContractsService,
  ) {}

  private range(from?: string, to?: string) {
    for (const v of [from, to])
      if (v && !/^\d{4}-\d{2}-\d{2}/.test(v))
        throw new BadRequestException('Dates are YYYY-MM-DD');
    const today = istToday();
    const lo = from ? day(from) : fyStart(today);
    const hi = to ? day(to) : today;
    if (isNaN(+lo) || isNaN(+hi))
      throw new BadRequestException('Dates are YYYY-MM-DD');
    if (hi < lo) throw new BadRequestException('"to" is before "from"');
    if (hi.getTime() - lo.getTime() > 3 * 366 * 86_400_000)
      throw new BadRequestException('Pick a range of 3 years or less');
    return { lo, hi };
  }

  /**
   * Profit per school over a period:
   *   revenue  issued invoices (taxable value) minus credit notes, by issue date
   *   cogs     cost of goods sold to the school (ISSUE_SOLD at movement cost) minus goods returned on a credit note
   *   expenses approved/reimbursed expenses for the school or its events, excluding input GST
   *   material stock used up at the school or at its events, at cost
   *   staff    LMS teachers split by working days, other staff by their % allocation, prorated by days
   * Anything not attributable to a school is reported as company overhead.
   */
  async profitability(from?: string, to?: string) {
    const { lo, hi } = this.range(from, to);
    const until = endOfDay(hi);
    const [docs, moves, expenses, staff, schools, teachers] = await Promise.all(
      [
        this.db.erpSalesDoc.findMany({
          where: {
            kind: { in: [K.INVOICE, K.CREDIT_NOTE] },
            status: S.ISSUED,
            issueDate: { gte: lo, lte: hi },
          },
          select: { kind: true, erpSchoolId: true, taxable: true },
        }),
        this.db.erpStockMovement.findMany({
          where: {
            createdAt: { gte: lo, lte: until },
            type: { in: [T.ISSUE_SOLD, T.RETURN, T.CONSUME] },
            reversedBy: null,
          },
          select: {
            type: true,
            qty: true,
            unitCost: true,
            invoiceRef: true,
            toLocation: { select: { erpSchoolId: true } },
            fromLocation: {
              select: {
                erpSchoolId: true,
                event: { select: { erpSchoolId: true } },
              },
            },
          },
        }),
        this.db.erpExpense.findMany({
          where: {
            status: {
              in: [ErpExpenseStatus.APPROVED, ErpExpenseStatus.REIMBURSED],
            },
            spentOn: { gte: lo, lte: hi },
          },
          select: {
            amount: true,
            gstAmount: true,
            erpSchoolId: true,
            event: { select: { erpSchoolId: true } },
          },
        }),
        this.db.erpStaff.findMany({
          where: { isActive: true },
          select: {
            monthlyCost: true,
            joinedOn: true,
            lmsTeacherUserId: true,
            allocations: { select: { erpSchoolId: true, percent: true } },
          },
        }),
        this.db.erpSchool.findMany({
          select: { id: true, name: true, lmsSchoolId: true, lmsDeleted: true },
        }),
        this.lms.listTeacherAssignments(),
      ],
    );

    const rows = new Map<string, Cost>();
    const overhead = zero();
    const at = (id: string | null | undefined) => {
      if (!id) return overhead;
      if (!rows.has(id)) rows.set(id, zero());
      return rows.get(id)!;
    };

    for (const d of docs)
      at(d.erpSchoolId).revenue +=
        (d.kind === K.CREDIT_NOTE ? -1 : 1) * P(d.taxable);
    for (const m of moves) {
      const v = m.qty * P(m.unitCost);
      if (m.type === T.ISSUE_SOLD) at(m.toLocation?.erpSchoolId).cogs += v;
      // Only returns booked on a credit note undo a sale; loan returns aren't COGS.
      else if (m.type === T.RETURN && m.invoiceRef?.startsWith('CN/'))
        at(m.fromLocation?.erpSchoolId).cogs -= v;
      else if (m.type === T.CONSUME)
        at(
          m.fromLocation?.erpSchoolId ?? m.fromLocation?.event?.erpSchoolId,
        ).material += v;
    }
    for (const e of expenses)
      at(e.erpSchoolId ?? e.event?.erpSchoolId).expenses +=
        P(e.amount) - P(e.gstAmount);

    // ponytail: uses each teacher's CURRENT LMS working days for the whole period; switch to TeacherWorkingDaysHistory if mid-year changes matter.
    const erpByLms = new Map(schools.map((s) => [s.lmsSchoolId, s.id]));
    for (const s of staff) {
      const cost = prorate(P(s.monthlyCost), daysCovered(lo, hi, s.joinedOn));
      if (!cost) continue;
      const shares = s.lmsTeacherUserId
        ? teacherShares(
            teachers
              .filter(
                (t) =>
                  t.teacherUserId === s.lmsTeacherUserId &&
                  erpByLms.has(t.schoolId),
              )
              .map((t) => ({
                erpSchoolId: erpByLms.get(t.schoolId)!,
                workingDays: t.workingDays.length,
              })),
          )
        : new Map(
            s.allocations.map((a) => [a.erpSchoolId, P(a.percent) / 10000]),
          );
      const split = splitCost(cost, shares);
      for (const [id, v] of split.bySchool) at(id).staff += v;
      overhead.staff += split.overhead;
    }

    const shape = (c: Cost) => {
      const profit = c.revenue - c.cogs - c.expenses - c.material - c.staff;
      return {
        revenue: rupees(c.revenue),
        cogs: rupees(c.cogs),
        expenses: rupees(c.expenses),
        material: rupees(c.material),
        staff: rupees(c.staff),
        cost: rupees(c.cogs + c.expenses + c.material + c.staff),
        profit: rupees(profit),
        margin:
          c.revenue > 0 ? Math.round((profit / c.revenue) * 1000) / 10 : null,
      };
    };
    const list = [...rows].map(([id, c]) => {
      const s = schools.find((x) => x.id === id);
      return {
        erpSchoolId: id,
        name: s?.name ?? '?',
        lmsDeleted: !!s?.lmsDeleted,
        ...shape(c),
        _p: c.revenue - c.cogs - c.expenses - c.material - c.staff,
      };
    });
    list.sort((a, b) => b._p - a._p);
    const total = [...rows.values(), overhead].reduce(
      (t, c) => ({
        revenue: t.revenue + c.revenue,
        cogs: t.cogs + c.cogs,
        expenses: t.expenses + c.expenses,
        material: t.material + c.material,
        staff: t.staff + c.staff,
      }),
      zero(),
    );
    return {
      from: lo.toISOString().slice(0, 10),
      to: hi.toISOString().slice(0, 10),
      schools: list.map(({ _p, ...r }) => r),
      overhead: shape(overhead),
      total: shape(total),
    };
  }

  /** Money received per month (reversals are negative payments, so they net out). TDS counts as settled, shown separately. */
  async collections(from?: string, to?: string) {
    const { lo, hi } = this.range(from, to);
    const pays = await this.db.erpPayment.findMany({
      where: { receivedOn: { gte: lo, lte: hi } },
      select: { receivedOn: true, amount: true, tds: true, reversesId: true },
    });
    const m = new Map<string, { received: number; tds: number; payments: number }>();
    for (const p of pays) {
      const key = p.receivedOn.toISOString().slice(0, 7);
      const r = m.get(key) ?? { received: 0, tds: 0, payments: 0 };
      r.received += P(p.amount);
      r.tds += P(p.tds);
      if (!p.reversesId) r.payments++;
      m.set(key, r);
    }
    const rows = [...m.entries()]
      .sort(([x], [y]) => x.localeCompare(y))
      .map(([key, r]) => ({ key, received: rupees(r.received), tds: rupees(r.tds), total: rupees(r.received + r.tds), payments: r.payments }));
    const sum = (k: 'received' | 'tds') => [...m.values()].reduce((t, r) => t + r[k], 0);
    return { rows, total: rupees(sum('received') + sum('tds')), received: rupees(sum('received')), tds: rupees(sum('tds')) };
  }

  /** Revenue (taxable value, net of credit notes) grouped by month, school, category or product. */
  async revenue(by: string, from?: string, to?: string) {
    if (!['month', 'school', 'category', 'product'].includes(by))
      throw new BadRequestException('by = month | school | category | product');
    const { lo, hi } = this.range(from, to);
    const docs = await this.db.erpSalesDoc.findMany({
      where: {
        kind: { in: [K.INVOICE, K.CREDIT_NOTE] },
        status: S.ISSUED,
        issueDate: { gte: lo, lte: hi },
      },
      select: {
        kind: true,
        issueDate: true,
        erpSchool: { select: { id: true, name: true } },
        lines: {
          select: {
            qty: true,
            taxable: true,
            description: true,
            product: {
              select: { id: true, sku: true, name: true, category: true },
            },
          },
        },
      },
    });
    const m = new Map<
      string,
      {
        key: string;
        label: string;
        revenue: number;
        qty: number;
        docs: Set<string>;
      }
    >();
    docs.forEach((doc, i) => {
      const sign = doc.kind === K.CREDIT_NOTE ? -1 : 1;
      for (const l of doc.lines) {
        const [key, label] =
          by === 'month'
            ? [ym(doc.issueDate), ym(doc.issueDate)]
            : by === 'school'
              ? [doc.erpSchool.id, doc.erpSchool.name]
              : by === 'category'
                ? [
                    l.product?.category ?? 'UNLISTED',
                    l.product?.category ?? 'UNLISTED',
                  ]
                : [
                    l.product?.id ?? `custom:${l.description}`,
                    l.product
                      ? `${l.product.name} (${l.product.sku})`
                      : l.description,
                  ];
        const r = m.get(key) ?? {
          key,
          label,
          revenue: 0,
          qty: 0,
          docs: new Set<string>(),
        };
        r.revenue += sign * P(l.taxable);
        r.qty += sign * P(l.qty);
        r.docs.add(String(i));
        m.set(key, r);
      }
    });
    if (by === 'month') {
      // Every month in range, even empty ones, so charts don't skip.
      for (
        let d = new Date(Date.UTC(lo.getUTCFullYear(), lo.getUTCMonth(), 1));
        d <= hi;
        d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))
      )
        if (!m.has(ym(d)))
          m.set(ym(d), {
            key: ym(d),
            label: ym(d),
            revenue: 0,
            qty: 0,
            docs: new Set(),
          });
    }
    const rows = [...m.values()].sort((a, b) =>
      by === 'month' ? a.key.localeCompare(b.key) : b.revenue - a.revenue,
    );
    return {
      by,
      from: lo.toISOString().slice(0, 10),
      to: hi.toISOString().slice(0, 10),
      total: rupees(rows.reduce((s, r) => s + r.revenue, 0)),
      rows: rows.map((r) => ({
        key: r.key,
        label: r.label,
        revenue: rupees(r.revenue),
        qty: rupees(r.qty),
        documents: r.docs.size,
      })),
    };
  }

  /** Everything the dashboard shows, in one round trip. */
  async dashboard() {
    const today = istToday();
    const monthStart = new Date(
      Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1),
    );
    const fy = fyStart(today);
    const twelve = new Date(
      Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 11, 1),
    );
    const [
      months,
      receivedByMonth,
      bySchool,
      receivables,
      payables,
      low,
      collections,
      pending,
      events,
      levels,
      profit,
      contracts,
    ] = await Promise.all([
      this.revenue('month', twelve.toISOString(), today.toISOString()),
      this.collections(twelve.toISOString(), today.toISOString()),
      this.revenue('school', fy.toISOString(), today.toISOString()),
      this.finance.outstanding(),
      this.purchase.payables(),
      this.inventory.lowStock(),
      this.db.erpPayment.aggregate({
        where: { receivedOn: { gte: monthStart, lte: today } },
        _sum: { amount: true, tds: true },
      }),
      this.db.erpExpense.aggregate({
        where: { status: ErpExpenseStatus.SUBMITTED },
        _count: true,
        _sum: { amount: true },
      }),
      this.db.erpEvent.findMany({
        where: {
          startDate: {
            gte: today,
            lte: new Date(today.getTime() + 30 * 86_400_000),
          },
          status: { not: ErpEventStatus.CANCELLED },
        },
        select: {
          id: true,
          code: true,
          name: true,
          startDate: true,
          status: true,
          participants: true,
          erpSchool: { select: { name: true } },
        },
        orderBy: { startDate: 'asc' },
        take: 6,
      }),
      this.db.erpStockLevel.findMany({
        where: {
          qty: { gt: 0 },
          location: { kind: ErpLocationKind.WAREHOUSE },
        },
        select: { qty: true, product: { select: { costPrice: true } } },
      }),
      this.profitability(fy.toISOString(), today.toISOString()),
      this.contracts.list({ status: 'ACTIVE' }),
    ]);
    const cSum = (
      k: 'contracted' | 'toBill' | 'billed' | 'collected' | 'outstanding',
    ) => rupees(contracts.reduce((s, c) => s + toInt(c.summary[k]), 0));
    const mtd = months.rows.find((r) => r.key === ym(today))?.revenue ?? '0.00';
    // The 12-month window always contains the whole financial year so far.
    const ytd = rupees(
      months.rows
        .filter((r) => r.key >= ym(fy))
        .reduce((s, r) => s + toInt(r.revenue), 0),
    );
    return {
      today: today.toISOString().slice(0, 10),
      financialYear: financialYear(today),
      revenue: {
        mtd,
        ytd,
        months: months.rows.map((r) => ({
          month: r.key,
          revenue: r.revenue,
          received:
            receivedByMonth.rows.find((x) => x.key === r.key)?.total ?? '0.00',
        })),
      },
      collectionsMtd: rupees(
        P(collections._sum.amount) + P(collections._sum.tds),
      ),
      contracts: {
        active: contracts.length,
        contracted: cSum('contracted'),
        toBill: cSum('toBill'),
        collected: cSum('collected'),
        outstanding: cSum('outstanding'),
      },
      receivables: receivables.totals,
      payables: payables.totals,
      profitYtd: profit.total,
      stockValue: rupees(
        levels.reduce((s, l) => s + l.qty * P(l.product.costPrice), 0),
      ),
      lowStock: low.slice(0, 6).map((p) => ({
        id: p.id,
        sku: p.sku,
        name: p.name,
        inWarehouse: p.inWarehouse,
        reorderLevel: p.reorderLevel,
      })),
      lowStockCount: low.length,
      pendingExpenses: {
        count: pending._count,
        amount: rupees(P(pending._sum.amount)),
      },
      upcomingEvents: events,
      topSchools: bySchool.rows.slice(0, 5).map((r) => ({
        erpSchoolId: r.key,
        name: r.label,
        revenue: r.revenue,
      })),
    };
  }
}
