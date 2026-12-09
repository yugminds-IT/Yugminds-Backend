import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  ErpDocKind,
  ErpDocStatus,
  ErpEventStatus,
  ErpExpenseStatus,
  ErpLocationKind,
  ErpMovementType,
} from '@prisma/client';
import { DatabaseService } from '../../database/database.service';
import { ErpActor } from '../access/erp.guard';
import { erpAudit, nextDocNumber, Tx } from '../audit';
import { rupees, toInt } from '../finance/gst';
import { StockService } from '../inventory/stock.service';
import {
  EventDto,
  EventKitDto,
  EventStaffListDto,
} from '../purchase/purchase.dto';

const P = (v: { toString(): string } | null | undefined) =>
  v ? toInt(v.toString()) : 0;
const day = (iso: string) => new Date(`${iso.slice(0, 10)}T00:00:00Z`);

@Injectable()
export class EventsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly stock: StockService,
  ) {}

  list(q: {
    status?: string;
    from?: string;
    to?: string;
    erpSchoolId?: string;
  }) {
    return this.db.erpEvent.findMany({
      where: {
        ...(q.status ? { status: q.status as ErpEventStatus } : {}),
        ...(q.erpSchoolId ? { erpSchoolId: q.erpSchoolId } : {}),
        ...(q.from || q.to
          ? {
              startDate: {
                ...(q.from ? { gte: day(q.from) } : {}),
                ...(q.to ? { lte: day(q.to) } : {}),
              },
            }
          : {}),
      },
      include: {
        erpSchool: { select: { id: true, name: true } },
        _count: { select: { staff: true } },
      },
      orderBy: { startDate: 'desc' },
    });
  }

  /**
   * One event with its money: revenue = issued invoices tagged to it (taxable,
   * net of their credit notes); cost = approved expenses (excl. input GST) +
   * material consumed at the event at cost.
   */
  async get(id: string) {
    const e = await this.db.erpEvent.findUnique({
      where: { id },
      include: {
        erpSchool: { select: { id: true, name: true } },
        staff: {
          include: {
            staff: { select: { id: true, name: true, designation: true } },
          },
        },
        location: true,
        expenses: { orderBy: { spentOn: 'desc' } },
      },
    });
    if (!e) throw new NotFoundException('Event not found');
    const locId = e.location?.id ?? '-'; // no location yet → matches nothing
    const [invoices, stock, consumed] = await Promise.all([
      this.db.erpSalesDoc.findMany({
        where: {
          eventRef: id,
          kind: ErpDocKind.INVOICE,
          status: ErpDocStatus.ISSUED,
        },
        select: {
          id: true,
          number: true,
          total: true,
          taxable: true,
          erpSchool: { select: { name: true } },
        },
      }),
      this.db.erpStockLevel.findMany({
        where: { locationId: locId, qty: { gt: 0 } },
        include: {
          product: {
            select: { id: true, sku: true, name: true, unit: true },
          },
        },
      }),
      this.db.erpStockMovement.findMany({
        where: {
          fromLocationId: locId,
          type: ErpMovementType.CONSUME,
          reversedBy: null,
        },
        select: { qty: true, unitCost: true },
      }),
    ]);
    const credits = invoices.length
      ? await this.db.erpSalesDoc.aggregate({
          where: {
            sourceDocId: { in: invoices.map((i) => i.id) },
            kind: ErpDocKind.CREDIT_NOTE,
            status: ErpDocStatus.ISSUED,
          },
          _sum: { taxable: true },
        })
      : { _sum: { taxable: null } };
    const revenue =
      invoices.reduce((s, i) => s + P(i.taxable), 0) - P(credits._sum.taxable);
    const spent = e.expenses
      .filter(
        (x) =>
          x.status === ErpExpenseStatus.APPROVED ||
          x.status === ErpExpenseStatus.REIMBURSED,
      )
      .reduce((s, x) => s + P(x.amount) - P(x.gstAmount), 0);
    const material = consumed.reduce((s, m) => s + m.qty * P(m.unitCost), 0);
    const cost = spent + material;
    return {
      ...e,
      invoices,
      stock,
      money: {
        budget: rupees(P(e.budget)),
        revenue: rupees(revenue),
        expenses: rupees(spent),
        material: rupees(material),
        cost: rupees(cost),
        profit: rupees(revenue - cost),
        overBudget: P(e.budget) > 0 && cost > P(e.budget),
      },
    };
  }

  private async checkSchool(tx: Tx, id?: string | null) {
    if (id && !(await tx.erpSchool.findUnique({ where: { id } })))
      throw new NotFoundException('School not found');
  }

  async create(dto: EventDto, actor: ErpActor) {
    if (dto.endDate < dto.startDate)
      throw new BadRequestException('The event ends before it starts');
    return this.db.$transaction(async (tx) => {
      await this.checkSchool(tx, dto.erpSchoolId);
      const start = day(dto.startDate);
      const e = await tx.erpEvent.create({
        data: {
          code: await nextDocNumber(tx, 'EVT', start),
          name: dto.name,
          type: dto.type,
          status: dto.status ?? ErpEventStatus.PLANNED,
          erpSchoolId: dto.erpSchoolId ?? null,
          venue: dto.venue ?? null,
          startDate: start,
          endDate: day(dto.endDate),
          participants: dto.participants ?? 0,
          budget: String(dto.budget ?? 0),
          notes: dto.notes ?? null,
        },
      });
      await erpAudit(tx, actor, {
        entity: 'event',
        entityId: e.id,
        action: 'create',
        after: e,
      });
      return e;
    });
  }

  async update(id: string, dto: EventDto, actor: ErpActor) {
    if (dto.endDate < dto.startDate)
      throw new BadRequestException('The event ends before it starts');
    return this.db.$transaction(async (tx) => {
      const before = await tx.erpEvent.findUnique({ where: { id } });
      if (!before) throw new NotFoundException('Event not found');
      await this.checkSchool(tx, dto.erpSchoolId);
      const after = await tx.erpEvent.update({
        where: { id },
        data: {
          name: dto.name,
          type: dto.type,
          ...(dto.status ? { status: dto.status } : {}),
          erpSchoolId: dto.erpSchoolId ?? null,
          venue: dto.venue ?? null,
          startDate: day(dto.startDate),
          endDate: day(dto.endDate),
          participants: dto.participants ?? before.participants,
          budget: dto.budget !== undefined ? String(dto.budget) : before.budget,
          notes: dto.notes ?? null,
        },
      });
      await erpAudit(tx, actor, {
        entity: 'event',
        entityId: id,
        action: 'update',
        before,
        after,
      });
      return after;
    });
  }

  setStaff(id: string, dto: EventStaffListDto, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const e = await tx.erpEvent.findUnique({
        where: { id },
        include: { staff: true },
      });
      if (!e) throw new NotFoundException('Event not found');
      const ids = dto.staff.map((s) => s.staffId);
      if (new Set(ids).size !== ids.length)
        throw new BadRequestException('Someone is listed twice');
      if (
        (await tx.erpStaff.count({ where: { id: { in: ids } } })) !== ids.length
      )
        throw new NotFoundException('Staff member not found');
      await tx.erpEventStaff.deleteMany({ where: { eventId: id } });
      await tx.erpEventStaff.createMany({
        data: dto.staff.map((s) => ({
          eventId: id,
          staffId: s.staffId,
          duty: s.duty ?? null,
        })),
      });
      await erpAudit(tx, actor, {
        entity: 'event',
        entityId: id,
        action: 'set-staff',
        before: e.staff,
        after: dto.staff,
      });
      return { ok: true };
    });
  }

  /** Kits and material for an event: out from a warehouse, back after, or used up. */
  kits(id: string, dto: EventKitDto, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const e = await tx.erpEvent.findUnique({ where: { id } });
      if (!e) throw new NotFoundException('Event not found');
      const loc = await tx.erpLocation.upsert({
        where: { eventId: id },
        create: {
          eventId: id,
          name: `${e.code} ${e.name}`,
          kind: ErpLocationKind.EVENT,
        },
        update: {},
      });
      if (dto.action !== 'CONSUME' && !dto.warehouseId)
        throw new BadRequestException('Choose the warehouse');
      if (dto.action === 'CONSUME' && !dto.reason?.trim())
        throw new BadRequestException('Say what it was used for');
      const base = {
        productId: dto.productId,
        qty: dto.qty,
        eventRef: id,
        reference: e.code,
        reason: dto.reason ?? null,
      };
      const m: Parameters<StockService['record']>[1] =
        dto.action === 'OUT'
          ? {
              ...base,
              type: ErpMovementType.TRANSFER,
              fromLocationId: dto.warehouseId,
              toLocationId: loc.id,
            }
          : dto.action === 'BACK'
            ? {
                ...base,
                type: ErpMovementType.TRANSFER,
                fromLocationId: loc.id,
                toLocationId: dto.warehouseId,
              }
            : {
                ...base,
                type: ErpMovementType.CONSUME,
                fromLocationId: loc.id,
              };
      if (dto.action !== 'CONSUME') {
        const wh = await tx.erpLocation.findUnique({
          where: { id: dto.warehouseId },
        });
        if (wh?.kind !== ErpLocationKind.WAREHOUSE)
          throw new BadRequestException('Choose a warehouse');
      }
      return this.stock.record(tx, m, actor);
    });
  }
}
