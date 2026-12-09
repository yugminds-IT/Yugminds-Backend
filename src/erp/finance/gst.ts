/**
 * GST maths for invoices, all in integer paise so rupee rounding is exact.
 * Per line: taxable = qty × price − discount; intra-state splits tax into
 * CGST + SGST (each at half the rate), inter-state charges IGST. The invoice
 * total is rounded to the nearest rupee and the difference shown as round-off.
 */
export interface GstLineIn {
  qty: number | string;
  unitPrice: number | string;
  discountPct?: number | string;
  gstRate: number | string;
}
export interface GstLineOut {
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
  total: number;
}
export interface GstTotals {
  lines: GstLineOut[];
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
  roundOff: number;
  total: number;
}

/** Decimal string/number → integer at `scale` decimals, without float drift. */
export function toInt(v: number | string, scale = 2): number {
  const s = String(v).trim();
  if (!/^-?\d+(\.\d+)?$/.test(s)) throw new Error(`Not a number: ${s}`);
  const neg = s.startsWith('-');
  const [i, f = ''] = s.replace('-', '').split('.');
  const frac = f.padEnd(scale + 1, '0');
  let n = Number(i) * 10 ** scale + Number(frac.slice(0, scale) || 0);
  if (Number(frac[scale]) >= 5) n += 1; // round half up on the next digit
  return neg ? -n : n;
}

/** Paise → "1234.50" */
export const rupees = (paise: number) => {
  const neg = paise < 0;
  const a = Math.abs(paise);
  return `${neg ? '-' : ''}${Math.floor(a / 100)}.${String(a % 100).padStart(2, '0')}`;
};

const div = (a: number, b: number) => Math.round(a / b); // all inputs ≥ 0

export function computeGst(lines: GstLineIn[], intraState: boolean): GstTotals {
  const out = lines.map((l) => {
    const qty = toInt(l.qty, 2); // hundredths
    const price = toInt(l.unitPrice, 2); // paise
    const disc = toInt(l.discountPct ?? 0, 2); // basis points of %
    const rate = toInt(l.gstRate, 2); // 18% → 1800
    if (qty < 0 || price < 0 || disc < 0 || disc > 10000 || rate < 0)
      throw new Error('Invalid line');
    const gross = qty * price; // paise × 100
    const taxable = div(gross * (10000 - disc), 100 * 10000);
    const half = intraState ? div(taxable * rate, 20000) : 0;
    const igst = intraState ? 0 : div(taxable * rate, 10000);
    return {
      taxable,
      cgst: half,
      sgst: half,
      igst,
      total: taxable + 2 * half + igst,
    };
  });
  const sum = (k: keyof GstLineOut) => out.reduce((s, l) => s + l[k], 0);
  const exact = sum('total');
  const total = Math.round(exact / 100) * 100;
  return {
    lines: out,
    taxable: sum('taxable'),
    cgst: sum('cgst'),
    sgst: sum('sgst'),
    igst: sum('igst'),
    roundOff: total - exact,
    total,
  };
}

const ONES = [
  '',
  'One',
  'Two',
  'Three',
  'Four',
  'Five',
  'Six',
  'Seven',
  'Eight',
  'Nine',
  'Ten',
  'Eleven',
  'Twelve',
  'Thirteen',
  'Fourteen',
  'Fifteen',
  'Sixteen',
  'Seventeen',
  'Eighteen',
  'Nineteen',
];
const TENS = [
  '',
  '',
  'Twenty',
  'Thirty',
  'Forty',
  'Fifty',
  'Sixty',
  'Seventy',
  'Eighty',
  'Ninety',
];
const two = (n: number) =>
  n < 20
    ? ONES[n]
    : `${TENS[Math.floor(n / 10)]}${n % 10 ? ' ' + ONES[n % 10] : ''}`;
const three = (n: number) =>
  [n >= 100 ? `${ONES[Math.floor(n / 100)]} Hundred` : '', two(n % 100)]
    .filter(Boolean)
    .join(' ');

/** Indian numbering: 125050 paise → "Rupees One Thousand Two Hundred Fifty and Fifty Paise Only" */
export function amountInWords(paise: number): string {
  const r = Math.floor(Math.abs(paise) / 100);
  const p = Math.abs(paise) % 100;
  const parts: string[] = [];
  const crore = Math.floor(r / 1e7);
  const lakh = Math.floor((r % 1e7) / 1e5);
  const thousand = Math.floor((r % 1e5) / 1e3);
  const rest = r % 1e3;
  if (crore) parts.push(`${crore >= 100 ? three(crore) : two(crore)} Crore`);
  if (lakh) parts.push(`${two(lakh)} Lakh`);
  if (thousand) parts.push(`${two(thousand)} Thousand`);
  if (rest) parts.push(three(rest));
  const words = parts.join(' ') || 'Zero';
  return `Rupees ${words}${p ? ` and ${two(p)} Paise` : ''} Only`;
}

/** GST state codes (place of supply). */
export const GST_STATES: Record<string, string> = {
  '01': 'Jammu and Kashmir',
  '02': 'Himachal Pradesh',
  '03': 'Punjab',
  '04': 'Chandigarh',
  '05': 'Uttarakhand',
  '06': 'Haryana',
  '07': 'Delhi',
  '08': 'Rajasthan',
  '09': 'Uttar Pradesh',
  '10': 'Bihar',
  '11': 'Sikkim',
  '12': 'Arunachal Pradesh',
  '13': 'Nagaland',
  '14': 'Manipur',
  '15': 'Mizoram',
  '16': 'Tripura',
  '17': 'Meghalaya',
  '18': 'Assam',
  '19': 'West Bengal',
  '20': 'Jharkhand',
  '21': 'Odisha',
  '22': 'Chhattisgarh',
  '23': 'Madhya Pradesh',
  '24': 'Gujarat',
  '26': 'Dadra and Nagar Haveli and Daman and Diu',
  '27': 'Maharashtra',
  '29': 'Karnataka',
  '30': 'Goa',
  '31': 'Lakshadweep',
  '32': 'Kerala',
  '33': 'Tamil Nadu',
  '34': 'Puducherry',
  '35': 'Andaman and Nicobar Islands',
  '36': 'Telangana',
  '37': 'Andhra Pradesh',
  '38': 'Ladakh',
};

/** Best-effort state name → code (for LMS schools whose state is free text). */
export function stateCodeFor(name?: string | null): string | null {
  const n = name?.toLowerCase().replace(/[^a-z]/g, '');
  if (!n) return null;
  const hit = Object.entries(GST_STATES).find(
    ([, v]) => v.toLowerCase().replace(/[^a-z]/g, '') === n,
  );
  return (
    hit?.[0] ??
    (n === 'orissa'
      ? '21'
      : n === 'pondicherry'
        ? '34'
        : n === 'newdelhi'
          ? '07'
          : null)
  );
}
