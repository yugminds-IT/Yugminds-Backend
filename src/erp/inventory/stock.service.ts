import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  ErpLocationKind,
  ErpMovementType as T,
  ErpProductType,
  Prisma,
} from '@prisma/client';
import { DatabaseService } from '../../database/database.service';
import { ErpActor } from '../access/erp.guard';
import { ErpPerm } from '../access/permissions';
import { Tx } from '../audit';

/** Which side(s) each movement type must have: [from, to]. */
const SHAPE: Record<Exclude<T, 'REVERSAL'>, [boolean, boolean]> = {
  RECEIVE: [false, true],
  ISSUE_SOLD: [true, true],
  ISSUE_LOAN: [true, true],
  RETURN: [true, true],
  TRANSFER: [true, true],
  ADJUST_IN: [false, true],
  ADJUST_OUT: [true, false],
  DAMAGE: [true, false],
  CONSUME: [true, false],
  ASSEMBLE_OUT: [true, false],
  ASSEMBLE_IN: [false, true],
};

/** Corrections need the stronger permission. */
export const permForMovement = (t: T): ErpPerm =>
  (
    ['ADJUST_IN', 'ADJUST_OUT', 'DAMAGE', 'CONSUME', 'REVERSAL'] as T[]
  ).includes(t)
    ? 'stock.adjust'
    : 'stock.move';

export interface MovementInput {
  type: T;
  productId: string;
  fromLocationId?: string | null;
  toLocationId?: string | null;
  qty: number;
  unitCost?: number | string | Prisma.Decimal;
  reference?: string | null;
  reason?: string | null;
  invoiceRef?: string | null;
  purchaseRef?: string | null;
  eventRef?: string | null;
  reversesId?: string;
}

@Injectable()
export class StockService {
  constructor(private readonly db: DatabaseService) {}

  /** `erpSchoolId` shortcut: issues go TO the school's location, returns come FROM it. */
  move(input: MovementInput, actor: ErpActor, erpSchoolId?: string) {
    return this.db.$transaction(async (tx) => {
      if (!erpSchoolId) return this.record(tx, input, actor);
      const loc = await this.schoolLocation(tx, erpSchoolId);
      const side =
        input.type === T.RETURN
          ? { fromLocationId: loc.id }
          : { toLocationId: loc.id };
      return this.record(tx, { ...input, ...side }, actor);
    });
  }

  /**
   * The one write path for stock: appends a ledger row and moves the cached
   * levels in the same transaction. Over-drawing a location fails (the
   * conditional decrement is atomic, so concurrent issues can't go negative).
   */
  async record(tx: Tx, m: MovementInput, actor: Pick<ErpActor, 'lmsUserId'>) {
    if (!Number.isInteger(m.qty) || m.qty <= 0)
      throw new BadRequestException('Quantity must be a positive whole number');
    const from = m.fromLocationId || null;
    const to = m.toLocationId || null;
    if (m.type !== T.REVERSAL) {
      const [needFrom, needTo] = SHAPE[m.type];
      if (needFrom !== !!from || needTo !== !!to)
        throw new BadRequestException(
          `${m.type} needs ${[needFrom && 'a source', needTo && 'a destination'].filter(Boolean).join(' and ')} location only`,
        );
    }
    if (from && from === to)
      throw new BadRequestException('Source and destination are the same');

    const product = await tx.erpProduct.findUnique({
      where: { id: m.productId },
    });
    if (!product) throw new NotFoundException('Product not found');
    if (product.type === ErpProductType.SERVICE)
      throw new BadRequestException('Services are not stocked');
    if (!product.isActive && m.type !== T.REVERSAL && m.type !== T.RETURN)
      throw new BadRequestException(`${product.name} is archived`);

    const ids = [from, to].filter((x): x is string => !!x);
    const locs = await tx.erpLocation.findMany({ where: { id: { in: ids } } });
    const loc = (id: string | null) => locs.find((l) => l.id === id);
    if (locs.length !== ids.length)
      throw new NotFoundException('Location not found');
    if (
      (m.type === T.ISSUE_SOLD || m.type === T.ISSUE_LOAN) &&
      loc(to)?.kind !== ErpLocationKind.SCHOOL
    )
      throw new BadRequestException('Kits can only be issued to a school');
    if (m.type === T.RETURN && loc(from)?.kind !== ErpLocationKind.SCHOOL)
      throw new BadRequestException('Returns come from a school');

    if (from) {
      const { count } = await tx.erpStockLevel.updateMany({
        where: { productId: product.id, locationId: from, qty: { gte: m.qty } },
        data: { qty: { decrement: m.qty } },
      });
      if (!count) {
        const lvl = await tx.erpStockLevel.findUnique({
          where: {
            productId_locationId: { productId: product.id, locationId: from },
          },
        });
        throw new BadRequestException(
          `Only ${lvl?.qty ?? 0} ${product.unit} of ${product.name} at ${loc(from)!.name}`,
        );
      }
    }
    if (to) {
      await tx.erpStockLevel.upsert({
        where: {
          productId_locationId: { productId: product.id, locationId: to },
        },
        create: { productId: product.id, locationId: to, qty: m.qty },
        update: { qty: { increment: m.qty } },
      });
    }
    return tx.erpStockMovement.create({
      data: {
        type: m.type,
        productId: product.id,
        fromLocationId: from,
        toLocationId: to,
        qty: m.qty,
        unitCost: m.unitCost ?? product.costPrice,
        reference: m.reference ?? null,
        reason: m.reason ?? null,
        invoiceRef: m.invoiceRef ?? null,
        purchaseRef: m.purchaseRef ?? null,
        eventRef: m.eventRef ?? null,
        reversesId: m.reversesId,
        actorLmsUserId: actor.lmsUserId,
      },
    });
  }

  /** Undo a movement by appending its mirror image (the original stays in the ledger). */
  reverse(id: string, reason: string, actor: ErpActor) {
    return this.db.$transaction((tx) => this.reverseIn(tx, id, reason, actor));
  }

  /** `reverse` inside a caller's transaction (e.g. cancelling an invoice). */
  async reverseIn(
    tx: Tx,
    id: string,
    reason: string,
    actor: Pick<ErpActor, 'lmsUserId'>,
  ) {
    const orig = await tx.erpStockMovement.findUnique({
      where: { id },
      include: { reversedBy: { select: { id: true } } },
    });
    if (!orig) throw new NotFoundException('Movement not found');
    if (orig.type === T.REVERSAL)
      throw new BadRequestException(
        'A reversal cannot be reversed; record a new movement instead',
      );
    if (orig.reversedBy) throw new BadRequestException('Already reversed');
    return this.record(
      tx,
      {
        type: T.REVERSAL,
        productId: orig.productId,
        fromLocationId: orig.toLocationId,
        toLocationId: orig.fromLocationId,
        qty: orig.qty,
        unitCost: orig.unitCost,
        reason,
        reference: orig.reference,
        invoiceRef: orig.invoiceRef,
        purchaseRef: orig.purchaseRef,
        eventRef: orig.eventRef,
        reversesId: orig.id,
      },
      actor,
    );
  }

  /** Build `qty` kits at a location from their components (BOM). */
  assemble(kitId: string, locationId: string, qty: number, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const kit = await tx.erpProduct.findUnique({
        where: { id: kitId },
        include: { components: { include: { component: true } } },
      });
      if (kit?.type !== ErpProductType.KIT)
        throw new BadRequestException('Not a kit');
      if (!kit.components.length)
        throw new BadRequestException('Kit has no components');
      let cost = new Prisma.Decimal(0);
      for (const c of kit.components) {
        await this.record(
          tx,
          {
            type: T.ASSEMBLE_OUT,
            productId: c.componentId,
            fromLocationId: locationId,
            qty: c.qty * qty,
            reference: `Assembly of ${kit.sku}`,
          },
          actor,
        );
        cost = cost.add(c.component.costPrice.mul(c.qty));
      }
      return this.record(
        tx,
        {
          type: T.ASSEMBLE_IN,
          productId: kit.id,
          toLocationId: locationId,
          qty,
          unitCost: cost,
        },
        actor,
      );
    });
  }

  /** The stock location representing a school (created on first use). */
  async schoolLocation(tx: Tx, erpSchoolId: string) {
    const school = await tx.erpSchool.findUnique({
      where: { id: erpSchoolId },
    });
    if (!school) throw new NotFoundException('School not found');
    return tx.erpLocation.upsert({
      where: { erpSchoolId },
      create: { erpSchoolId, name: school.name, kind: ErpLocationKind.SCHOOL },
      update: {},
    });
  }
}
