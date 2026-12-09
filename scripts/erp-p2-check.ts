// Throwaway integration check for ERP phase 2 (sales/GST/payments) against a LOCAL database. Never point at prod.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { DatabaseService } from '../src/database/database.service';
import { StockService } from '../src/erp/inventory/stock.service';
import { InventoryService } from '../src/erp/inventory/inventory.service';
import { SalesService } from '../src/erp/sales/sales.service';
import { PaymentsService } from '../src/erp/sales/payments.service';
import { FinanceService } from '../src/erp/sales/finance.service';
import { buildSalesPdf } from '../src/erp/sales/sales-pdf';

async function main() {
  assert.ok(/localhost/.test(process.env.DATABASE_URL ?? ''), 'local DB only');
  const db = new DatabaseService() as any;
  const stock = new StockService(db);
  const inv = new InventoryService(db);
  const sales = new SalesService(db, stock);
  const pay = new PaymentsService(db);
  const fin = new FinanceService(db);
  const actor: any = {
    lmsUserId: 1,
    email: 'owner@x',
    role: 'OWNER',
    perms: [],
  };

  await db.erpSettings.create({
    data: {
      id: 1,
      legalName: 'YugMinds Technologies',
      stateCode: '36',
      gstin: '36AAACY1234B1Z2',
    },
  });
  const tg = await db.erpSchool.create({
    data: {
      lmsSchoolId: 'L1',
      name: 'Hyd School',
      state: 'Telangana',
      stateCode: '36',
      gstin: '36ABCDE1234F1Z5',
      paymentTermsDays: 15,
    },
  });
  const ka = await db.erpSchool.create({
    data: { lmsSchoolId: 'L2', name: 'Blr School', state: 'Karnataka' },
  }); // no stateCode: derived
  const wh = await inv.createWarehouse('Main', actor);
  const kit = await inv.createProduct(
    {
      sku: 'KIT1',
      name: 'Robotics kit',
      type: 'PRODUCT',
      hsnSac: '8543',
      gstRate: 18,
      salePrice: 3999,
      costPrice: 2000,
    } as any,
    actor,
  );
  const svc = await inv.createProduct(
    {
      sku: 'TRAIN',
      name: 'Teacher training (hours)',
      type: 'SERVICE',
      hsnSac: '999293',
      gstRate: 18,
      salePrice: 1500,
    } as any,
    actor,
  );
  await stock.move(
    { type: 'RECEIVE', productId: kit.id, toLocationId: wh.id, qty: 20 },
    actor,
  );

  // Quote → invoice (intra-state), with stock leaving the warehouse on issue
  const q = await sales.create(
    {
      kind: 'QUOTATION',
      erpSchoolId: tg.id,
      lines: [
        { productId: kit.id, qty: 10 },
        { productId: svc.id, qty: 4, discountPct: 10 },
      ],
    } as any,
    actor,
  );
  assert.match(q.number!, /^QTN\/\d{4}-\d{2}\/0001$/);
  await sales.issue(q.id, actor);
  await sales.setQuoteStatus(q.id, 'ACCEPTED', actor);
  const draft = await sales.convert(q.id, actor);
  await sales.update(
    draft.id,
    {
      kind: 'INVOICE',
      erpSchoolId: tg.id,
      stockLocationId: wh.id,
      lines: [
        { productId: kit.id, qty: 10 },
        { productId: svc.id, qty: 4, discountPct: 10 },
      ],
    } as any,
    actor,
  );
  const i1 = await sales.issue(draft.id, actor);
  assert.match(i1.number!, /^INV\/\d{4}-\d{2}\/0001$/);
  // 10×3999 + 4×1500×0.9 = 45390; 18% = 8170.20 → 53560.20 → 53560
  assert.equal(i1.taxable.toString(), '45390');
  assert.equal(i1.cgst.toString(), '4085.1');
  assert.equal(i1.igst.toString(), '0');
  assert.equal(i1.total.toString(), '53560');
  assert.equal(i1.roundOff.toString(), '-0.2');
  assert.equal(
    (
      await db.erpStockLevel.findFirst({
        where: { productId: kit.id, locationId: wh.id },
      })
    ).qty,
    10,
  );
  assert.equal(i1.buyerGstin, '36ABCDE1234F1Z5');
  await assert.rejects(
    db.erpSalesDoc.update({ where: { id: i1.id }, data: { total: '1' } }),
    /frozen/,
  );
  await assert.rejects(
    db.erpSalesLine.updateMany({ where: { docId: i1.id }, data: { qty: '1' } }),
    /frozen/,
  );
  await assert.rejects(
    db.erpSalesDoc.delete({ where: { id: i1.id } }),
    /cannot be deleted/,
  );

  // Inter-state invoice (Karnataka derived from the state name) → IGST
  const d2 = await sales.create(
    {
      kind: 'INVOICE',
      erpSchoolId: ka.id,
      issueDate: '2026-09-01',
      lines: [
        {
          description: 'Workshop',
          hsnSac: '999293',
          qty: 1,
          unitPrice: 10000,
          gstRate: 18,
        },
      ],
    } as any,
    actor,
  );
  const i2 = await sales.issue(d2.id, actor);
  assert.equal(i2.igst.toString(), '1800');
  assert.equal(i2.placeOfSupply, '29');

  // Payments: partial with TDS, auto-allocation, over-allocation refused, reversal
  const p1 = await pay.record(
    {
      erpSchoolId: tg.id,
      receivedOn: '2026-11-19',
      amount: 20000,
      tds: 1000,
      mode: 'NEFT',
      allocations: [{ invoiceId: i1.id, amount: 21000 }],
    } as any,
    actor,
  );
  assert.equal(p1.allocations.length, 1);
  await assert.rejects(
    pay.record(
      {
        erpSchoolId: tg.id,
        receivedOn: '2026-11-19',
        amount: 50000,
        mode: 'UPI',
        allocations: [{ invoiceId: i1.id, amount: 40000 }],
      } as any,
      actor,
    ),
    /only has 32560.00 outstanding/,
  );
  const p2 = await pay.record(
    {
      erpSchoolId: tg.id,
      receivedOn: '2026-11-19',
      amount: 40000,
      mode: 'UPI',
      autoAllocate: true,
    } as any,
    actor,
  );
  assert.deepEqual(
    p2.allocations.map((a: any) => a.amount),
    ['32560.00'],
  ); // 7440 left as advance
  let got = await sales.get(i1.id);
  assert.equal(got.balance, '0.00');
  await pay.reverse(p2.id, 'cheque bounced', actor);
  got = await sales.get(i1.id);
  assert.equal(got.balance, '32560.00');
  await assert.rejects(pay.reverse(p2.id, 'again', actor), /Already reversed/);
  await assert.rejects(db.erpPayment.deleteMany({}), /append-only/);

  // Cancel is refused once paid; credit note returns 2 kits to the warehouse
  await assert.rejects(
    sales.cancel(i1.id, 'oops', actor),
    /payments or credit notes/,
  );
  const kitLine = got.lines.find((l: any) => l.productId === kit.id);
  const cn = await sales.creditNote(
    i1.id,
    {
      reason: '2 kits damaged',
      lines: [{ sourceLineId: kitLine!.id, qty: 2 }],
      restockLocationId: wh.id,
    } as any,
    actor,
  );
  assert.match(cn.number!, /^CN\//);
  assert.equal(Number(cn.taxable), 7998);
  await assert.rejects(
    sales.creditNote(
      i1.id,
      {
        reason: 'too many',
        lines: [{ sourceLineId: kitLine!.id, qty: 9 }],
      } as any,
      actor,
    ),
    /only 8.00 left/,
  );
  assert.equal(
    (
      await db.erpStockLevel.findFirst({
        where: { productId: kit.id, locationId: wh.id },
      })
    ).qty,
    12,
  );

  // Cancelling an unpaid invoice reverses its stock
  const d3 = await sales.create(
    {
      kind: 'INVOICE',
      erpSchoolId: tg.id,
      stockLocationId: wh.id,
      lines: [{ productId: kit.id, qty: 5 }],
    } as any,
    actor,
  );
  const i3 = await sales.issue(d3.id, actor);
  assert.equal(
    (
      await db.erpStockLevel.findFirst({
        where: { productId: kit.id, locationId: wh.id },
      })
    ).qty,
    7,
  );
  await sales.cancel(i3.id, 'raised twice', actor);
  assert.equal(
    (
      await db.erpStockLevel.findFirst({
        where: { productId: kit.id, locationId: wh.id },
      })
    ).qty,
    12,
  );

  // Draft discard; numbered docs can't be discarded
  const d4 = await sales.create(
    {
      kind: 'INVOICE',
      erpSchoolId: tg.id,
      lines: [{ productId: svc.id, qty: 1 }],
    } as any,
    actor,
  );
  await sales.discard(d4.id, actor);
  await assert.rejects(sales.discard(i1.id, actor), /unnumbered drafts/);

  // Reports
  const out = await fin.outstanding(new Date('2026-12-31T00:00:00Z'));
  const tgRow = out.schools.find((s: any) => s.erpSchoolId === tg.id);
  const kaRow = out.schools.find((s: any) => s.erpSchoolId === ka.id);
  const cnTotal = Number(cn.total);
  assert.equal(
    Number(tgRow!.outstanding).toFixed(2),
    (32560 - cnTotal).toFixed(2),
  );
  assert.equal(kaRow!.d90plus, '11800.00'); // due 2026-10-01 (30-day default terms) → 91 days late
  const st = await fin.statement(tg.id);
  assert.equal(st.closing, (32560 - cnTotal).toFixed(2));
  const gst = await fin.gst('2026-04-01', '2027-03-31');
  assert.equal(gst.b2b.length, 2); // INV + CN for the registered school
  assert.ok(gst.b2c.some((r: any) => r.placeOfSupply === '29'));
  const pdf = await buildSalesPdf(
    {
      ...(await db.erpSalesDoc.findUnique({
        where: { id: i1.id },
        include: { lines: true, sourceDoc: true },
      })),
    },
    await db.erpSettings.findUnique({ where: { id: 1 } }),
  );
  assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
  writeFileSync(process.argv[2] ?? '/dev/null', pdf);

  console.log('ERP P2 integration OK', {
    invoice: i1.number,
    cn: cn.number,
    cnTotal: cn.total.toString(),
    outstanding: tgRow!.outstanding,
    ka: kaRow,
    gstTotals: gst.totals,
  });
  await db.$disconnect();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
