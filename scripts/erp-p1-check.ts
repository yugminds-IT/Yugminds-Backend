// Throwaway integration check for ERP P1 against a LOCAL database. Never point at prod.
import assert from 'node:assert/strict';
import { DatabaseService } from '../src/database/database.service';
import { LmsGateway } from '../src/erp/lms/lms.gateway';
import { ErpSchoolsService } from '../src/erp/lms/schools.service';
import { InventoryService } from '../src/erp/inventory/inventory.service';
import { StockService } from '../src/erp/inventory/stock.service';
import { ErpCoreService } from '../src/erp/erp-core.service';

async function main() {
  assert.ok(/localhost/.test(process.env.DATABASE_URL ?? ''), 'local DB only');
  const db = new DatabaseService() as any;
  const lms = new LmsGateway(db);
  const schools = new ErpSchoolsService(db, lms);
  const inv = new InventoryService(db);
  const stock = new StockService(db);
  const core = new ErpCoreService(db, lms);
  const actor: any = {
    lmsUserId: 1,
    email: 'owner@x',
    role: 'OWNER',
    perms: [],
  };

  await db.school.create({
    data: {
      name: 'Green Valley School',
      city: 'Hyderabad',
      state: 'Telangana',
      phone: '+919876543210',
    },
  });
  const r = await schools.sync();
  assert.equal(r.synced, 1);
  const [s] = await schools.list();
  assert.equal(s.contactPhone, '+919876543210');
  await schools.update(
    s.id,
    { gstin: '36ABCDE1234F1Z5', stateCode: '36' },
    actor,
  );

  const wh = await inv.createWarehouse('Main store', actor);
  const p = await inv.createProduct(
    {
      sku: 'ard-uno',
      name: 'Arduino Uno',
      costPrice: 450,
      salePrice: 700,
      reorderLevel: 5,
    } as any,
    actor,
  );
  const kit = await inv.createProduct(
    {
      sku: 'KIT-STARTER',
      name: 'Starter Kit',
      type: 'KIT',
      category: 'ROBOTICS',
    } as any,
    actor,
  );
  await inv.setComponents(
    kit.id,
    { components: [{ componentId: p.id, qty: 2 }] },
    actor,
  );
  await stock.move(
    { type: 'RECEIVE', productId: p.id, toLocationId: wh.id, qty: 10 },
    actor,
  );
  await stock.assemble(kit.id, wh.id, 3, actor);
  const sold = await stock.move(
    { type: 'ISSUE_SOLD', productId: kit.id, fromLocationId: wh.id, qty: 2 },
    actor,
    s.id,
  );
  await stock.move(
    { type: 'ISSUE_LOAN', productId: kit.id, fromLocationId: wh.id, qty: 1 },
    actor,
    s.id,
  );
  await stock.move(
    { type: 'RETURN', productId: kit.id, toLocationId: wh.id, qty: 1 },
    actor,
    s.id,
  );
  await stock.reverse(sold.id, 'issued to wrong school', actor);

  const ss = await inv.schoolStock(s.id);
  assert.deepEqual(
    ss.items.map((i: any) => [
      i.product.sku,
      i.onHand,
      i.sold,
      i.loaned,
      i.returned,
    ]),
    [['KIT-STARTER', 0, 0, 1, 1]],
  );
  const low = await inv.lowStock();
  assert.deepEqual(
    low.map((l: any) => [l.sku, l.inWarehouse]),
    [['ARD-UNO', 4]],
  );
  const mv = await inv.movements({ erpSchoolId: s.id });
  assert.equal(mv.total, 4);
  await assert.rejects(
    stock.move(
      { type: 'ISSUE_SOLD', productId: kit.id, fromLocationId: wh.id, qty: 99 },
      actor,
      s.id,
    ),
    /Only 3 pcs of Starter Kit/,
  );
  const audit = await core.audit({});
  assert.ok(audit.total >= 5);
  await assert.rejects(db.erpAuditEvent.deleteMany({}), /append-only/);
  console.log('ERP P1 integration OK', {
    audit: audit.total,
    movements: mv.total,
  });
  await db.$disconnect();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
