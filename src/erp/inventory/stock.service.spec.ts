import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StockService } from './stock.service';

/** Minimal in-memory stand-in for the Prisma calls StockService makes. */
function fakeDb() {
  const products: any[] = [
    {
      id: 'p1',
      name: 'Arduino',
      unit: 'pcs',
      type: 'PRODUCT',
      isActive: true,
      costPrice: new Prisma.Decimal(100),
    },
    {
      id: 'p2',
      name: 'Sensor',
      unit: 'pcs',
      type: 'PRODUCT',
      isActive: true,
      costPrice: new Prisma.Decimal(20),
    },
    {
      id: 'svc',
      name: 'Workshop',
      unit: 'hr',
      type: 'SERVICE',
      isActive: true,
      costPrice: new Prisma.Decimal(0),
    },
  ];
  products.push({
    id: 'kit',
    name: 'Starter kit',
    sku: 'KIT1',
    unit: 'kit',
    type: 'KIT',
    isActive: true,
    costPrice: new Prisma.Decimal(0),
    components: [
      { componentId: 'p1', qty: 1, component: products[0] },
      { componentId: 'p2', qty: 3, component: products[1] },
    ],
  });
  const locations = [
    { id: 'wh', name: 'Main', kind: 'WAREHOUSE' },
    { id: 'sch', name: 'School A', kind: 'SCHOOL' },
  ];
  const levels = new Map<string, number>();
  const movements: any[] = [];
  const k = (p: string, l: string) => `${p}@${l}`;
  const tx: any = {
    erpProduct: {
      findUnique: async ({ where }: any) =>
        products.find((p) => p.id === where.id) ?? null,
    },
    erpLocation: {
      findMany: async ({ where }: any) =>
        locations.filter((l) => where.id.in.includes(l.id)),
    },
    erpStockLevel: {
      updateMany: async ({ where, data }: any) => {
        const cur = levels.get(k(where.productId, where.locationId)) ?? 0;
        if (cur < where.qty.gte) return { count: 0 };
        levels.set(
          k(where.productId, where.locationId),
          cur - data.qty.decrement,
        );
        return { count: 1 };
      },
      findUnique: async ({ where }: any) => {
        const q = levels.get(
          k(
            where.productId_locationId.productId,
            where.productId_locationId.locationId,
          ),
        );
        return q === undefined ? null : { qty: q };
      },
      upsert: async ({ create, update }: any) => {
        levels.set(
          k(create.productId, create.locationId),
          (levels.get(k(create.productId, create.locationId)) ?? 0) +
            update.qty.increment,
        );
      },
    },
    erpStockMovement: {
      create: async ({ data }: any) => {
        const m = { id: `m${movements.length + 1}`, ...data };
        movements.push(m);
        return m;
      },
      findUnique: async ({ where }: any) => {
        const m = movements.find((x) => x.id === where.id);
        return (
          m && {
            ...m,
            reversedBy: movements.find((x) => x.reversesId === m.id) ?? null,
          }
        );
      },
    },
  };
  const db: any = { ...tx, $transaction: (fn: any) => fn(tx) };
  return {
    db,
    levels,
    movements,
    lvl: (p: string, l: string) => levels.get(k(p, l)) ?? 0,
  };
}

const actor: any = { lmsUserId: 1, email: 'a@x', role: 'OWNER', perms: [] };

describe('StockService', () => {
  it('receive then issue moves cached levels and appends the ledger', async () => {
    const f = fakeDb();
    const s = new StockService(f.db);
    await s.move(
      { type: 'RECEIVE', productId: 'p1', toLocationId: 'wh', qty: 10 },
      actor,
    );
    const issue = await s.move(
      {
        type: 'ISSUE_LOAN',
        productId: 'p1',
        fromLocationId: 'wh',
        toLocationId: 'sch',
        qty: 4,
      },
      actor,
    );
    expect(f.lvl('p1', 'wh')).toBe(6);
    expect(f.lvl('p1', 'sch')).toBe(4);
    expect(issue.unitCost.toString()).toBe('100'); // defaults to product cost
    expect(f.movements).toHaveLength(2);
  });

  it('refuses to overdraw, leaving levels untouched', async () => {
    const f = fakeDb();
    const s = new StockService(f.db);
    await s.move(
      { type: 'RECEIVE', productId: 'p1', toLocationId: 'wh', qty: 2 },
      actor,
    );
    await expect(
      s.move(
        {
          type: 'ISSUE_SOLD',
          productId: 'p1',
          fromLocationId: 'wh',
          toLocationId: 'sch',
          qty: 3,
        },
        actor,
      ),
    ).rejects.toThrow('Only 2 pcs of Arduino at Main');
    expect(f.lvl('p1', 'wh')).toBe(2);
  });

  it('validates movement shape, destination kind, qty and services', async () => {
    const s = new StockService(fakeDb().db);
    await expect(
      s.move(
        { type: 'RECEIVE', productId: 'p1', fromLocationId: 'wh', qty: 1 },
        actor,
      ),
    ).rejects.toThrow(BadRequestException);
    await expect(
      s.move(
        {
          type: 'ISSUE_SOLD',
          productId: 'p1',
          fromLocationId: 'sch',
          toLocationId: 'wh',
          qty: 1,
        },
        actor,
      ),
    ).rejects.toThrow('Kits can only be issued to a school');
    await expect(
      s.move(
        { type: 'RECEIVE', productId: 'p1', toLocationId: 'wh', qty: 1.5 },
        actor,
      ),
    ).rejects.toThrow('whole number');
    await expect(
      s.move(
        { type: 'RECEIVE', productId: 'svc', toLocationId: 'wh', qty: 1 },
        actor,
      ),
    ).rejects.toThrow('not stocked');
  });

  it('reversal mirrors the original once, and cannot itself be reversed', async () => {
    const f = fakeDb();
    const s = new StockService(f.db);
    await s.move(
      { type: 'RECEIVE', productId: 'p1', toLocationId: 'wh', qty: 5 },
      actor,
    );
    const issue = await s.move(
      {
        type: 'ISSUE_SOLD',
        productId: 'p1',
        fromLocationId: 'wh',
        toLocationId: 'sch',
        qty: 5,
      },
      actor,
    );
    const rev = await s.reverse(issue.id, 'wrong school', actor);
    expect(rev).toMatchObject({
      type: 'REVERSAL',
      fromLocationId: 'sch',
      toLocationId: 'wh',
      qty: 5,
      reversesId: issue.id,
    });
    expect(f.lvl('p1', 'wh')).toBe(5);
    expect(f.lvl('p1', 'sch')).toBe(0);
    await expect(s.reverse(issue.id, 'again', actor)).rejects.toThrow(
      'Already reversed',
    );
    await expect(s.reverse(rev.id, 'undo', actor)).rejects.toThrow(
      'cannot be reversed',
    );
  });

  it('assembles kits from components and costs them from the BOM', async () => {
    const f = fakeDb();
    const s = new StockService(f.db);
    await s.move(
      { type: 'RECEIVE', productId: 'p1', toLocationId: 'wh', qty: 2 },
      actor,
    );
    await s.move(
      { type: 'RECEIVE', productId: 'p2', toLocationId: 'wh', qty: 6 },
      actor,
    );
    const built = await s.assemble('kit', 'wh', 2, actor);
    expect(f.lvl('kit', 'wh')).toBe(2);
    expect(f.lvl('p1', 'wh')).toBe(0);
    expect(f.lvl('p2', 'wh')).toBe(0);
    expect(built.unitCost.toString()).toBe('160'); // 100 + 3×20
    await expect(s.assemble('kit', 'wh', 1, actor)).rejects.toThrow(
      'Only 0 pcs of Arduino',
    );
  });
});
