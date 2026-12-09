// Throwaway integration check for ERP phase 4 (profitability, revenue, dashboard) against a LOCAL database. Never point at prod.
import assert from 'node:assert/strict';
import { DatabaseService } from '../src/database/database.service';
import { ContractsService } from '../src/erp/contracts/contracts.service';
import { StockService } from '../src/erp/inventory/stock.service';
import { InventoryService } from '../src/erp/inventory/inventory.service';
import { LmsGateway } from '../src/erp/lms/lms.gateway';
import { PurchaseService } from '../src/erp/purchase/purchase.service';
import { EventsService } from '../src/erp/ops/events.service';
import { PeopleService } from '../src/erp/ops/people.service';
import { SalesService } from '../src/erp/sales/sales.service';
import { FinanceService } from '../src/erp/sales/finance.service';
import { PaymentsService } from '../src/erp/sales/payments.service';
import { ReportsService } from '../src/erp/reports/reports.service';

async function main() {
  assert.ok(/localhost/.test(process.env.DATABASE_URL ?? ''), 'local DB only');
  const db = new DatabaseService() as any;
  const stock = new StockService(db);
  const inv = new InventoryService(db);
  const lms = new LmsGateway(db);
  const pur = new PurchaseService(db, stock);
  const events = new EventsService(db, stock);
  const people = new PeopleService(db, lms, {} as any);
  const sales = new SalesService(db, stock);
  const pay = new PaymentsService(db);
  const reports = new ReportsService(
    db,
    lms,
    new FinanceService(db),
    pur,
    inv,
    new ContractsService(db, new SalesService(db, stock)),
  );
  const owner: any = { lmsUserId: 1, email: 'o@x', role: 'OWNER', perms: [] };
  const other: any = { lmsUserId: 2, email: 'h@x', role: 'HR', perms: [] };

  const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  await db.erpSettings.create({
    data: { id: 1, legalName: 'YugMinds', stateCode: '36' },
  });
  const lmsA = await db.school.create({ data: { name: 'School A' } });
  const lmsB = await db.school.create({ data: { name: 'School B' } });
  const A = await db.erpSchool.create({
    data: { lmsSchoolId: lmsA.id, name: 'School A', stateCode: '36' },
  });
  const B = await db.erpSchool.create({
    data: { lmsSchoolId: lmsB.id, name: 'School B', stateCode: '36' },
  });
  const wh = await inv.createWarehouse('Main', owner);
  const kit = await inv.createProduct(
    {
      sku: 'KIT',
      name: 'Kit',
      category: 'ROBOTICS',
      costPrice: 1000,
      salePrice: 2000,
      gstRate: 18,
      reorderLevel: 50,
    } as any,
    owner,
  );
  await stock.move(
    { type: 'RECEIVE', productId: kit.id, toLocationId: wh.id, qty: 20 },
    owner,
  );

  // School A: 10 kits sold (revenue 20000, COGS 10000); 2 credited + returned (−4000 revenue, −2000 COGS)
  const d = await sales.create(
    {
      kind: 'INVOICE',
      erpSchoolId: A.id,
      stockLocationId: wh.id,
      lines: [{ productId: kit.id, qty: 10 }],
    } as any,
    owner,
  );
  const i1 = await sales.issue(d.id, owner);
  const line = (await sales.get(i1.id)).lines[0];
  await sales.creditNote(
    i1.id,
    {
      reason: 'damaged',
      lines: [{ sourceLineId: line.id, qty: 2 }],
      restockLocationId: wh.id,
    } as any,
    owner,
  );
  // A loan to school B and its return must NOT count as COGS
  await stock.move(
    { type: 'ISSUE_LOAN', productId: kit.id, fromLocationId: wh.id, qty: 3 },
    owner,
    B.id,
  );
  await stock.move(
    { type: 'RETURN', productId: kit.id, toLocationId: wh.id, qty: 3 },
    owner,
    B.id,
  );
  // School B: workshop service invoice 5000; event at B with 1 kit used up (1000) and a 590 expense (90 GST)
  const d2 = await sales.create(
    {
      kind: 'INVOICE',
      erpSchoolId: B.id,
      lines: [
        { description: 'Workshop', qty: 1, unitPrice: 5000, gstRate: 18 },
      ],
    } as any,
    owner,
  );
  await sales.issue(d2.id, owner);
  const ev = await events.create(
    {
      name: 'Camp',
      type: 'CAMP',
      erpSchoolId: B.id,
      startDate: '2026-11-20',
      endDate: '2026-11-20',
    } as any,
    owner,
  );
  await events.kits(
    ev.id,
    { action: 'OUT', productId: kit.id, qty: 1, warehouseId: wh.id } as any,
    owner,
  );
  await events.kits(
    ev.id,
    { action: 'CONSUME', productId: kit.id, qty: 1, reason: 'demo' } as any,
    owner,
  );
  const ex = await people.createExpense(
    {
      category: 'TRAVEL',
      description: 'Cab ride',
      spentOn: today,
      amount: 590,
      gstAmount: 90,
      eventId: ev.id,
    } as any,
    other,
  );
  await people.decide(ex.id, { decision: 'APPROVE' } as any, owner);
  const exOverhead = await people.createExpense(
    {
      category: 'RENT',
      description: 'Office rent',
      spentOn: today,
      amount: 30000,
    } as any,
    other,
  );
  await people.decide(exOverhead.id, { decision: 'APPROVE' } as any, owner);

  // Staff: LMS teacher 3 days at A, 2 at B; ops person 50% to A
  const t = await db.user.create({
    data: { email: 't@x.test', password: 'x', role: 'teacher' },
  });
  await db.teacherSchool.create({
    data: { teacherId: t.id, schoolId: lmsA.id, workingDays: [1, 2, 3] },
  });
  await db.teacherSchool.create({
    data: { teacherId: t.id, schoolId: lmsB.id, workingDays: [4, 5] },
  });
  await people.createStaff(
    { name: 'Teacher', lmsTeacherUserId: t.id, monthlyCost: 36500 } as any,
    owner,
  );
  const ops = await people.createStaff(
    { name: 'Ops', monthlyCost: 36500 } as any,
    owner,
  );
  await people.setAllocations(
    ops.id,
    { allocations: [{ erpSchoolId: A.id, percent: 50 }] } as any,
    owner,
  );

  // 30 days: each staff costs 36500 × 30 × 12/365 = 36000
  const from = new Date(Date.parse(today) - 29 * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const p = await reports.profitability(from, today);
  const a = p.schools.find((s: any) => s.erpSchoolId === A.id)!;
  const b = p.schools.find((s: any) => s.erpSchoolId === B.id)!;
  assert.deepEqual(
    { rev: a.revenue, cogs: a.cogs, staff: a.staff, exp: a.expenses },
    { rev: '16000.00', cogs: '8000.00', staff: '39600.00', exp: '0.00' }, // staff = 3/5 × 36000 + 50% × 36000
  );
  assert.deepEqual(
    {
      rev: b.revenue,
      cogs: b.cogs,
      mat: b.material,
      exp: b.expenses,
      staff: b.staff,
    },
    {
      rev: '5000.00',
      cogs: '0.00',
      mat: '1000.00',
      exp: '500.00',
      staff: '14400.00',
    },
  );
  assert.equal(p.overhead.staff, '18000.00');
  assert.equal(p.overhead.expenses, '30000.00');
  assert.equal(p.total.revenue, '21000.00');
  assert.equal(Number(p.total.profit), 21000 - 8000 - 1000 - 30500 - 72000);

  const byCat = await reports.revenue('category', from, today);
  assert.deepEqual(
    byCat.rows.map((r: any) => [r.key, r.revenue]),
    [
      ['ROBOTICS', '16000.00'],
      ['UNLISTED', '5000.00'],
    ],
  );
  const byMonth = await reports.revenue('month', from, today);
  assert.equal(byMonth.total, '21000.00');
  await assert.rejects(reports.revenue('weekday'), /by = month/);
  await assert.rejects(reports.profitability('2026-13-45'), /YYYY-MM-DD/);

  await pay.record(
    {
      erpSchoolId: A.id,
      receivedOn: today,
      amount: 10000,
      mode: 'UPI',
      autoAllocate: true,
    } as any,
    owner,
  );
  const dash = await reports.dashboard();
  assert.equal(dash.revenue.mtd !== undefined, true);
  assert.equal(dash.collectionsMtd, '10000.00');
  assert.equal(dash.topSchools[0].erpSchoolId, A.id);
  assert.equal(dash.lowStockCount, 1); // 18 kits left < reorder 50
  assert.equal(dash.revenue.months.length, 12);

  console.log('ERP P4 integration OK', {
    total: p.total,
    overhead: p.overhead,
    dashboard: {
      mtd: dash.revenue.mtd,
      ytd: dash.revenue.ytd,
      stock: dash.stockValue,
    },
  });
  await db.$disconnect();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
