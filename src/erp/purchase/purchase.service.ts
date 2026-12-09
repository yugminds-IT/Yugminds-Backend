import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  ErpBillStatus,
  ErpLocationKind,
  ErpMovementType,
  ErpPoStatus,
  ErpProductType,
  Prisma,
} from '@prisma/client';
import { DatabaseService } from '../../database/database.service';
import { ErpActor } from '../access/erp.guard';
import { erpAudit, nextDocNumber, Tx } from '../audit';
import { computeGst, rupees, toInt } from '../finance/gst';
import { StockService } from '../inventory/stock.service';
import { AGE_BUCKETS, AgeBucket, ageBucket } from '../sales/ledger';
import { movingAverage, splitTax } from './costing';
import {
  BillDto,
  PoDto,
  ReceiveDto,
  VendorDto,
  VendorPaymentDto,
} from './purchase.dto';

const PAGE = 50;
const P = (v: { toString(): string } | null | undefined) =>
  v ? toInt(v.toString()) : 0;
const day = (iso?: string) => {
  if (iso) return new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  const ist = new Date(Date.now() + 330 * 60_000);
  return new Date(
    Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()),
  );
};
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);
const isDup = (e: unknown) =>
  e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';

@Injectable()
export class PurchaseService {
  constructor(
    private readonly db: DatabaseService,
    private readonly stock: StockService,
  ) {}

  /** Vendor in our state → CGST+SGST, else IGST (unknown state codes assume same state). */
  private async intra(tx: Tx, vendorId: string) {
    const [v, co] = await Promise.all([
      tx.erpVendor.findUnique({ where: { id: vendorId } }),
      tx.erpSettings.findUnique({ where: { id: 1 } }),
    ]);
    if (!v) throw new NotFoundException('Vendor not found');
    const vs = v.stateCode ?? v.gstin?.slice(0, 2) ?? null;
    return { vendor: v, intra: !vs || !co?.stateCode || vs === co.stateCode };
  }

  // ---------- vendors ----------
  listVendors(q: { search?: string; active?: string }) {
    return this.db.erpVendor.findMany({
      where: {
        ...(q.active === 'all' ? {} : { isActive: q.active !== 'false' }),
        ...(q.search
          ? { name: { contains: q.search, mode: 'insensitive' } }
          : {}),
      },
      orderBy: { name: 'asc' },
    });
  }

  async getVendor(id: string) {
    const v = await this.db.erpVendor.findUnique({ where: { id } });
    if (!v) throw new NotFoundException('Vendor not found');
    const [bills, payments] = await Promise.all([
      this.bills({ vendorId: id }),
      this.db.erpVendorPayment.findMany({
        where: { vendorId: id },
        include: {
          bill: { select: { id: true, billNumber: true } },
          reversedBy: { select: { id: true } },
        },
        orderBy: [{ paidOn: 'desc' }, { createdAt: 'desc' }],
        take: 100,
      }),
    ]);
    return { ...v, bills: bills.items, payments };
  }

  createVendor(dto: VendorDto, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const v = await tx.erpVendor.create({
        data: {
          ...dto,
          gstin: dto.gstin || null,
          stateCode: dto.stateCode || dto.gstin?.slice(0, 2) || null,
        },
      });
      await erpAudit(tx, actor, {
        entity: 'vendor',
        entityId: v.id,
        action: 'create',
        after: v,
      });
      return v;
    });
  }

  updateVendor(id: string, dto: VendorDto, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const before = await tx.erpVendor.findUnique({ where: { id } });
      if (!before) throw new NotFoundException('Vendor not found');
      const after = await tx.erpVendor.update({ where: { id }, data: dto });
      await erpAudit(tx, actor, {
        entity: 'vendor',
        entityId: id,
        action: 'update',
        before,
        after,
      });
      return after;
    });
  }

  // ---------- purchase orders ----------
  async listPos(q: { status?: string; vendorId?: string; page?: string }) {
    const where: Prisma.ErpPurchaseOrderWhereInput = {
      ...(q.status ? { status: q.status as ErpPoStatus } : {}),
      ...(q.vendorId ? { vendorId: q.vendorId } : {}),
    };
    const page = Math.max(1, Number(q.page) || 1);
    const [items, total] = await Promise.all([
      this.db.erpPurchaseOrder.findMany({
        where,
        include: { vendor: { select: { id: true, name: true } } },
        orderBy: [{ orderDate: 'desc' }, { createdAt: 'desc' }],
        skip: (page - 1) * PAGE,
        take: PAGE,
      }),
      this.db.erpPurchaseOrder.count({ where }),
    ]);
    return { items, total, page, pageSize: PAGE };
  }

  async getPo(id: string) {
    const po = await this.db.erpPurchaseOrder.findUnique({
      where: { id },
      include: {
        vendor: true,
        lines: {
          orderBy: { position: 'asc' },
          include: {
            product: {
              select: { id: true, sku: true, type: true, unit: true },
            },
          },
        },
        bills: {
          select: {
            id: true,
            billNumber: true,
            billDate: true,
            total: true,
            status: true,
          },
        },
      },
    });
    if (!po) throw new NotFoundException('Purchase order not found');
    const receipts = await this.db.erpStockMovement.findMany({
      where: { purchaseRef: po.number, type: ErpMovementType.RECEIVE },
      include: {
        product: { select: { name: true, unit: true } },
        toLocation: { select: { name: true } },
        reversedBy: { select: { id: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    return { ...po, receipts };
  }

  private async priceLines(tx: Tx, input: PoDto['lines'], intra: boolean) {
    const ids = input.map((l) => l.productId).filter((x): x is string => !!x);
    const products = ids.length
      ? await tx.erpProduct.findMany({ where: { id: { in: ids } } })
      : [];
    const filled = input.map((l) => {
      const p = products.find((x) => x.id === l.productId);
      if (l.productId && !p) throw new NotFoundException('Product not found');
      const description = l.description?.trim() || p?.name;
      if (!description)
        throw new BadRequestException(
          'Each line needs a product or a description',
        );
      if (p && p.type !== ErpProductType.SERVICE && !Number.isInteger(l.qty))
        throw new BadRequestException(
          `${p.name}: stocked quantities must be whole numbers`,
        );
      return {
        productId: p?.id ?? null,
        description,
        qty: String(l.qty),
        unitPrice: String(l.unitCost ?? p?.costPrice ?? 0),
        gstRate: String(l.gstRate ?? p?.gstRate ?? 18),
      };
    });
    const g = computeGst(filled, intra);
    return {
      rows: filled.map((l, i) => ({
        position: i,
        productId: l.productId,
        description: l.description,
        qty: l.qty,
        unitCost: l.unitPrice,
        gstRate: l.gstRate,
        taxable: rupees(g.lines[i].taxable),
        tax: rupees(g.lines[i].cgst + g.lines[i].sgst + g.lines[i].igst),
        total: rupees(g.lines[i].total),
      })),
      totals: {
        intraState: intra,
        taxable: rupees(g.taxable),
        tax: rupees(g.cgst + g.sgst + g.igst),
        total: rupees(g.taxable + g.cgst + g.sgst + g.igst),
      },
    };
  }

  private async warehouse(tx: Tx, id?: string | null) {
    if (!id) return null;
    const l = await tx.erpLocation.findUnique({ where: { id } });
    if (l?.kind !== ErpLocationKind.WAREHOUSE)
      throw new BadRequestException('Deliveries go to a warehouse');
    return l;
  }

  createPo(dto: PoDto, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const { vendor, intra } = await this.intra(tx, dto.vendorId);
      if (!vendor.isActive) throw new BadRequestException('Vendor is archived');
      await this.warehouse(tx, dto.deliverToLocationId);
      const { rows, totals } = await this.priceLines(tx, dto.lines, intra);
      const orderDate = day(dto.orderDate);
      const po = await tx.erpPurchaseOrder.create({
        data: {
          number: await nextDocNumber(tx, 'PO', orderDate),
          vendorId: vendor.id,
          orderDate,
          expectedDate: dto.expectedDate ? day(dto.expectedDate) : null,
          deliverToLocationId: dto.deliverToLocationId ?? null,
          notes: dto.notes ?? null,
          createdByLmsUserId: actor.lmsUserId,
          ...totals,
          lines: { createMany: { data: rows } },
        },
      });
      await erpAudit(tx, actor, {
        entity: 'purchase-order',
        entityId: po.id,
        action: 'create',
        after: { ...po, lines: rows },
      });
      return po;
    });
  }

  updatePo(id: string, dto: PoDto, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const before = await tx.erpPurchaseOrder.findUnique({
        where: { id },
        include: { lines: true },
      });
      if (!before) throw new NotFoundException('Purchase order not found');
      if (before.status !== ErpPoStatus.DRAFT)
        throw new BadRequestException(
          'Only draft purchase orders can be edited',
        );
      const { intra } = await this.intra(tx, dto.vendorId);
      await this.warehouse(tx, dto.deliverToLocationId);
      const { rows, totals } = await this.priceLines(tx, dto.lines, intra);
      await tx.erpPurchaseLine.deleteMany({ where: { poId: id } });
      await tx.erpPurchaseLine.createMany({
        data: rows.map((r) => ({ ...r, poId: id })),
      });
      const after = await tx.erpPurchaseOrder.update({
        where: { id },
        data: {
          vendorId: dto.vendorId,
          orderDate: day(dto.orderDate),
          expectedDate: dto.expectedDate ? day(dto.expectedDate) : null,
          deliverToLocationId: dto.deliverToLocationId ?? null,
          notes: dto.notes ?? null,
          ...totals,
        },
      });
      await erpAudit(tx, actor, {
        entity: 'purchase-order',
        entityId: id,
        action: 'update',
        before,
        after: { ...after, lines: rows },
      });
      return after;
    });
  }

  /** DRAFT → ORDERED (lines freeze), or cancel a PO nothing was received against. */
  setPoStatus(
    id: string,
    to: 'ORDERED' | 'CANCELLED',
    reason: string | undefined,
    actor: ErpActor,
  ) {
    return this.db.$transaction(async (tx) => {
      const po = await tx.erpPurchaseOrder.findUnique({
        where: { id },
        include: { lines: true },
      });
      if (!po) throw new NotFoundException('Purchase order not found');
      if (to === 'ORDERED' && po.status !== ErpPoStatus.DRAFT)
        throw new BadRequestException('Only drafts can be placed');
      if (to === 'CANCELLED') {
        if (
          po.status === ErpPoStatus.CANCELLED ||
          po.status === ErpPoStatus.RECEIVED
        )
          throw new BadRequestException(
            'This purchase order is already closed',
          );
        if (po.lines.some((l) => P(l.receivedQty) > 0))
          throw new BadRequestException(
            'Goods were already received against this order',
          );
        if (!reason?.trim())
          throw new BadRequestException('A reason is required');
      }
      const after = await tx.erpPurchaseOrder.update({
        where: { id },
        data: {
          status: to,
          ...(to === 'CANCELLED' ? { cancelReason: reason } : {}),
        },
      });
      await erpAudit(tx, actor, {
        entity: 'purchase-order',
        entityId: id,
        action: to.toLowerCase(),
        reason,
        before: po,
        after,
      });
      return after;
    });
  }

  /**
   * Goods arrive: stocked lines go into the warehouse at the PO's unit cost,
   * the product's cost becomes the moving average, and the PO tracks how much
   * of each line is in. Partial deliveries are fine.
   */
  receive(id: string, dto: ReceiveDto, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "ErpPurchaseOrder" WHERE id = ${id} FOR UPDATE`;
      const po = await tx.erpPurchaseOrder.findUnique({
        where: { id },
        include: { lines: { include: { product: true } } },
      });
      if (!po) throw new NotFoundException('Purchase order not found');
      if (
        po.status !== ErpPoStatus.ORDERED &&
        po.status !== ErpPoStatus.PARTIAL
      )
        throw new BadRequestException(
          'Place the order before receiving against it',
        );
      const wh = await this.warehouse(
        tx,
        dto.locationId ?? po.deliverToLocationId,
      );
      const seen = new Set<string>();
      for (const r of dto.lines) {
        const line = po.lines.find((l) => l.id === r.lineId);
        if (!line)
          throw new BadRequestException('Line does not belong to this order');
        if (seen.has(line.id))
          throw new BadRequestException('Each line can appear once');
        seen.add(line.id);
        const qty = toInt(String(r.qty));
        if (P(line.receivedQty) + qty > P(line.qty))
          throw new BadRequestException(
            `"${line.description}": only ${rupees(P(line.qty) - P(line.receivedQty))} still to receive`,
          );
        const p = line.product;
        if (p && p.type !== ErpProductType.SERVICE) {
          if (!wh)
            throw new BadRequestException(
              'Choose the warehouse the goods went into',
            );
          if (!Number.isInteger(r.qty))
            throw new BadRequestException(`${p.name}: whole numbers only`);
          // Our own stock only — kits sitting at schools were sold or are on loan.
          const onHand = await tx.erpStockLevel.aggregate({
            where: {
              productId: p.id,
              location: {
                kind: {
                  in: [ErpLocationKind.WAREHOUSE, ErpLocationKind.EVENT],
                },
              },
            },
            _sum: { qty: true },
          });
          const cost = movingAverage(
            onHand._sum.qty ?? 0,
            P(p.costPrice),
            r.qty,
            P(line.unitCost),
          );
          await tx.erpProduct.update({
            where: { id: p.id },
            data: { costPrice: rupees(cost) },
          });
          await this.stock.record(
            tx,
            {
              type: ErpMovementType.RECEIVE,
              productId: p.id,
              toLocationId: wh.id,
              qty: r.qty,
              unitCost: line.unitCost,
              purchaseRef: po.number,
              reference: dto.reference ?? po.number,
            },
            actor,
          );
        }
        await tx.erpPurchaseLine.update({
          where: { id: line.id },
          data: { receivedQty: rupees(P(line.receivedQty) + qty) },
        });
      }
      const lines = await tx.erpPurchaseLine.findMany({ where: { poId: id } });
      const done = lines.every((l) => P(l.receivedQty) >= P(l.qty));
      const after = await tx.erpPurchaseOrder.update({
        where: { id },
        data: { status: done ? ErpPoStatus.RECEIVED : ErpPoStatus.PARTIAL },
      });
      await erpAudit(tx, actor, {
        entity: 'purchase-order',
        entityId: id,
        action: 'receive',
        after: {
          lines: dto.lines,
          reference: dto.reference,
          status: after.status,
        },
      });
      return after;
    });
  }

  // ---------- bills ----------
  private async billBalances(tx: Tx, ids: string[]) {
    if (!ids.length) return new Map<string, number>();
    const paid = await tx.erpVendorPayment.groupBy({
      by: ['billId'],
      where: { billId: { in: ids } },
      _sum: { amount: true, tds: true },
    });
    return new Map(
      paid.map((p) => [p.billId!, P(p._sum.amount) + P(p._sum.tds)]),
    );
  }

  async bills(q: { vendorId?: string; status?: string; page?: string }) {
    const where: Prisma.ErpVendorBillWhereInput = {
      ...(q.vendorId ? { vendorId: q.vendorId } : {}),
      ...(q.status ? { status: q.status as ErpBillStatus } : {}),
    };
    const page = Math.max(1, Number(q.page) || 1);
    const [items, total] = await Promise.all([
      this.db.erpVendorBill.findMany({
        where,
        include: {
          vendor: { select: { id: true, name: true } },
          po: { select: { id: true, number: true } },
        },
        orderBy: [{ billDate: 'desc' }, { createdAt: 'desc' }],
        skip: (page - 1) * PAGE,
        take: PAGE,
      }),
      this.db.erpVendorBill.count({ where }),
    ]);
    const paid = await this.billBalances(
      this.db,
      items.map((b) => b.id),
    );
    return {
      items: items.map((b) => ({
        ...b,
        paid: rupees(paid.get(b.id) ?? 0),
        balance:
          b.status === ErpBillStatus.OPEN
            ? rupees(P(b.total) - (paid.get(b.id) ?? 0))
            : '0.00',
      })),
      total,
      page,
      pageSize: PAGE,
    };
  }

  async createBill(dto: BillDto, actor: ErpActor) {
    try {
      return await this.db.$transaction(async (tx) => {
        const { vendor, intra } = await this.intra(tx, dto.vendorId);
        if (dto.poId) {
          const po = await tx.erpPurchaseOrder.findUnique({
            where: { id: dto.poId },
          });
          if (po?.vendorId !== vendor.id)
            throw new BadRequestException(
              'That purchase order is from another vendor',
            );
        }
        const taxable = toInt(String(dto.taxable));
        const tax = toInt(String(dto.taxAmount));
        const split = splitTax(tax, intra);
        const billDate = day(dto.billDate);
        const b = await tx.erpVendorBill.create({
          data: {
            vendorId: vendor.id,
            poId: dto.poId ?? null,
            billNumber: dto.billNumber.trim(),
            billDate,
            dueDate: dto.dueDate
              ? day(dto.dueDate)
              : addDays(billDate, vendor.paymentTermsDays),
            taxable: rupees(taxable),
            cgst: rupees(split.cgst),
            sgst: rupees(split.sgst),
            igst: rupees(split.igst),
            total: rupees(taxable + tax),
            notes: dto.notes ?? null,
            actorLmsUserId: actor.lmsUserId,
          },
        });
        if (P(b.total) <= 0)
          throw new BadRequestException('A bill total must be above zero');
        await erpAudit(tx, actor, {
          entity: 'vendor-bill',
          entityId: b.id,
          action: 'create',
          after: b,
        });
        return b;
      });
    } catch (e) {
      if (isDup(e))
        throw new ConflictException(
          `Bill ${dto.billNumber} from this vendor is already recorded`,
        );
      throw e;
    }
  }

  cancelBill(id: string, reason: string, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "ErpVendorBill" WHERE id = ${id} FOR UPDATE`;
      const b = await tx.erpVendorBill.findUnique({ where: { id } });
      if (!b) throw new NotFoundException('Bill not found');
      if (b.status !== ErpBillStatus.OPEN)
        throw new BadRequestException('Already cancelled');
      if ((await this.billBalances(tx, [id])).get(id))
        throw new BadRequestException(
          'Reverse the payments against this bill first',
        );
      const after = await tx.erpVendorBill.update({
        where: { id },
        data: { status: ErpBillStatus.CANCELLED, cancelReason: reason },
      });
      await erpAudit(tx, actor, {
        entity: 'vendor-bill',
        entityId: id,
        action: 'cancel',
        reason,
        before: b,
        after,
      });
      return after;
    });
  }

  // ---------- vendor payments ----------
  listVendorPayments(q: { vendorId?: string; page?: string }) {
    const where: Prisma.ErpVendorPaymentWhereInput = q.vendorId
      ? { vendorId: q.vendorId }
      : {};
    const page = Math.max(1, Number(q.page) || 1);
    return Promise.all([
      this.db.erpVendorPayment.findMany({
        where,
        include: {
          vendor: { select: { id: true, name: true } },
          bill: { select: { id: true, billNumber: true } },
          reversedBy: { select: { id: true, number: true } },
        },
        orderBy: [{ paidOn: 'desc' }, { createdAt: 'desc' }],
        skip: (page - 1) * PAGE,
        take: PAGE,
      }),
      this.db.erpVendorPayment.count({ where }),
    ]).then(([items, total]) => ({ items, total, page, pageSize: PAGE }));
  }

  payVendor(dto: VendorPaymentDto, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const vendor = await tx.erpVendor.findUnique({
        where: { id: dto.vendorId },
      });
      if (!vendor) throw new NotFoundException('Vendor not found');
      if (dto.billId) {
        await tx.$queryRaw`SELECT id FROM "ErpVendorBill" WHERE id = ${dto.billId} FOR UPDATE`;
        const bill = await tx.erpVendorBill.findUnique({
          where: { id: dto.billId },
        });
        if (bill?.vendorId !== vendor.id || bill.status !== ErpBillStatus.OPEN)
          throw new BadRequestException(
            "Choose one of this vendor's open bills",
          );
        const owed =
          P(bill.total) -
          ((await this.billBalances(tx, [bill.id])).get(bill.id) ?? 0);
        const settles = toInt(String(dto.amount)) + toInt(String(dto.tds ?? 0));
        if (settles > owed)
          throw new BadRequestException(
            `Bill ${bill.billNumber} only has ${rupees(owed)} outstanding`,
          );
      }
      const paidOn = day(dto.paidOn);
      const p = await tx.erpVendorPayment.create({
        data: {
          number: await nextDocNumber(tx, 'VPAY', paidOn),
          vendorId: vendor.id,
          billId: dto.billId ?? null,
          paidOn,
          amount: String(dto.amount),
          tds: String(dto.tds ?? 0),
          mode: dto.mode,
          reference: dto.reference ?? null,
          notes: dto.notes ?? null,
          actorLmsUserId: actor.lmsUserId,
        },
      });
      await erpAudit(tx, actor, {
        entity: 'vendor-payment',
        entityId: p.id,
        action: 'record',
        after: p,
      });
      return p;
    });
  }

  reverseVendorPayment(id: string, reason: string, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "ErpVendorPayment" WHERE id = ${id} FOR UPDATE`;
      const p = await tx.erpVendorPayment.findUnique({
        where: { id },
        include: { reversedBy: { select: { id: true } } },
      });
      if (!p) throw new NotFoundException('Payment not found');
      if (p.reversesId)
        throw new BadRequestException('A reversal cannot be reversed');
      if (p.reversedBy) throw new BadRequestException('Already reversed');
      const r = await tx.erpVendorPayment.create({
        data: {
          number: `${p.number}-R`,
          vendorId: p.vendorId,
          billId: p.billId,
          paidOn: day(),
          amount: p.amount.neg(),
          tds: p.tds.neg(),
          mode: p.mode,
          reference: p.reference,
          notes: reason,
          reversesId: p.id,
          actorLmsUserId: actor.lmsUserId,
        },
      });
      await erpAudit(tx, actor, {
        entity: 'vendor-payment',
        entityId: p.id,
        action: 'reverse',
        reason,
        after: r,
      });
      return r;
    });
  }

  /** What we owe each vendor: open bills aged by due date, minus payments not tied to a bill. */
  async payables(today = new Date()) {
    const [bills, loose, vendors] = await Promise.all([
      this.db.erpVendorBill.findMany({
        where: { status: ErpBillStatus.OPEN },
        select: { id: true, vendorId: true, dueDate: true, total: true },
      }),
      this.db.erpVendorPayment.groupBy({
        by: ['vendorId'],
        where: { billId: null },
        _sum: { amount: true, tds: true },
      }),
      this.db.erpVendor.findMany({ select: { id: true, name: true } }),
    ]);
    const paid = await this.billBalances(
      this.db,
      bills.map((b) => b.id),
    );
    type Row = {
      vendorId: string;
      name: string;
      outstanding: number;
      overdue: number;
      advance: number;
      openBills: number;
    } & Record<AgeBucket, number>;
    const rows = new Map<string, Row>();
    const row = (id: string) => {
      if (!rows.has(id)) {
        const r = {
          vendorId: id,
          name: vendors.find((v) => v.id === id)?.name ?? '?',
          outstanding: 0,
          overdue: 0,
          advance: 0,
          openBills: 0,
        } as Row;
        AGE_BUCKETS.forEach((b) => (r[b] = 0));
        rows.set(id, r);
      }
      return rows.get(id)!;
    };
    for (const b of bills) {
      const bal = P(b.total) - (paid.get(b.id) ?? 0);
      if (bal === 0) continue;
      const r = row(b.vendorId);
      const k = ageBucket(b.dueDate, today);
      r[k] += bal;
      r.outstanding += bal;
      r.openBills += 1;
      if (k !== 'notDue') r.overdue += bal;
    }
    for (const l of loose) {
      const v = P(l._sum.amount) + P(l._sum.tds);
      if (v) row(l.vendorId).advance += v;
    }
    const keys = ['outstanding', 'overdue', 'advance', ...AGE_BUCKETS] as const;
    const list = [...rows.values()].sort(
      (a, b) => b.outstanding - a.outstanding,
    );
    return {
      vendors: list.map((r) => ({
        ...r,
        ...Object.fromEntries(keys.map((k) => [k, rupees(r[k])])),
      })),
      totals: Object.fromEntries(
        keys.map((k) => [k, rupees(list.reduce((s, r) => s + r[k], 0))]),
      ),
    };
  }
}
