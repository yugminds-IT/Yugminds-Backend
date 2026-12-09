import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ErpDocKind, ErpDocStatus, Prisma } from '@prisma/client';
import { DatabaseService } from '../../database/database.service';
import { ErpActor } from '../access/erp.guard';
import { erpAudit, nextDocNumber, Tx } from '../audit';
import { rupees, toInt } from '../finance/gst';
import { autoAllocate, invoiceBalances } from './ledger';
import { AllocationsDto, PaymentDto } from './sales.dto';

const PAGE = 50;

@Injectable()
export class PaymentsService {
  constructor(private readonly db: DatabaseService) {}

  list(q: { erpSchoolId?: string; page?: string }) {
    const where: Prisma.ErpPaymentWhereInput = q.erpSchoolId
      ? { erpSchoolId: q.erpSchoolId }
      : {};
    const page = Math.max(1, Number(q.page) || 1);
    return Promise.all([
      this.db.erpPayment.findMany({
        where,
        include: {
          erpSchool: { select: { id: true, name: true } },
          allocations: {
            include: { invoice: { select: { id: true, number: true } } },
          },
          reversedBy: { select: { id: true, number: true } },
        },
        orderBy: [{ receivedOn: 'desc' }, { createdAt: 'desc' }],
        skip: (page - 1) * PAGE,
        take: PAGE,
      }),
      this.db.erpPayment.count({ where }),
    ]).then(([items, total]) => ({
      items: items.map((p) => ({
        ...p,
        unallocated: rupees(this.unallocated(p)),
      })),
      total,
      page,
      pageSize: PAGE,
    }));
  }

  private unallocated(p: {
    amount: Prisma.Decimal;
    tds: Prisma.Decimal;
    allocations: { amount: Prisma.Decimal }[];
  }) {
    return (
      toInt(p.amount.toString()) +
      toInt(p.tds.toString()) -
      p.allocations.reduce((s, a) => s + toInt(a.amount.toString()), 0)
    );
  }

  /** Record money received, optionally settling invoices in the same step. */
  record(dto: PaymentDto, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const school = await tx.erpSchool.findUnique({
        where: { id: dto.erpSchoolId },
      });
      if (!school) throw new NotFoundException('School not found');
      const receivedOn = new Date(`${dto.receivedOn.slice(0, 10)}T00:00:00Z`);
      const p = await tx.erpPayment.create({
        data: {
          number: await nextDocNumber(tx, 'RCPT', receivedOn),
          erpSchoolId: school.id,
          receivedOn,
          amount: String(dto.amount),
          tds: String(dto.tds ?? 0),
          mode: dto.mode,
          reference: dto.reference ?? null,
          notes: dto.notes ?? null,
          actorLmsUserId: actor.lmsUserId,
        },
      });
      const allocations = await this.applyAllocations(tx, p.id, dto);
      await erpAudit(tx, actor, {
        entity: 'payment',
        entityId: p.id,
        action: 'record',
        after: { ...p, allocations },
      });
      return { ...p, allocations };
    });
  }

  /** Settle invoices from a payment's unallocated remainder (e.g. an advance). */
  allocate(paymentId: string, dto: AllocationsDto, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const allocations = await this.applyAllocations(tx, paymentId, dto);
      await erpAudit(tx, actor, {
        entity: 'payment',
        entityId: paymentId,
        action: 'allocate',
        after: allocations,
      });
      return allocations;
    });
  }

  private async applyAllocations(
    tx: Tx,
    paymentId: string,
    dto: AllocationsDto,
  ) {
    if (!dto.allocations?.length && !dto.autoAllocate) return [];
    // Lock the payment so concurrent allocations can't over-spend it.
    await tx.$queryRaw`SELECT id FROM "ErpPayment" WHERE id = ${paymentId} FOR UPDATE`;
    const p = await tx.erpPayment.findUnique({
      where: { id: paymentId },
      include: { allocations: true, reversedBy: { select: { id: true } } },
    });
    if (!p) throw new NotFoundException('Payment not found');
    if (p.reversesId || p.reversedBy)
      throw new BadRequestException('This payment was reversed');
    const available = this.unallocated(p);

    const open = await tx.erpSalesDoc.findMany({
      where: {
        erpSchoolId: p.erpSchoolId,
        kind: ErpDocKind.INVOICE,
        status: ErpDocStatus.ISSUED,
        ...(dto.autoAllocate
          ? {}
          : { id: { in: dto.allocations!.map((a) => a.invoiceId) } }),
      },
      select: { id: true, number: true, dueDate: true, issueDate: true },
    });
    if (open.length) {
      // Lock the invoices too: two payments must not both settle the same balance.
      await tx.$queryRaw`SELECT id FROM "ErpSalesDoc" WHERE id IN (${Prisma.join(open.map((o) => o.id))}) FOR UPDATE`;
    }
    const bal = await invoiceBalances(
      tx,
      open.map((o) => o.id),
    );

    let plan: { invoiceId: string; amount: number }[];
    if (dto.autoAllocate) {
      plan = autoAllocate(
        available,
        open.map((o) => ({
          id: o.id,
          due: o.dueDate ?? o.issueDate,
          balance: bal.get(o.id)!.balance,
        })),
      );
    } else {
      const ids = new Set<string>();
      plan = dto.allocations!.map((a) => {
        const inv = open.find((o) => o.id === a.invoiceId);
        if (!inv)
          throw new BadRequestException(
            "Allocations must be this school's issued invoices",
          );
        if (ids.has(inv.id))
          throw new BadRequestException(`${inv.number} appears twice`);
        ids.add(inv.id);
        const amount = toInt(String(a.amount));
        const owed = bal.get(inv.id)!.balance;
        if (amount > owed)
          throw new BadRequestException(
            `${inv.number} only has ${rupees(owed)} outstanding`,
          );
        return { invoiceId: inv.id, amount };
      });
      const sum = plan.reduce((s, a) => s + a.amount, 0);
      if (sum > available)
        throw new BadRequestException(
          `Allocations (${rupees(sum)}) exceed what is available (${rupees(available)})`,
        );
    }
    if (!plan.length) return [];
    await tx.erpPaymentAllocation.createMany({
      data: plan.map((a) => ({
        paymentId,
        invoiceId: a.invoiceId,
        amount: rupees(a.amount),
      })),
    });
    return plan.map((a) => ({
      invoiceId: a.invoiceId,
      amount: rupees(a.amount),
    }));
  }

  /** Undo a payment (bounced cheque, wrong school…): a mirror row with negative amounts. */
  reverse(id: string, reason: string, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "ErpPayment" WHERE id = ${id} FOR UPDATE`;
      const p = await tx.erpPayment.findUnique({
        where: { id },
        include: { allocations: true, reversedBy: { select: { id: true } } },
      });
      if (!p) throw new NotFoundException('Payment not found');
      if (p.reversesId)
        throw new BadRequestException('A reversal cannot be reversed');
      if (p.reversedBy) throw new BadRequestException('Already reversed');
      const r = await tx.erpPayment.create({
        data: {
          number: `${p.number}-R`,
          erpSchoolId: p.erpSchoolId,
          receivedOn: new Date(),
          amount: p.amount.neg(),
          tds: p.tds.neg(),
          mode: p.mode,
          reference: p.reference,
          notes: reason,
          reversesId: p.id,
          actorLmsUserId: actor.lmsUserId,
        },
      });
      // Net each invoice's allocation back to zero.
      const perInvoice = new Map<string, number>();
      for (const a of p.allocations)
        perInvoice.set(
          a.invoiceId,
          (perInvoice.get(a.invoiceId) ?? 0) + toInt(a.amount.toString()),
        );
      const back = [...perInvoice].filter(([, v]) => v !== 0);
      if (back.length)
        await tx.erpPaymentAllocation.createMany({
          data: back.map(([invoiceId, v]) => ({
            paymentId: r.id,
            invoiceId,
            amount: rupees(-v),
          })),
        });
      await erpAudit(tx, actor, {
        entity: 'payment',
        entityId: p.id,
        action: 'reverse',
        reason,
        after: r,
      });
      return r;
    });
  }
}
