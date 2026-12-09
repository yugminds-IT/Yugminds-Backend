import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  ErpDocKind as K,
  ErpDocStatus as S,
  ErpMovementType,
  ErpProductType,
  Prisma,
} from '@prisma/client';
import { DatabaseService } from '../../database/database.service';
import { ErpActor } from '../access/erp.guard';
import { erpAudit, nextDocNumber, Tx } from '../audit';
import { computeGst, rupees, stateCodeFor, toInt } from '../finance/gst';
import { StockService } from '../inventory/stock.service';
import { invoiceBalances } from './ledger';
import { CreditNoteDto, SalesDocDto, SalesLineDto } from './sales.dto';

const PAGE = 50;
const SERIES: Record<K, string> = {
  QUOTATION: 'QTN',
  INVOICE: 'INV',
  CREDIT_NOTE: 'CN',
};
const day = (iso?: string) =>
  iso ? new Date(`${iso.slice(0, 10)}T00:00:00Z`) : todayUtc();
const todayUtc = () => {
  // Calendar date in IST, stored as a UTC-midnight DATE.
  const ist = new Date(Date.now() + 330 * 60_000);
  return new Date(
    Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()),
  );
};
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);

type LineRow = Omit<Prisma.ErpSalesLineCreateManyInput, 'docId'>;

@Injectable()
export class SalesService {
  constructor(
    private readonly db: DatabaseService,
    private readonly stock: StockService,
  ) {}

  // ---------- helpers ----------

  /** Company vs school state → CGST/SGST or IGST. Missing codes only block issuing. */
  private async taxContext(tx: Tx, erpSchoolId: string) {
    const [settings, school] = await Promise.all([
      tx.erpSettings.findUnique({ where: { id: 1 } }),
      tx.erpSchool.findUnique({ where: { id: erpSchoolId } }),
    ]);
    if (!school) throw new NotFoundException('School not found');
    const pos = school.stateCode ?? stateCodeFor(school.state);
    const home = settings?.stateCode ?? null;
    return {
      settings,
      school,
      pos,
      home,
      intra: !home || !pos || home === pos,
    };
  }

  /** Fill product defaults, run the GST maths, return line rows + doc totals. */
  private async priceLines(tx: Tx, input: SalesLineDto[], intra: boolean) {
    const ids = input.map((l) => l.productId).filter((x): x is string => !!x);
    const products = ids.length
      ? await tx.erpProduct.findMany({ where: { id: { in: ids } } })
      : [];
    const filled = input.map((l) => {
      const p = l.productId
        ? products.find((x) => x.id === l.productId)
        : undefined;
      if (l.productId && !p) throw new NotFoundException('Product not found');
      if (p && !p.isActive)
        throw new BadRequestException(`${p.name} is archived`);
      const description = l.description?.trim() || p?.name;
      if (!description)
        throw new BadRequestException(
          'Each line needs a product or a description',
        );
      return {
        productId: p?.id ?? null,
        description,
        hsnSac: l.hsnSac ?? p?.hsnSac ?? null,
        unit: l.unit ?? p?.unit ?? 'pcs',
        qty: String(l.qty),
        unitPrice: String(l.unitPrice ?? p?.salePrice ?? 0),
        discountPct: String(l.discountPct ?? 0),
        gstRate: String(l.gstRate ?? p?.gstRate ?? 18),
      };
    });
    const g = computeGst(filled, intra);
    const rows: LineRow[] = filled.map((l, i) => ({
      ...l,
      position: i,
      taxable: rupees(g.lines[i].taxable),
      cgst: rupees(g.lines[i].cgst),
      sgst: rupees(g.lines[i].sgst),
      igst: rupees(g.lines[i].igst),
      total: rupees(g.lines[i].total),
    }));
    const totals = {
      intraState: intra,
      taxable: rupees(g.taxable),
      cgst: rupees(g.cgst),
      sgst: rupees(g.sgst),
      igst: rupees(g.igst),
      roundOff: rupees(g.roundOff),
      total: rupees(g.total),
    };
    return { rows, totals };
  }

  private async eventRef(tx: Tx, id?: string | null) {
    if (!id) return null;
    if (!(await tx.erpEvent.count({ where: { id } })))
      throw new NotFoundException('Event not found');
    return id;
  }

  private async load(tx: Tx, id: string) {
    const d = await tx.erpSalesDoc.findUnique({
      where: { id },
      include: { lines: true },
    });
    if (!d) throw new NotFoundException('Document not found');
    return d;
  }

  // ---------- read ----------

  async list(q: {
    kind?: string;
    status?: string;
    erpSchoolId?: string;
    search?: string;
    from?: string;
    to?: string;
    page?: string;
  }) {
    const where: Prisma.ErpSalesDocWhereInput = {
      ...(q.kind ? { kind: q.kind as K } : {}),
      ...(q.status ? { status: q.status as S } : {}),
      ...(q.erpSchoolId ? { erpSchoolId: q.erpSchoolId } : {}),
      ...(q.search
        ? {
            OR: [
              { number: { contains: q.search, mode: 'insensitive' } },
              {
                erpSchool: {
                  name: { contains: q.search, mode: 'insensitive' },
                },
              },
            ],
          }
        : {}),
      ...(q.from || q.to
        ? {
            issueDate: {
              ...(q.from ? { gte: day(q.from) } : {}),
              ...(q.to ? { lte: day(q.to) } : {}),
            },
          }
        : {}),
    };
    const page = Math.max(1, Number(q.page) || 1);
    const [items, total] = await Promise.all([
      this.db.erpSalesDoc.findMany({
        where,
        include: { erpSchool: { select: { id: true, name: true } } },
        orderBy: [{ issueDate: 'desc' }, { createdAt: 'desc' }],
        skip: (page - 1) * PAGE,
        take: PAGE,
      }),
      this.db.erpSalesDoc.count({ where }),
    ]);
    const bal = await invoiceBalances(
      this.db,
      items
        .filter((d) => d.kind === K.INVOICE && d.status === S.ISSUED)
        .map((d) => d.id),
    );
    return {
      items: items.map((d) => ({
        ...d,
        balance: bal.has(d.id) ? rupees(bal.get(d.id)!.balance) : null,
      })),
      total,
      page,
      pageSize: PAGE,
    };
  }

  async get(id: string) {
    const d = await this.db.erpSalesDoc.findUnique({
      where: { id },
      include: {
        lines: { orderBy: { position: 'asc' } },
        erpSchool: true,
        sourceDoc: { select: { id: true, kind: true, number: true } },
        derivedDocs: {
          select: {
            id: true,
            kind: true,
            number: true,
            status: true,
            total: true,
            issueDate: true,
          },
        },
        allocations: {
          include: {
            payment: {
              select: { id: true, number: true, receivedOn: true, mode: true },
            },
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });
    if (!d) throw new NotFoundException('Document not found');
    let credited: Record<string, string> = {};
    if (d.kind === K.INVOICE) {
      // Quantity already credited per invoice line (for the credit-note form).
      const rows = await this.db.erpSalesLine.groupBy({
        by: ['sourceLineId'],
        where: {
          sourceLineId: { in: d.lines.map((l) => l.id) },
          doc: { status: S.ISSUED, kind: K.CREDIT_NOTE },
        },
        _sum: { qty: true },
      });
      credited = Object.fromEntries(
        rows.map((r) => [r.sourceLineId!, r._sum.qty?.toString() ?? '0']),
      );
    }
    const bal =
      d.kind === K.INVOICE && d.status === S.ISSUED
        ? (await invoiceBalances(this.db, [d.id])).get(d.id)
        : undefined;
    return {
      ...d,
      creditedQty: credited,
      balance: bal ? rupees(bal.balance) : null,
      paid: bal ? rupees(bal.paid) : null,
      credited: bal ? rupees(bal.credited) : null,
    };
  }

  // ---------- drafts ----------

  create(dto: SalesDocDto, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const { school, intra } = await this.taxContext(tx, dto.erpSchoolId);
      if (school.lmsDeleted)
        throw new BadRequestException('This school was removed from the LMS');
      const { rows, totals } = await this.priceLines(tx, dto.lines, intra);
      const issueDate = day(dto.issueDate);
      const doc = await tx.erpSalesDoc.create({
        data: {
          kind: dto.kind,
          number:
            dto.kind === K.QUOTATION
              ? await nextDocNumber(tx, SERIES.QUOTATION, issueDate)
              : null,
          erpSchoolId: school.id,
          issueDate,
          dueDate: dto.dueDate ? day(dto.dueDate) : null,
          stockLocationId:
            dto.kind === K.INVOICE ? (dto.stockLocationId ?? null) : null,
          eventRef: await this.eventRef(tx, dto.eventRef),
          notes: dto.notes ?? null,
          terms: dto.terms ?? null,
          createdByLmsUserId: actor.lmsUserId,
          ...totals,
          lines: { createMany: { data: rows } },
        },
      });
      await erpAudit(tx, actor, {
        entity: 'sales',
        entityId: doc.id,
        action: 'create',
        after: { ...doc, lines: rows },
      });
      return doc;
    });
  }

  /** Edit a draft (or a quotation that hasn't been converted). Lines are replaced. */
  update(id: string, dto: SalesDocDto, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const before = await this.load(tx, id);
      const editable =
        before.status === S.DRAFT ||
        (before.kind === K.QUOTATION &&
          (before.status === S.ISSUED || before.status === S.ACCEPTED));
      if (!editable)
        throw new BadRequestException(
          'Only drafts and open quotations can be edited',
        );
      if (dto.kind !== before.kind)
        throw new BadRequestException('The document type cannot change');
      const { intra } = await this.taxContext(tx, dto.erpSchoolId);
      const { rows, totals } = await this.priceLines(tx, dto.lines, intra);
      await tx.erpSalesLine.deleteMany({ where: { docId: id } });
      await tx.erpSalesLine.createMany({
        data: rows.map((r) => ({ ...r, docId: id })),
      });
      const after = await tx.erpSalesDoc.update({
        where: { id },
        data: {
          erpSchoolId: dto.erpSchoolId,
          issueDate: day(dto.issueDate),
          dueDate: dto.dueDate ? day(dto.dueDate) : null,
          stockLocationId:
            before.kind === K.INVOICE ? (dto.stockLocationId ?? null) : null,
          eventRef: await this.eventRef(tx, dto.eventRef),
          notes: dto.notes ?? null,
          terms: dto.terms ?? null,
          ...totals,
        },
      });
      await erpAudit(tx, actor, {
        entity: 'sales',
        entityId: id,
        action: 'update',
        before,
        after: { ...after, lines: rows },
      });
      return after;
    });
  }

  /** Discard an unnumbered draft invoice (nothing financial happened yet). */
  discard(id: string, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const d = await this.load(tx, id);
      if (d.status !== S.DRAFT || d.number)
        throw new BadRequestException(
          'Only unnumbered drafts can be discarded',
        );
      await tx.erpSalesDoc.delete({ where: { id } });
      await erpAudit(tx, actor, {
        entity: 'sales',
        entityId: id,
        action: 'discard',
        before: d,
      });
      return { ok: true };
    });
  }

  // ---------- lifecycle ----------

  /**
   * Quotation: mark sent. Invoice: freeze it — final GST split from the place
   * of supply, billing snapshot, next INV number, and (if a warehouse is set)
   * the stocked lines leave that warehouse for the school.
   */
  issue(id: string, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const d = await this.load(tx, id);
      if (d.status !== S.DRAFT)
        throw new BadRequestException('Only drafts can be issued');
      if (d.kind === K.QUOTATION) {
        const after = await tx.erpSalesDoc.update({
          where: { id },
          data: { status: S.ISSUED, issuedAt: new Date() },
        });
        await erpAudit(tx, actor, {
          entity: 'sales',
          entityId: id,
          action: 'send',
        });
        return after;
      }
      const { settings, school, pos, intra } = await this.taxContext(
        tx,
        d.erpSchoolId,
      );
      // Company name / GST state codes are optional for now: missing ones just mean
      // no place-of-supply and an intra-state split (0% GST contracts are unaffected).
      if (school.lmsDeleted)
        throw new BadRequestException('This school was removed from the LMS');

      // Re-price with the final intra/inter decision (draft may have assumed intra).
      const { rows, totals } = await this.priceLines(
        tx,
        d.lines
          .sort((a, b) => a.position - b.position)
          .map((l) => ({
            productId: l.productId ?? undefined,
            description: l.description,
            hsnSac: l.hsnSac ?? undefined,
            unit: l.unit,
            qty: Number(l.qty),
            unitPrice: Number(l.unitPrice),
            discountPct: Number(l.discountPct),
            gstRate: Number(l.gstRate),
          })),
        intra,
      );
      if (toInt(totals.total) <= 0)
        throw new BadRequestException('An invoice total must be above zero');
      await tx.erpSalesLine.deleteMany({ where: { docId: id } });
      await tx.erpSalesLine.createMany({
        data: rows.map((r) => ({ ...r, docId: id })),
      });

      const number = await nextDocNumber(tx, SERIES.INVOICE, d.issueDate);
      const after = await tx.erpSalesDoc.update({
        where: { id },
        data: {
          status: S.ISSUED,
          number,
          issuedAt: new Date(),
          dueDate: d.dueDate ?? addDays(d.issueDate, school.paymentTermsDays),
          billingName: school.billingName || school.name,
          billingAddress: school.billingAddress,
          buyerGstin: school.gstin,
          buyerEmail: school.billingEmail || school.contactEmail,
          buyerPhone: school.billingPhone || school.contactPhone,
          buyerPan: school.pan,
          placeOfSupply: pos,
          terms: d.terms ?? settings?.invoiceTerms,
          ...totals,
        },
      });

      if (d.stockLocationId)
        await this.moveStock(tx, after, rows, 'out', d.stockLocationId, actor);
      await erpAudit(tx, actor, {
        entity: 'sales',
        entityId: id,
        action: 'issue',
        before: d,
        after,
      });
      return after;
    });
  }

  /** Stocked lines (products/kits) leave the warehouse for the school, or come back. */
  private async moveStock(
    tx: Tx,
    doc: { number: string | null; erpSchoolId: string },
    rows: {
      productId?: string | null;
      qty: { toString(): string } | string | number;
    }[],
    dir: 'out' | 'back',
    warehouseId: string,
    actor: ErpActor,
  ) {
    const school = await this.stock.schoolLocation(tx, doc.erpSchoolId);
    const ids = rows.map((r) => r.productId).filter((x): x is string => !!x);
    const products = await tx.erpProduct.findMany({
      where: { id: { in: ids } },
    });
    for (const r of rows) {
      const p = products.find((x) => x.id === r.productId);
      if (!p || p.type === ErpProductType.SERVICE) continue;
      const qty = Number(r.qty.toString());
      if (!Number.isInteger(qty))
        throw new BadRequestException(
          `${p.name}: stocked quantities must be whole numbers`,
        );
      await this.stock.record(
        tx,
        dir === 'out'
          ? {
              type: ErpMovementType.ISSUE_SOLD,
              productId: p.id,
              fromLocationId: warehouseId,
              toLocationId: school.id,
              qty,
              invoiceRef: doc.number,
              reference: doc.number,
            }
          : {
              type: ErpMovementType.RETURN,
              productId: p.id,
              fromLocationId: school.id,
              toLocationId: warehouseId,
              qty,
              invoiceRef: doc.number,
              reference: doc.number,
            },
        actor,
      );
    }
  }

  setQuoteStatus(id: string, status: 'ACCEPTED' | 'DECLINED', actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const d = await this.load(tx, id);
      if (
        d.kind !== K.QUOTATION ||
        (d.status !== S.ISSUED &&
          d.status !== S.ACCEPTED &&
          d.status !== S.DRAFT)
      )
        throw new BadRequestException(
          'Only open quotations can be accepted or declined',
        );
      const after = await tx.erpSalesDoc.update({
        where: { id },
        data: { status },
      });
      await erpAudit(tx, actor, {
        entity: 'sales',
        entityId: id,
        action: status.toLowerCase(),
      });
      return after;
    });
  }

  /** Quotation → a new draft invoice with the same lines. */
  convert(id: string, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const q = await this.load(tx, id);
      if (
        q.kind !== K.QUOTATION ||
        q.status === S.CONVERTED ||
        q.status === S.DECLINED
      )
        throw new BadRequestException('Only open quotations can be converted');
      const inv = await tx.erpSalesDoc.create({
        data: {
          kind: K.INVOICE,
          erpSchoolId: q.erpSchoolId,
          sourceDocId: q.id,
          eventRef: q.eventRef,
          issueDate: todayUtc(),
          notes: q.notes,
          terms: q.terms,
          intraState: q.intraState,
          taxable: q.taxable,
          cgst: q.cgst,
          sgst: q.sgst,
          igst: q.igst,
          roundOff: q.roundOff,
          total: q.total,
          createdByLmsUserId: actor.lmsUserId,
          lines: {
            createMany: {
              data: q.lines.map(({ id: _id, docId: _d, ...l }) => l),
            },
          },
        },
      });
      await tx.erpSalesDoc.update({
        where: { id },
        data: { status: S.CONVERTED },
      });
      await erpAudit(tx, actor, {
        entity: 'sales',
        entityId: id,
        action: 'convert',
        after: { invoiceId: inv.id },
      });
      return inv;
    });
  }

  /**
   * Cancel an issued invoice that nothing has settled yet (no payments, no
   * credit notes). Its stock movements are reversed. Otherwise use a credit note.
   */
  cancel(id: string, reason: string, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const d = await this.load(tx, id);
      if (d.kind !== K.INVOICE || d.status !== S.ISSUED)
        throw new BadRequestException('Only issued invoices can be cancelled');
      const bal = (await invoiceBalances(tx, [id])).get(id)!;
      if (bal.paid !== 0 || bal.credited !== 0)
        throw new BadRequestException(
          'This invoice has payments or credit notes. Reverse the payments first, or issue a credit note instead.',
        );
      const after = await tx.erpSalesDoc.update({
        where: { id },
        data: {
          status: S.CANCELLED,
          cancelReason: reason,
          cancelledAt: new Date(),
        },
      });
      const moves = await tx.erpStockMovement.findMany({
        where: {
          invoiceRef: d.number,
          type: ErpMovementType.ISSUE_SOLD,
          reversedBy: null,
        },
      });
      for (const m of moves)
        await this.stock.reverseIn(
          tx,
          m.id,
          `Invoice ${d.number} cancelled: ${reason}`,
          actor,
        );
      await erpAudit(tx, actor, {
        entity: 'sales',
        entityId: id,
        action: 'cancel',
        reason,
        before: d,
        after,
      });
      return after;
    });
  }

  /** Credit (part of) an issued invoice — returns, discounts after the fact, errors. */
  creditNote(invoiceId: string, dto: CreditNoteDto, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      // Lock the invoice so two credit notes can't over-credit it concurrently.
      await tx.$queryRaw`SELECT id FROM "ErpSalesDoc" WHERE id = ${invoiceId} FOR UPDATE`;
      const inv = await this.load(tx, invoiceId);
      if (inv.kind !== K.INVOICE || inv.status !== S.ISSUED)
        throw new BadRequestException(
          'Credit notes can only be raised on issued invoices',
        );
      const already = await tx.erpSalesLine.groupBy({
        by: ['sourceLineId'],
        where: {
          sourceLineId: { in: inv.lines.map((l) => l.id) },
          doc: { status: S.ISSUED, kind: K.CREDIT_NOTE },
        },
        _sum: { qty: true },
      });
      const seen = new Set<string>();
      const input = dto.lines.map((cl) => {
        const src = inv.lines.find((l) => l.id === cl.sourceLineId);
        if (!src)
          throw new BadRequestException('Line does not belong to this invoice');
        if (seen.has(src.id))
          throw new BadRequestException('Each invoice line can appear once');
        seen.add(src.id);
        const done = toInt(
          already
            .find((a) => a.sourceLineId === src.id)
            ?._sum.qty?.toString() ?? '0',
        );
        if (done + toInt(String(cl.qty)) > toInt(src.qty.toString()))
          throw new BadRequestException(
            `"${src.description}": only ${rupees(toInt(src.qty.toString()) - done)} left to credit`,
          );
        return { src, qty: cl.qty };
      });
      const { rows, totals } = await this.priceLines(
        tx,
        input.map(({ src, qty }) => ({
          description: src.description,
          hsnSac: src.hsnSac ?? undefined,
          unit: src.unit,
          qty,
          unitPrice: Number(src.unitPrice),
          discountPct: Number(src.discountPct),
          gstRate: Number(src.gstRate),
        })),
        inv.intraState,
      );
      const today = todayUtc();
      const cn = await tx.erpSalesDoc.create({
        data: {
          kind: K.CREDIT_NOTE,
          erpSchoolId: inv.erpSchoolId,
          sourceDocId: inv.id,
          issueDate: today,
          billingName: inv.billingName,
          billingAddress: inv.billingAddress,
          buyerGstin: inv.buyerGstin,
          buyerEmail: inv.buyerEmail,
          buyerPhone: inv.buyerPhone,
          buyerPan: inv.buyerPan,
          placeOfSupply: inv.placeOfSupply,
          reason: dto.reason,
          stockLocationId: dto.restockLocationId ?? null,
          createdByLmsUserId: actor.lmsUserId,
          ...totals,
          lines: {
            createMany: {
              data: rows.map((r, i) => ({
                ...r,
                productId: input[i].src.productId,
                sourceLineId: input[i].src.id,
              })),
            },
          },
        },
      });
      const issued = await tx.erpSalesDoc.update({
        where: { id: cn.id },
        data: {
          status: S.ISSUED,
          number: await nextDocNumber(tx, SERIES.CREDIT_NOTE, today),
          issuedAt: new Date(),
        },
      });
      if (dto.restockLocationId)
        await this.moveStock(
          tx,
          { number: issued.number, erpSchoolId: inv.erpSchoolId },
          input.map((x) => ({ productId: x.src.productId, qty: x.qty })),
          'back',
          dto.restockLocationId,
          actor,
        );
      await erpAudit(tx, actor, {
        entity: 'sales',
        entityId: cn.id,
        action: 'credit-note',
        reason: dto.reason,
        after: { ...issued, invoice: inv.number },
      });
      return issued;
    });
  }
}
