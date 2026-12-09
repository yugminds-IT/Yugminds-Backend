import { ErpRole } from '@prisma/client';

/** Every permission the ERP checks. Grouped by module; extend per phase. */
export const ERP_PERMS = [
  'erp.view',
  'members.manage',
  'settings.manage',
  'audit.view',
  'schools.sync',
  'schools.edit',
  'products.manage',
  'stock.move', // receive / issue / return / transfer / assemble
  'stock.adjust', // adjust, damage, consume, reverse
  'sales.quote', // quotations
  'sales.invoice', // draft + issue invoices, credit notes
  'sales.cancel', // cancel an issued invoice
  'contracts.manage', // STEM program contracts: create, revise, generate invoices
  'payments.record',
  'payments.reverse',
  'finance.view', // outstanding, statements, GST reports
  'purchase.manage', // vendors, purchase orders, vendor bills
  'purchase.receive', // receive goods against a PO
  'payables.pay', // pay vendors, reimburse expenses, reverse vendor payments
  'events.manage',
  'staff.manage',
  'expenses.submit',
  'expenses.approve',
] as const;
export type ErpPerm = (typeof ERP_PERMS)[number];

const ROLE_PERMS: Record<ErpRole, readonly ErpPerm[]> = {
  OWNER: ERP_PERMS,
  ACCOUNTS: [
    'erp.view',
    'audit.view',
    'schools.edit',
    'sales.quote',
    'sales.invoice',
    'sales.cancel',
    'contracts.manage',
    'payments.record',
    'payments.reverse',
    'finance.view',
    'purchase.manage',
    'payables.pay',
    'expenses.submit',
    'expenses.approve',
  ],
  SALES: [
    'erp.view',
    'schools.edit',
    'sales.quote',
    'contracts.manage',
    'finance.view',
    'events.manage',
    'expenses.submit',
  ],
  INVENTORY: [
    'erp.view',
    'products.manage',
    'stock.move',
    'stock.adjust',
    'purchase.manage',
    'purchase.receive',
    'expenses.submit',
  ],
  EVENTS: ['erp.view', 'stock.move', 'events.manage', 'expenses.submit'],
  HR: ['erp.view', 'staff.manage', 'expenses.submit', 'expenses.approve'],
  VIEWER: ['erp.view'],
};

/** Effective permissions: role grants plus any extra grants (unknown strings ignored). */
export function resolvePerms(role: ErpRole, extra: string[] = []): ErpPerm[] {
  const known = new Set<string>(ERP_PERMS);
  return [
    ...new Set([
      ...ROLE_PERMS[role],
      ...extra.filter((p): p is ErpPerm => known.has(p)),
    ]),
  ];
}
