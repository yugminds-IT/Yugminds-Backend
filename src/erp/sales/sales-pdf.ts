import * as fs from 'fs';
import * as path from 'path';
import type { ErpSalesDoc, ErpSalesLine, ErpSettings } from '@prisma/client';
import { amountInWords, GST_STATES, toInt } from '../finance/gst';

// Same asset lookup as common/reports/report-pdf.ts (src/erp/sales → src/assets; dist likewise).
const FONTS = [
  path.join(__dirname, '../../assets/fonts'),
  path.join(__dirname, '../../../assets/fonts'),
].find((p) => fs.existsSync(p));

const TITLE = {
  QUOTATION: 'Quotation',
  INVOICE: 'Tax invoice',
  CREDIT_NOTE: 'Credit note',
} as const;
const inr = (v: { toString(): string } | number) => {
  const n = typeof v === 'number' ? v : Number(v.toString());
  const s = Math.abs(n).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${n < 0 ? '-' : ''}₹${s}`;
};
const date = (d: Date | null) =>
  d ? d.toISOString().slice(0, 10).split('-').reverse().join('-') : '-';

export function buildSalesPdf(
  doc: ErpSalesDoc & {
    lines: ErpSalesLine[];
    sourceDoc?: { number: string | null } | null;
  },
  co: ErpSettings | null,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const PDFDocument = require('pdfkit');
    const pdf = new PDFDocument({
      size: 'A4',
      margin: 40,
      info: { Title: `${TITLE[doc.kind]} ${doc.number ?? 'draft'}` },
    });
    const chunks: Buffer[] = [];
    pdf.on('data', (c: Buffer) => chunks.push(c));
    pdf.on('end', () => resolve(Buffer.concat(chunks)));
    pdf.on('error', reject);
    // DejaVu has the ₹ glyph; the built-in Helvetica does not.
    const reg = FONTS && fs.existsSync(path.join(FONTS, 'DejaVuSans.ttf'));
    pdf.registerFont(
      'R',
      reg ? path.join(FONTS, 'DejaVuSans.ttf') : 'Helvetica',
    );
    pdf.registerFont(
      'B',
      reg ? path.join(FONTS, 'DejaVuSans-Bold.ttf') : 'Helvetica-Bold',
    );

    const L = 40;
    const W = pdf.page.width - 80;
    const ink = '#0b1b3a';
    const soft = '#55617a';
    const line = (y: number) =>
      pdf
        .moveTo(L, y)
        .lineTo(L + W, y)
        .lineWidth(0.6)
        .strokeColor('#c9d2e6')
        .stroke();

    // Header: logo + company left, document right
    let tx = L;
    const m = /^data:image\/(?:png|jpeg);base64,(.+)$/.exec(co?.logo ?? '');
    if (m) {
      try {
        pdf.image(Buffer.from(m[1], 'base64'), L, 40, { fit: [90, 50] });
        tx = L + 100;
      } catch {
        // unreadable logo → header without it
      }
    }
    pdf
      .fillColor(ink)
      .font('B')
      .fontSize(14)
      .text(co?.legalName || 'Company name not set', tx, 40, {
        width: W * 0.6 - (tx - L),
      });
    pdf.font('R').fontSize(8.5).fillColor(soft);
    [
      co?.address,
      co?.gstin ? `GSTIN ${co.gstin}` : null,
      co?.stateCode
        ? `State ${GST_STATES[co.stateCode] ?? ''} (${co.stateCode})`
        : null,
      [co?.phone, co?.email].filter(Boolean).join('  '),
    ]
      .filter(Boolean)
      .forEach((t) =>
        pdf.text(t!, tx, undefined, { width: W * 0.6 - (tx - L) }),
      );
    const headBottom = Math.max(pdf.y, m && tx > L ? 94 : 0);
    pdf
      .font('B')
      .fontSize(16)
      .fillColor(ink)
      .text(TITLE[doc.kind].toUpperCase(), L + W * 0.6, 40, {
        width: W * 0.4,
        align: 'right',
      });
    pdf.font('R').fontSize(9).fillColor(ink);
    const meta = [
      `No. ${doc.number ?? 'DRAFT'}`,
      `Date ${date(doc.issueDate)}`,
      doc.kind === 'INVOICE' && doc.dueDate ? `Due ${date(doc.dueDate)}` : null,
      doc.kind === 'CREDIT_NOTE' && doc.sourceDoc?.number
        ? `Against ${doc.sourceDoc.number}`
        : null,
      doc.status === 'CANCELLED' ? 'CANCELLED' : null,
    ].filter(Boolean) as string[];
    meta.forEach((t) =>
      pdf.text(t, L + W * 0.6, pdf.y, { width: W * 0.4, align: 'right' }),
    );

    let y = Math.max(headBottom, pdf.y) + 12;
    line(y);
    y += 8;
    pdf.font('B').fontSize(8).fillColor(soft).text('BILL TO', L, y);
    pdf
      .font('B')
      .fontSize(10)
      .fillColor(ink)
      .text(doc.billingName ?? '-', L, y + 11, { width: W * 0.6 });
    pdf.font('R').fontSize(8.5).fillColor(soft);
    if (doc.billingAddress) pdf.text(doc.billingAddress, { width: W * 0.6 });
    if (doc.buyerGstin)
      pdf.text(`GSTIN ${doc.buyerGstin}`, L, undefined, { width: W * 0.6 });
    if (doc.buyerPan)
      pdf.text(`PAN ${doc.buyerPan}`, L, undefined, { width: W * 0.6 });
    const contact = [doc.buyerPhone, doc.buyerEmail].filter(Boolean).join('  ');
    if (contact) pdf.text(contact, L, undefined, { width: W * 0.6 });
    const leftBottom = pdf.y;
    const pos = doc.placeOfSupply;
    pdf.text(
      pos ? `Place of supply: ${GST_STATES[pos] ?? ''} (${pos})` : '',
      L + W * 0.6,
      y + 11,
      { width: W * 0.4, align: 'right' },
    );
    y = Math.max(leftBottom, pdf.y) + 14;

    // Lines
    const cols = [
      { h: '#', w: 0.04, a: 'left' },
      { h: 'Item', w: 0.32, a: 'left' },
      { h: 'HSN/SAC', w: 0.1, a: 'left' },
      { h: 'Qty', w: 0.08, a: 'right' },
      { h: 'Rate', w: 0.12, a: 'right' },
      { h: 'Disc %', w: 0.07, a: 'right' },
      { h: 'GST %', w: 0.07, a: 'right' },
      { h: 'Amount', w: 0.2, a: 'right' },
    ] as const;
    const row = (cells: string[], bold = false) => {
      pdf
        .font(bold ? 'B' : 'R')
        .fontSize(8.5)
        .fillColor(ink);
      let x = L;
      const h = Math.max(
        ...cells.map((c, i) =>
          pdf.heightOfString(c, { width: W * cols[i].w - 4 }),
        ),
      );
      if (y + h > pdf.page.height - 160) {
        pdf.addPage();
        y = 40;
      }
      cells.forEach((c, i) => {
        pdf.text(c, x, y, { width: W * cols[i].w - 4, align: cols[i].a });
        x += W * cols[i].w;
      });
      y += h + 6;
    };
    pdf.rect(L, y - 3, W, 16).fill('#eef3fc');
    row(
      cols.map((c) => c.h),
      true,
    );
    doc.lines
      .sort((a, b) => a.position - b.position)
      .forEach((l, i) =>
        row([
          String(i + 1),
          l.description,
          l.hsnSac ?? '',
          `${Number(l.qty)} ${l.unit}`,
          inr(l.unitPrice),
          Number(l.discountPct) ? String(Number(l.discountPct)) : '',
          String(Number(l.gstRate)),
          inr(l.taxable),
        ]),
      );
    line(y);
    y += 8;

    // Totals (right) + tax summary by HSN/rate (left)
    const totals: [string, string][] = [['Taxable value', inr(doc.taxable)]];
    if (doc.intraState)
      totals.push(['CGST', inr(doc.cgst)], ['SGST', inr(doc.sgst)]);
    else totals.push(['IGST', inr(doc.igst)]);
    if (toInt(doc.roundOff.toString()))
      totals.push(['Round off', inr(doc.roundOff)]);
    const ty = y;
    totals.forEach(([k, v]) => {
      pdf
        .font('R')
        .fontSize(9)
        .fillColor(soft)
        .text(k, L + W * 0.6, y, { width: W * 0.2, align: 'right' });
      pdf
        .fillColor(ink)
        .text(v, L + W * 0.8, y, { width: W * 0.2, align: 'right' });
      y += 14;
    });
    pdf
      .font('B')
      .fontSize(11)
      .fillColor(ink)
      .text('Total', L + W * 0.6, y + 2, { width: W * 0.2, align: 'right' });
    pdf.text(inr(doc.total), L + W * 0.8, y + 2, {
      width: W * 0.2,
      align: 'right',
    });
    y += 22;

    const summary = new Map<string, { taxable: number; tax: number }>();
    for (const l of doc.lines) {
      const k = `${l.hsnSac ?? '-'} @ ${Number(l.gstRate)}%`;
      const s = summary.get(k) ?? { taxable: 0, tax: 0 };
      s.taxable += toInt(l.taxable.toString());
      s.tax +=
        toInt(l.cgst.toString()) +
        toInt(l.sgst.toString()) +
        toInt(l.igst.toString());
      summary.set(k, s);
    }
    let sy = ty;
    pdf
      .font('B')
      .fontSize(8)
      .fillColor(soft)
      .text('TAX SUMMARY (HSN/SAC @ RATE)', L, sy);
    sy += 12;
    pdf.font('R').fontSize(8.5).fillColor(ink);
    for (const [k, s] of summary) {
      pdf.text(
        `${k}: taxable ${inr(s.taxable / 100)}, tax ${inr(s.tax / 100)}`,
        L,
        sy,
        { width: W * 0.55 },
      );
      sy += 12;
    }
    y = Math.max(y, sy) + 6;
    pdf
      .font('B')
      .fontSize(9)
      .fillColor(ink)
      .text(amountInWords(toInt(doc.total.toString())), L, y, { width: W });
    y = pdf.y + 12;

    const foot = [
      doc.kind === 'CREDIT_NOTE' && doc.reason ? ['Reason', doc.reason] : null,
      doc.notes ? ['Notes', doc.notes] : null,
      doc.kind !== 'CREDIT_NOTE' && co?.bankDetails
        ? ['Bank details', co.bankDetails]
        : null,
      doc.terms ? ['Terms', doc.terms] : null,
    ].filter(Boolean) as [string, string][];
    for (const [k, v] of foot) {
      if (y > pdf.page.height - 120) {
        pdf.addPage();
        y = 40;
      }
      pdf.font('B').fontSize(8).fillColor(soft).text(k.toUpperCase(), L, y);
      pdf
        .font('R')
        .fontSize(8.5)
        .fillColor(ink)
        .text(v, L, y + 11, { width: W * 0.6 });
      y = pdf.y + 10;
    }
    if (y > pdf.page.height - 90) {
      pdf.addPage();
      y = 40;
    }
    pdf
      .font('R')
      .fontSize(9)
      .fillColor(ink)
      .text(`For ${co?.legalName ?? ''}`, L + W * 0.6, y + 10, {
        width: W * 0.4,
        align: 'right',
      });
    pdf
      .fillColor(soft)
      .fontSize(8)
      .text('Authorised signatory', L + W * 0.6, y + 50, {
        width: W * 0.4,
        align: 'right',
      });
    if (doc.status === 'DRAFT')
      pdf
        .fillColor('#c2321f')
        .fontSize(8)
        .text('Draft, not a valid tax document', L, y + 50);
    pdf.end();
  });
}
