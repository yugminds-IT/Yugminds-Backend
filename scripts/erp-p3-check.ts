// Throwaway integration check for ERP phase 3 (purchases, events, staff, expenses) against a LOCAL database. Never point at prod.
import assert from 'node:assert/strict';
import { DatabaseService } from '../src/database/database.service';
import { StockService } from '../src/erp/inventory/stock.service';
import { InventoryService } from '../src/erp/inventory/inventory.service';
import { LmsGateway } from '../src/erp/lms/lms.gateway';
import { PurchaseService } from '../src/erp/purchase/purchase.service';
import { EventsService } from '../src/erp/ops/events.service';
import { PeopleService } from '../src/erp/ops/people.service';
import { SalesService } from '../src/erp/sales/sales.service';

async function main() {
  assert.ok(/localhost/.test(process.env.DATABASE_URL ?? ''), 'local DB only');
  const db = new DatabaseService() as any;
  const stock = new StockService(db);
  const inv = new InventoryService(db);
  const pur = new PurchaseService(db, stock);
  const events = new EventsService(db, stock);
  const fakeStorage: any = {
    uploadBuffer: async () => 'x',
    getObject: async () => ({
      body: Buffer.from('r'),
      contentType: 'image/png',
    }),
  };
  const people = new PeopleService(db, new LmsGateway(db), fakeStorage);
  const sales = new SalesService(db, stock);
  const owner: any = {
    lmsUserId: 1,
    email: 'owner@x',
    role: 'OWNER',
    perms: ['expenses.approve', 'finance.view'],
  };
  const hr: any = {
    lmsUserId: 2,
    email: 'hr@x',
    role: 'HR',
    perms: ['expenses.submit', 'expenses.approve'],
  };
  const trainer: any = {
    lmsUserId: 3,
    email: 'trainer@x',
    role: 'EVENTS',
    perms: ['expenses.submit'],
  };

  await db.erpSettings.create({
    data: { id: 1, legalName: 'YugMinds', stateCode: '36' },
  });
  const wh = await inv.createWarehouse('Main', owner);
  const ard = await inv.createProduct(
    { sku: 'ARD', name: 'Arduino', costPrice: 400, gstRate: 18 } as any,
    owner,
  );

  // Vendors & POs: inter-state vendor (GSTIN state 29) → IGST pricing
  const v = await pur.createVendor(
    { name: 'Robu Components', gstin: '29ABCDE1234F1Z5' } as any,
    owner,
  );
  assert.equal(v.stateCode, '29');
  await stock.move(
    { type: 'RECEIVE', productId: ard.id, toLocationId: wh.id, qty: 10 },
    owner,
  ); // 10 on hand @ 400
  const po = await pur.createPo(
    {
      vendorId: v.id,
      deliverToLocationId: wh.id,
      lines: [
        { productId: ard.id, qty: 10, unitCost: 500 },
        { description: 'Courier', qty: 1, unitCost: 300, gstRate: 18 },
      ],
    } as any,
    owner,
  );
  assert.match(po.number, /^PO\//);
  assert.equal(po.intraState, false);
  assert.equal(po.total.toString(), '6254');
  await assert.rejects(
    pur.receive(po.id, { lines: [] } as any, owner),
    /Place the order/,
  );
  await pur.setPoStatus(po.id, 'ORDERED', undefined, owner);
  const full = await pur.getPo(po.id);
  await assert.rejects(
    db.erpPurchaseLine.update({
      where: { id: full.lines[0].id },
      data: { unitCost: '1' },
    }),
    /frozen/,
  );
  const ardLine = full.lines.find((l: any) => l.productId === ard.id);
  const courier = full.lines.find((l: any) => !l.productId);
  let after = await pur.receive(
    po.id,
    { lines: [{ lineId: ardLine!.id, qty: 6 }] } as any,
    owner,
  );
  assert.equal(after.status, 'PARTIAL');
  // moving average: (10×400 + 6×500)/16 = 437.50
  assert.equal(
    (
      await db.erpProduct.findUnique({ where: { id: ard.id } })
    ).costPrice.toString(),
    '437.5',
  );
  await assert.rejects(
    pur.receive(
      po.id,
      { lines: [{ lineId: ardLine!.id, qty: 5 }] } as any,
      owner,
    ),
    /only 4.00 still to receive/,
  );
  after = await pur.receive(
    po.id,
    {
      lines: [
        { lineId: ardLine!.id, qty: 4 },
        { lineId: courier!.id, qty: 1 },
      ],
    } as any,
    owner,
  );
  assert.equal(after.status, 'RECEIVED');
  assert.equal(
    (
      await db.erpStockLevel.findFirst({
        where: { productId: ard.id, locationId: wh.id },
      })
    ).qty,
    20,
  );
  await assert.rejects(
    pur.setPoStatus(po.id, 'CANCELLED', 'x', owner),
    /already closed/,
  );

  // Bills & vendor payments
  const bill = await pur.createBill(
    {
      vendorId: v.id,
      poId: po.id,
      billNumber: 'RC/991',
      billDate: '2026-11-01',
      taxable: 5300,
      taxAmount: 954,
    } as any,
    owner,
  );
  assert.equal(bill.igst.toString(), '954');
  assert.equal(bill.total.toString(), '6254');
  await assert.rejects(
    pur.createBill(
      {
        vendorId: v.id,
        billNumber: 'RC/991',
        billDate: '2026-11-01',
        taxable: 1,
        taxAmount: 0,
      } as any,
      owner,
    ),
    /already recorded/,
  );
  await assert.rejects(
    db.erpVendorBill.update({ where: { id: bill.id }, data: { total: '1' } }),
    /frozen/,
  );
  const vp = await pur.payVendor(
    {
      vendorId: v.id,
      billId: bill.id,
      paidOn: '2026-11-10',
      amount: 4000,
      tds: 100,
      mode: 'NEFT',
    } as any,
    owner,
  );
  await assert.rejects(
    pur.payVendor(
      {
        vendorId: v.id,
        billId: bill.id,
        paidOn: '2026-11-10',
        amount: 3000,
        mode: 'NEFT',
      } as any,
      owner,
    ),
    /only has 2154.00 outstanding/,
  );
  await assert.rejects(
    pur.cancelBill(bill.id, 'dup', owner),
    /Reverse the payments/,
  );
  let pay = await pur.payables(new Date('2026-12-15T00:00:00Z'));
  assert.equal(pay.vendors[0].outstanding, '2154.00');
  assert.equal(pay.vendors[0].d0_30, '2154.00'); // due 1 Dec (30 days)
  await pur.reverseVendorPayment(vp.id, 'wrong amount', owner);
  pay = await pur.payables(new Date('2026-12-15T00:00:00Z'));
  assert.equal(pay.vendors[0].outstanding, '6254.00');
  await assert.rejects(db.erpVendorPayment.deleteMany({}), /append-only/);

  // Staff (one linked to an LMS teacher) & allocations
  const school = await db.school.create({ data: { name: 'Hyd School' } });
  const erpSchool = await db.erpSchool.create({
    data: { lmsSchoolId: school.id, name: 'Hyd School', stateCode: '36' },
  });
  const t = await db.user.create({
    data: { email: 'teacher@x.test', password: 'x', role: 'teacher' },
  });
  await db.teacherSchool.create({
    data: { teacherId: t.id, schoolId: school.id, workingDays: [1, 2, 3] },
  });
  const sTeach = await people.createStaff(
    { name: 'Asha', lmsTeacherUserId: t.id, monthlyCost: 30000 } as any,
    owner,
  );
  await assert.rejects(
    people.createStaff({ name: 'Dup', lmsTeacherUserId: t.id } as any, owner),
    /already linked/,
  );
  await assert.rejects(
    people.createStaff(
      { name: 'Ghost', lmsTeacherUserId: 99999 } as any,
      owner,
    ),
    /no school assignments/,
  );
  const detail = await people.getStaff(sTeach.id);
  assert.equal(detail.lmsSchools[0].erpSchool!.id, erpSchool.id);
  const sOps = await people.createStaff(
    { name: 'Ravi', designation: 'Trainer', monthlyCost: 25000 } as any,
    owner,
  );
  await assert.rejects(
    people.setAllocations(
      sOps.id,
      { allocations: [{ erpSchoolId: erpSchool.id, percent: 101 }] } as any,
      owner,
    ),
  );
  await people.setAllocations(
    sOps.id,
    { allocations: [{ erpSchoolId: erpSchool.id, percent: 60 }] } as any,
    owner,
  );

  // Events: kits out/consume/back, expenses, invoice → P&L
  const ev = await events.create(
    {
      name: 'Robotics camp',
      type: 'CAMP',
      erpSchoolId: erpSchool.id,
      startDate: '2026-11-20',
      endDate: '2026-11-22',
      budget: 5000,
      participants: 40,
    } as any,
    owner,
  );
  assert.match(ev.code, /^EVT\//);
  await events.setStaff(
    ev.id,
    { staff: [{ staffId: sOps.id, duty: 'Lead trainer' }] } as any,
    owner,
  );
  await events.kits(
    ev.id,
    { action: 'OUT', productId: ard.id, qty: 8, warehouseId: wh.id } as any,
    owner,
  );
  await events.kits(
    ev.id,
    {
      action: 'CONSUME',
      productId: ard.id,
      qty: 2,
      reason: 'burnt in demo',
    } as any,
    owner,
  );
  await events.kits(
    ev.id,
    { action: 'BACK', productId: ard.id, qty: 6, warehouseId: wh.id } as any,
    owner,
  );
  await assert.rejects(
    events.kits(
      ev.id,
      { action: 'BACK', productId: ard.id, qty: 1, warehouseId: wh.id } as any,
      owner,
    ),
    /Only 0/,
  );

  const ex = await people.createExpense(
    {
      category: 'TRAVEL',
      description: 'Cab to venue',
      spentOn: '2026-11-20',
      amount: 1180,
      gstAmount: 180,
      paidByStaff: true,
      staffId: sOps.id,
      eventId: ev.id,
    } as any,
    trainer,
  );
  await assert.rejects(
    people.decide(ex.id, { decision: 'APPROVE' } as any, {
      ...hr,
      lmsUserId: 3,
    }),
    /approve your own/,
  );
  await people.decide(ex.id, { decision: 'APPROVE' } as any, hr);
  await assert.rejects(
    db.erpExpense.update({ where: { id: ex.id }, data: { amount: '1' } }),
    /can no longer be changed/,
  );
  await assert.rejects(
    people.updateExpense(
      ex.id,
      {
        category: 'TRAVEL',
        description: 'x x x',
        spentOn: '2026-11-20',
        amount: 1,
      } as any,
      trainer,
    ),
    /awaiting a decision/,
  );
  await people.reimburse(
    ex.id,
    { reimbursedOn: '2026-11-25', reference: 'UPI 1' } as any,
    owner,
  );
  const ex2 = await people.createExpense(
    {
      category: 'FOOD',
      description: 'Lunch',
      spentOn: '2026-11-21',
      amount: 500,
      eventId: ev.id,
    } as any,
    trainer,
  );
  await people.decide(
    ex2.id,
    { decision: 'REJECT', reason: 'not allowed' } as any,
    hr,
  );
  const mine = await people.listExpenses({}, trainer);
  assert.equal(mine.total, 2);
  assert.equal(
    (await people.listExpenses({}, { ...trainer, lmsUserId: 77 })).total,
    0,
  ); // others' claims hidden
  await people
    .attachReceipt(
      ex2.id,
      { buffer: Buffer.from('x'), mimetype: 'image/png', size: 1 },
      trainer,
    )
    .then(
      () => assert.fail('receipt on a decided expense'),
      (e: Error) => assert.match(e.message, /awaiting a decision/),
    );

  const d = await sales.create(
    {
      kind: 'INVOICE',
      erpSchoolId: erpSchool.id,
      eventRef: ev.id,
      lines: [
        {
          description: 'Camp fee',
          hsnSac: '999293',
          qty: 40,
          unitPrice: 250,
          gstRate: 18,
        },
      ],
    } as any,
    owner,
  );
  await sales.issue(d.id, owner);
  const g = await events.get(ev.id);
  // revenue 10000; cost = 1000 (expense net of GST) + 2 × 450 consumed (avg after 2nd receipt: (16×437.5 + 4×500)/20)
  assert.deepEqual(
    {
      revenue: g.money.revenue,
      cost: g.money.cost,
      profit: g.money.profit,
      over: g.money.overBudget,
    },
    { revenue: '10000.00', cost: '1900.00', profit: '8100.00', over: false },
  );
  assert.equal(g.staff.length, 1);

  console.log('ERP P3 integration OK', {
    po: po.number,
    event: ev.code,
    money: g.money,
  });
  await db.$disconnect();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
