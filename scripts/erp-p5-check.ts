// Throwaway integration check for ERP phase 5 (STEM contracts) against a LOCAL database. Never point at prod.
import assert from 'node:assert/strict';
import { DatabaseService } from '../src/database/database.service';
import { ContractsService } from '../src/erp/contracts/contracts.service';
import { StockService } from '../src/erp/inventory/stock.service';
import { PaymentsService } from '../src/erp/sales/payments.service';
import { SalesService } from '../src/erp/sales/sales.service';

async function main() {
  assert.ok(/localhost/.test(process.env.DATABASE_URL ?? ''), 'local DB only');
  const db = new DatabaseService() as any;
  const sales = new SalesService(db, new StockService(db));
  const pay = new PaymentsService(db);
  const svc = new ContractsService(db, sales);
  const a: any = { lmsUserId: 1, email: 'o@x', role: 'OWNER', perms: [] };

  await db.erpSettings.create({
    data: { id: 1, legalName: 'YugMinds', stateCode: '36' },
  });
  const school = await db.erpSchool.create({
    data: {
      lmsSchoolId: 'lms-1',
      name: 'Oak School',
      stateCode: '36',
      studentCount: 90,
    },
  });
  const dto: any = {
    erpSchoolId: school.id,
    academicYear: '2026-27',
    ratePerStudent: 1500,
    agreedStudents: 100, // ₹1,50,000
    instalments: [
      { label: 'Advance', dueDate: '2026-06-15', amount: 60000 },
      { label: 'Term 2', dueDate: '2026-09-15', amount: 50000 },
      { label: 'Term 3', dueDate: '2027-01-15', amount: 40000 },
    ],
  };

  // partial schedule is fine; over-scheduling is not
  const c = await svc.create(
    { ...dto, instalments: dto.instalments.slice(0, 2) },
    a,
  );
  await assert.rejects(
    () =>
      svc.update(
        c.id,
        { ...dto, instalments: [{ ...dto.instalments[0], amount: 160000 }] },
        a,
      ),
    /more than the contract/,
  );
  await assert.rejects(
    () => svc.generateInvoice(c.instalments[0].id, a),
    /Activate/,
  );
  await svc.activate(c.id, a);
  let v = await svc.get(c.id);
  assert.equal(v.summary.unscheduled, '40000.00');
  await assert.rejects(
    () => svc.addInstalment(c.id, { ...dto.instalments[2], amount: 50000 }, a),
    /unscheduled/,
  );
  v = await svc.addInstalment(c.id, dto.instalments[2], a);
  assert.equal(v.summary.unscheduled, '0.00');
  assert.equal(v.instalments.length, 3);
  await assert.rejects(() => svc.create(dto, a), /already has/);

  // instalment 1 → draft invoice → issue → part payment
  v = await svc.get(c.id);
  assert.equal(v.summary.contracted, '150000.00');
  assert.equal(v.summary.toBill, '150000.00');
  v = await svc.generateInvoice(v.instalments[0].id, a);
  const inv1 = v.instalments[0].invoiceId;
  assert.equal(v.instalments[0].state, 'DRAFT');
  await assert.rejects(
    () => svc.generateInvoice(v.instalments[0].id, a),
    /already generated/,
  );
  await sales.issue(inv1!, a);
  const gross = 60000 * 1.18; // intra-state 18%
  await pay.record(
    {
      erpSchoolId: school.id,
      mode: 'NEFT',
      receivedOn: '2026-06-20',
      amount: 20000,
      allocations: [{ invoiceId: inv1!, amount: 20000 }],
    } as any,
    a,
  );
  v = await svc.get(c.id);
  assert.equal(v.instalments[0].state, 'PART_PAID');
  assert.equal(Number(v.summary.billed), gross);
  assert.equal(Number(v.summary.collected), 20000);
  assert.equal(Number(v.summary.outstanding), gross - 20000);
  assert.equal(v.summary.toBill, '90000.00');
  assert.equal(Number(v.summary.overdue), gross - 20000); // due 2026-06-15 is past

  // +40 students → extra REVISION instalment of 60000
  await assert.rejects(
    () => svc.revise(c.id, { deltaStudents: 40 } as any, a),
    /Due date/,
  );
  v = await svc.revise(
    c.id,
    { deltaStudents: 40, dueDate: '2026-12-01' } as any,
    a,
  );
  assert.equal(v.students, 140);
  assert.equal(v.summary.contracted, '210000.00');
  assert.equal(v.instalments.length, 4);
  assert.equal(v.instalments[3].kind, 'REVISION');
  // −10 students → 15000 off the latest unbilled instalment
  v = await svc.revise(c.id, { deltaStudents: -10 } as any, a);
  assert.equal(v.summary.contracted, '195000.00');
  assert.equal(Number(v.instalments[3].amount), 45000);
  // can't shed more than is unbilled
  await assert.rejects(
    () => svc.revise(c.id, { deltaStudents: -120 } as any, a),
    /credit note|Not enough/,
  );
  // cancel blocked once an invoice is issued
  await assert.rejects(
    () => svc.cancel(c.id, 'test', a),
    /Invoices were issued/,
  );
  // revisions are append-only
  await assert.rejects(() =>
    db.$executeRawUnsafe('DELETE FROM "ErpContractRevision"'),
  );
  console.log('ERP P5 CHECK OK');
}
main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
