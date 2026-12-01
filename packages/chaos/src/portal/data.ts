/** Fixed data for the fictional billing portal "Tallyfield". Nothing here is real. */
export const BRAND_NAME = 'Tallyfield';

export interface LineItem {
  description: string;
  quantity: number;
  unitPrice: number;
}

export interface Invoice {
  number: string;
  customer: string;
  contact: string;
  email: string;
  issued: string;
  due: string;
  status: 'Open' | 'Paid' | 'Overdue' | 'Draft';
  items: LineItem[];
}

export const INVOICES: Invoice[] = [
  {
    number: 'INV-1042',
    customer: 'Harbor & Finch Ltd',
    contact: 'Mirela Oduya',
    email: 'ap@harborfinch.example',
    issued: '2026-11-02',
    due: '2026-12-02',
    status: 'Open',
    items: [
      { description: 'Platform subscription, Team plan (November)', quantity: 1, unitPrice: 2400 },
      { description: 'Additional seats', quantity: 14, unitPrice: 95 },
      { description: 'Priority support add-on', quantity: 1, unitPrice: 1090 },
    ],
  },
  {
    number: 'INV-1041',
    customer: 'Quillon Freight Co',
    contact: 'Tomas Reyes-Lind',
    email: 'billing@quillonfreight.example',
    issued: '2026-10-28',
    due: '2026-11-27',
    status: 'Overdue',
    items: [
      { description: 'Platform subscription, Business plan (October)', quantity: 1, unitPrice: 5200 },
      { description: 'Data export API', quantity: 1, unitPrice: 640 },
    ],
  },
  {
    number: 'INV-1040',
    customer: 'Bramblewood Clinics',
    contact: 'Aiko Fernsby',
    email: 'accounts@bramblewood.example',
    issued: '2026-10-21',
    due: '2026-11-20',
    status: 'Paid',
    items: [{ description: 'Platform subscription, Team plan (October)', quantity: 1, unitPrice: 2400 }],
  },
  {
    number: 'INV-1039',
    customer: 'Osprey Tooling GmbH',
    contact: 'Lukas Brandtner',
    email: 'rechnung@ospreytooling.example',
    issued: '2026-10-15',
    due: '2026-11-14',
    status: 'Paid',
    items: [
      { description: 'Platform subscription, Business plan (October)', quantity: 1, unitPrice: 5200 },
      { description: 'Onboarding workshop', quantity: 2, unitPrice: 1375.5 },
    ],
  },
  {
    number: 'INV-1038',
    customer: 'Marlowe Print Works',
    contact: 'Dana Whitcombe',
    email: 'finance@marloweprint.example',
    issued: '2026-10-09',
    due: '2026-11-08',
    status: 'Overdue',
    items: [{ description: 'Platform subscription, Starter plan (October)', quantity: 1, unitPrice: 780 }],
  },
  {
    number: 'INV-1037',
    customer: 'Tessellate Labs',
    contact: 'Priyanka Venn',
    email: 'ops@tessellatelabs.example',
    issued: '2026-10-02',
    due: '2026-11-01',
    status: 'Paid',
    items: [
      { description: 'Platform subscription, Team plan (October)', quantity: 1, unitPrice: 2400 },
      { description: 'Additional seats', quantity: 6, unitPrice: 95 },
    ],
  },
  {
    number: 'INV-1036',
    customer: 'Cinder Lane Bakery Group',
    contact: 'Joss Aldermere',
    email: 'office@cinderlane.example',
    issued: '2026-09-26',
    due: '2026-10-26',
    status: 'Paid',
    items: [{ description: 'Platform subscription, Starter plan (September)', quantity: 1, unitPrice: 780 }],
  },
  {
    number: 'INV-1035',
    customer: 'Northgate Robotics',
    contact: 'Ilse Varga',
    email: 'payables@northgaterobotics.example',
    issued: '2026-09-19',
    due: '2026-10-19',
    status: 'Draft',
    items: [
      { description: 'Platform subscription, Business plan (September)', quantity: 1, unitPrice: 5200 },
      { description: 'Custom integration, phase 1', quantity: 1, unitPrice: 8450.25 },
    ],
  },
];

export function invoiceTotal(invoice: Invoice): number {
  return Math.round(invoice.items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0) * 100) / 100;
}

export function money(value: number): string {
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function findInvoice(number: string): Invoice | undefined {
  return INVOICES.find((invoice) => invoice.number === number);
}

/** The demo account. The password is a placeholder for a local mock; it protects nothing. */
export const ACCOUNT = { email: 'ops@example.com', password: 'tallyfield-demo', name: 'Robin Castell', company: 'Castell & Marsh Studio' };

export interface BillingSettings {
  company: string;
  billing_email: string;
  vat: string;
  po_prefix: string;
  currency: string;
}

export const DEFAULT_SETTINGS: BillingSettings = { company: 'Castell & Marsh Studio', billing_email: 'accounts@castellmarsh.example', vat: '', po_prefix: 'CM-', currency: 'USD' };

/** What the invoice list looks like as data: the expected result of extracting it. */
export function invoiceRows(): Array<{ number: string; customer: string; issued: string; due: string; amount: number; status: Invoice['status'] }> {
  return INVOICES.map((invoice) => ({ number: invoice.number, customer: invoice.customer, issued: invoice.issued, due: invoice.due, amount: invoiceTotal(invoice), status: invoice.status }));
}
