import {
  BadRequestException,
  ConflictException,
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
import { erpAudit } from '../audit';
import { ComponentsDto, ProductDto, UpdateProductDto } from '../erp.dto';

const PAGE = 50;

@Injectable()
export class InventoryService {
  constructor(private readonly db: DatabaseService) {}

  // ---------- products ----------
  listProducts(q: { search?: string; type?: string; active?: string }) {
    return this.db.erpProduct.findMany({
      where: {
        ...(q.type ? { type: q.type as ErpProductType } : {}),
        ...(q.active === 'all' ? {} : { isActive: q.active !== 'false' }),
        ...(q.search
          ? {
              OR: [
                { name: { contains: q.search, mode: 'insensitive' } },
                { sku: { contains: q.search, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      include: {
        levels: { select: { qty: true, location: { select: { kind: true } } } },
        _count: { select: { components: true } },
      },
      orderBy: { name: 'asc' },
    });
  }

  async getProduct(id: string) {
    const p = await this.db.erpProduct.findUnique({
      where: { id },
      include: {
        components: {
          include: {
            component: {
              select: {
                id: true,
                sku: true,
                name: true,
                unit: true,
                costPrice: true,
              },
            },
          },
        },
        usedInKits: {
          include: { kit: { select: { id: true, sku: true, name: true } } },
        },
        levels: { include: { location: true }, where: { qty: { gt: 0 } } },
      },
    });
    if (!p) throw new NotFoundException('Product not found');
    return p;
  }

  async createProduct(dto: ProductDto, actor: ErpActor) {
    try {
      return await this.db.$transaction(async (tx) => {
        const p = await tx.erpProduct.create({
          data: { ...dto, sku: dto.sku.toUpperCase() },
        });
        await erpAudit(tx, actor, {
          entity: 'product',
          entityId: p.id,
          action: 'create',
          after: p,
        });
        return p;
      });
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      )
        throw new ConflictException(
          `SKU ${dto.sku.toUpperCase()} already exists`,
        );
      throw e;
    }
  }

  updateProduct(id: string, dto: UpdateProductDto, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const before = await tx.erpProduct.findUnique({ where: { id } });
      if (!before) throw new NotFoundException('Product not found');
      const after = await tx.erpProduct.update({ where: { id }, data: dto });
      const action =
        dto.isActive === false && before.isActive
          ? 'archive'
          : dto.isActive && !before.isActive
            ? 'restore'
            : 'update';
      await erpAudit(tx, actor, {
        entity: 'product',
        entityId: id,
        action,
        before,
        after,
      });
      return after;
    });
  }

  /** Replace a kit's bill of materials. */
  setComponents(kitId: string, dto: ComponentsDto, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const kit = await tx.erpProduct.findUnique({
        where: { id: kitId },
        include: { components: true },
      });
      if (kit?.type !== ErpProductType.KIT)
        throw new BadRequestException('Only kits have components');
      const ids = dto.components.map((c) => c.componentId);
      if (new Set(ids).size !== ids.length)
        throw new BadRequestException('Duplicate component');
      const parts = await tx.erpProduct.findMany({
        where: { id: { in: ids } },
      });
      if (parts.length !== ids.length)
        throw new NotFoundException('Component not found');
      if (parts.some((p) => p.type !== ErpProductType.PRODUCT))
        throw new BadRequestException(
          'Kit components must be stocked products (not kits or services)',
        );
      await tx.erpKitComponent.deleteMany({ where: { kitId } });
      await tx.erpKitComponent.createMany({
        data: dto.components.map((c) => ({ kitId, ...c })),
      });
      await erpAudit(tx, actor, {
        entity: 'product',
        entityId: kitId,
        action: 'set-components',
        before: kit.components,
        after: dto.components,
      });
      return this.getProduct(kitId);
    });
  }

  // ---------- locations & stock ----------
  listLocations(kind?: string) {
    return this.db.erpLocation.findMany({
      where: {
        isActive: true,
        ...(kind ? { kind: kind as ErpLocationKind } : {}),
      },
      orderBy: [{ kind: 'asc' }, { name: 'asc' }],
    });
  }

  createWarehouse(name: string, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const l = await tx.erpLocation.create({
        data: { name, kind: ErpLocationKind.WAREHOUSE },
      });
      await erpAudit(tx, actor, {
        entity: 'location',
        entityId: l.id,
        action: 'create',
        after: l,
      });
      return l;
    });
  }

  stockLevels(q: { locationId?: string; productId?: string }) {
    return this.db.erpStockLevel.findMany({
      where: {
        qty: { gt: 0 },
        ...(q.locationId ? { locationId: q.locationId } : {}),
        ...(q.productId ? { productId: q.productId } : {}),
      },
      include: {
        product: {
          select: {
            id: true,
            sku: true,
            name: true,
            unit: true,
            type: true,
            costPrice: true,
          },
        },
        location: { select: { id: true, name: true, kind: true } },
      },
      orderBy: [{ location: { name: 'asc' } }, { product: { name: 'asc' } }],
    });
  }

  /** Active stocked products whose warehouse total is at or below their reorder level. */
  async lowStock() {
    const products = await this.db.erpProduct.findMany({
      where: {
        isActive: true,
        type: { not: ErpProductType.SERVICE },
        reorderLevel: { gt: 0 },
      },
      include: {
        levels: { where: { location: { kind: ErpLocationKind.WAREHOUSE } } },
      },
      orderBy: { name: 'asc' },
    });
    return products
      .map(({ levels, ...p }) => ({
        ...p,
        inWarehouse: levels.reduce((s, l) => s + l.qty, 0),
      }))
      .filter((p) => p.inWarehouse <= p.reorderLevel);
  }

  async movements(q: {
    productId?: string;
    locationId?: string;
    erpSchoolId?: string;
    type?: string;
    from?: string;
    to?: string;
    page?: string;
  }) {
    let locationId = q.locationId;
    if (q.erpSchoolId) {
      const loc = await this.db.erpLocation.findUnique({
        where: { erpSchoolId: q.erpSchoolId },
      });
      if (!loc) return { items: [], total: 0, page: 1, pageSize: PAGE };
      locationId = loc.id;
    }
    const where: Prisma.ErpStockMovementWhereInput = {
      ...(q.productId ? { productId: q.productId } : {}),
      ...(locationId
        ? { OR: [{ fromLocationId: locationId }, { toLocationId: locationId }] }
        : {}),
      ...(q.type ? { type: q.type as T } : {}),
      ...(q.from || q.to
        ? {
            createdAt: {
              ...(q.from ? { gte: new Date(q.from) } : {}),
              ...(q.to ? { lte: new Date(q.to) } : {}),
            },
          }
        : {}),
    };
    const page = Math.max(1, Number(q.page) || 1);
    const [items, total] = await Promise.all([
      this.db.erpStockMovement.findMany({
        where,
        include: {
          product: { select: { sku: true, name: true, unit: true } },
          fromLocation: { select: { name: true, kind: true } },
          toLocation: { select: { name: true, kind: true } },
          reversedBy: { select: { id: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * PAGE,
        take: PAGE,
      }),
      this.db.erpStockMovement.count({ where }),
    ]);
    return { items, total, page, pageSize: PAGE };
  }

  /**
   * Kits/products a school holds: on-hand at the school, and how much of that
   * was sold vs loaned (loaned minus returned = still out on loan).
   */
  async schoolStock(erpSchoolId: string) {
    const loc = await this.db.erpLocation.findUnique({
      where: { erpSchoolId },
    });
    if (!loc) return { locationId: null, items: [] };
    const [levels, flows] = await Promise.all([
      this.db.erpStockLevel.findMany({
        where: { locationId: loc.id },
        include: { product: true },
      }),
      this.db.erpStockMovement.groupBy({
        by: ['productId', 'type'],
        // Reversed movements cancel out: count only originals still standing.
        where: {
          OR: [{ toLocationId: loc.id }, { fromLocationId: loc.id }],
          reversedBy: null,
        },
        _sum: { qty: true },
      }),
    ]);
    const sum = (productId: string, type: T) =>
      flows.find((f) => f.productId === productId && f.type === type)?._sum
        .qty ?? 0;
    return {
      locationId: loc.id,
      items: levels
        .filter(
          (l) =>
            l.qty > 0 ||
            sum(l.productId, T.ISSUE_SOLD) ||
            sum(l.productId, T.ISSUE_LOAN),
        )
        .map((l) => ({
          product: {
            id: l.product.id,
            sku: l.product.sku,
            name: l.product.name,
            unit: l.product.unit,
            type: l.product.type,
          },
          onHand: l.qty,
          sold: sum(l.productId, T.ISSUE_SOLD),
          loaned: sum(l.productId, T.ISSUE_LOAN),
          returned: sum(l.productId, T.RETURN),
        })),
    };
  }
}
