/**
 * PDF Invoice Generator — Farmilky (backend-v2 port).
 * Renders a branded A4 invoice: header → customer/meta boxes → invoice
 * summary → product summary → transaction ledger (detailed only) → notes →
 * payment options (UPI QR). Accepts both the v2 drizzle row shape and the
 * legacy mongoose shape via a normalizer.
 */
import { and, eq } from 'drizzle-orm';
import { db } from '../db/client.js';
import { invoiceLineItems, invoiceProductSummary, invoices, tenants, users } from '../db/schema/index.js';
import type { DBOrTx } from '../types/index.js';
import { env, isWorkersRuntime } from '../config/env.js';

// ── Public input types ──────────────────────────────────────────────────────
export interface PdfCustomer {
  name?: string | null;
  phone?: string | null;
  email?: string | null;
}

export interface PdfLineItem {
  date?: string | Date | null;
  entryDate?: string | Date | null;
  description?: string | null;
  category?: string | null;
  productName?: string | null;
  variantLabel?: string | null;
  quantity?: string | number | null;
  unit?: string | null;
  unitPrice?: string | number | null;
  amount?: string | number | null;
  entryType?: string | null;
}

export interface PdfProductRow {
  productId?: string | null;
  productName?: string | null;
  variantLabel?: string | null;
  unit?: string | null;
  totalQuantity?: string | number | null;
  avgRate?: string | number | null;
  totalAmount?: string | number | null;
  paidAmount?: string | number | null;
  outstandingAmount?: string | number | null;
  rateBreakdown?: Array<{ rate: number; quantity: number; amount: number }>;
}

export interface PdfTenant {
  name?: string | null;
  brandPhone?: string | null;
  upiId?: string | null;
  upiName?: string | null;
  brandLogoUrl?: string | null;
}

export interface PdfInvoice {
  id?: string;
  invoiceNumber: string;
  status?: string | null;
  billingMonth?: number | null;
  billingYear?: number | null;
  billingPeriod?: { month: number; year: number } | null;
  previousBalance?: string | number | null;
  totalCharges?: string | number | null;
  orderCredits?: string | number | null;
  totalPayments?: string | number | null;
  totalAdjustments?: string | number | null;
  totalRefunds?: string | number | null;
  netAmountDue?: string | number | null;
  notes?: string | null;
  isEarlyBilling?: boolean | null;
  sentAt?: string | Date | null;
  paidAt?: string | Date | null;
  createdAt?: string | Date | null;
  productSummary?: PdfProductRow[] | null;
  lineItems?: PdfLineItem[] | null;
  customer?: PdfCustomer | null;
  user?: PdfCustomer | null;
  // Legacy populated shape: userId = { name, phone, email }
  userId?: PdfCustomer | string | null;
}

export interface PdfOptions {
  detailed?: boolean;
  upiId?: string;
  upiName?: string;
  phone?: string;
  tenantId?: string;
}

// Lazily load Node-only PDF renderers so they are not statically bundled into
// the Cloudflare Worker. Throws a clear error when called from the Workers runtime.
let pdfRenderers: { PDFDocument: unknown; QRCode: unknown } | undefined;
async function loadPdfRenderers(): Promise<{ PDFDocument: unknown; QRCode: unknown }> {
  if (pdfRenderers) return pdfRenderers;
  if (isWorkersRuntime()) {
    throw new Error(
      'PDF generation is not available in Cloudflare Workers. pdfkit/qrcode require a Node.js runtime.',
    );
  }
  const PDFDocumentModule = await import('pdfkit/js/pdfkit.standalone.js');
  const QRCodeModule = await import('qrcode');
  pdfRenderers = { PDFDocument: PDFDocumentModule.default, QRCode: QRCodeModule.default };
  return pdfRenderers;
}

// ── Brand / palette ─────────────────────────────────────────────────────────
const C = {
  greenDark: '#1a4731',
  green: '#3d7a5c',
  greenLight: '#f0f7f3',
  greenBorder: '#b8d9c7',
  greenText: '#7dbf9a',
  greenSubtle: '#b2d8c4',
  greenTitleBg: '#f0f7f3',
  greenTitleText: '#1a4731',
  greenAccent: '#3d7a5c',
  credit: '#1e6642',
  settled: '#1a5c38',
  debit: '#b91c1c',
  due: '#9a1c1c',
  text: '#0f172a',
  muted: '#64748b',
  border: '#e8ede9',
  borderMid: '#c4dfd0',
  white: '#ffffff',
  rowAlt: '#f8fbf9',
  bgAlt: '#f1f5f9',
  surfaceMuted: '#f4fbf7',
};

const STATUS_LABELS: Record<string, string> = {
  draft: 'DRAFT',
  sent: 'SENT',
  paid: 'PAID',
  partially_paid: 'PARTIAL',
  overdue: 'OVERDUE',
  cancelled: 'CANCELLED',
  void: 'VOID',
};
const STATUS_BG: Record<string, string> = {
  draft: '#64748b',
  sent: '#2563eb',
  paid: '#059669',
  partially_paid: '#d97706',
  overdue: '#dc2626',
  cancelled: '#94a3b8',
  void: '#94a3b8',
};

// Helvetica (built-in) lacks the rupee glyph — use "Rs." as print-safe fallback.
const fmtNum = (n: string | number | null | undefined): string =>
  Math.abs(Number(n ?? 0)).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
const fmt = (n: string | number | null | undefined): string => `Rs.${fmtNum(n)}`;
const fmtC = (n: string | number | null | undefined): string => `(Rs.${fmtNum(n)})`;

function fmtDate(d: string | Date | null | undefined): string {
  if (!d) return '--';
  const dt = new Date(d);
  return Number.isNaN(dt.getTime())
    ? '--'
    : dt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
}

function monthLabel(month: number, year: number): string {
  return new Date(year, month - 1, 1).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
}

// ── Normalized render model ─────────────────────────────────────────────────
interface NormLine {
  date: string | Date | null;
  description: string;
  productName: string | null;
  variantLabel: string | null;
  quantity: string | number | null;
  unit: string | null;
  amount: number;
  entryType: string;
}

interface NormProduct {
  productName: string;
  variantLabel: string;
  unit: string;
  totalQuantity: number;
  avgRate: number;
  totalAmount: number;
  paidAmount: number;
  outstandingAmount: number;
  rateBreakdown: Array<{ rate: number; quantity: number; amount: number }>;
}

interface NormInvoice {
  invoiceNumber: string;
  status: string;
  month: number;
  year: number;
  previousBalance: number;
  totalCharges: number;
  orderCredits: number;
  totalPayments: number;
  totalAdjustments: number;
  totalRefunds: number;
  netAmountDue: number;
  notes: string | null;
  isEarlyBilling: boolean;
  sentAt: string | Date | null;
  paidAt: string | Date | null;
  createdAt: string | Date | null;
  customer: { name: string; phone: string; email: string | null };
  products: NormProduct[];
  lines: NormLine[];
}

function normalize(
  inv: PdfInvoice,
  fallbackLines: PdfLineItem[] = [],
  fallbackCustomer: PdfCustomer | null = null,
  fallbackProducts: PdfProductRow[] = [],
): NormInvoice {
  const rawCustomer =
    inv.customer ??
    inv.user ??
    (inv.userId && typeof inv.userId === 'object' ? inv.userId : null) ??
    fallbackCustomer ??
    {};
  const rawLines = inv.lineItems ?? fallbackLines;
  const rawProducts = inv.productSummary ?? fallbackProducts;
  return {
    invoiceNumber: inv.invoiceNumber,
    status: inv.status ?? 'draft',
    month: inv.billingMonth ?? inv.billingPeriod?.month ?? 1,
    year: inv.billingYear ?? inv.billingPeriod?.year ?? new Date().getFullYear(),
    previousBalance: Number(inv.previousBalance ?? 0),
    totalCharges: Number(inv.totalCharges ?? 0),
    orderCredits: Number(inv.orderCredits ?? 0),
    totalPayments: Number(inv.totalPayments ?? 0),
    totalAdjustments: Number(inv.totalAdjustments ?? 0),
    totalRefunds: Number(inv.totalRefunds ?? 0),
    netAmountDue: Number(inv.netAmountDue ?? 0),
    notes: inv.notes ?? null,
    isEarlyBilling: inv.isEarlyBilling ?? false,
    sentAt: inv.sentAt ?? null,
    paidAt: inv.paidAt ?? null,
    createdAt: inv.createdAt ?? null,
    customer: {
      name: rawCustomer.name ?? '--',
      phone: rawCustomer.phone ?? '--',
      email: rawCustomer.email ?? null,
    },
    products: rawProducts.map((p) => ({
      productName: p.productName ?? 'Product',
      variantLabel: p.variantLabel ?? '',
      unit: p.unit ?? '',
      totalQuantity: Number(p.totalQuantity ?? 0),
      avgRate: Number(p.avgRate ?? 0),
      totalAmount: Number(p.totalAmount ?? 0),
      paidAmount: Number(p.paidAmount ?? 0),
      outstandingAmount: Number(p.outstandingAmount ?? 0),
      rateBreakdown: p.rateBreakdown ?? [],
    })),
    lines: rawLines.map((l) => ({
      date: l.date ?? l.entryDate ?? null,
      description: l.description ?? '--',
      productName: l.productName ?? null,
      variantLabel: l.variantLabel ?? null,
      quantity: l.quantity ?? null,
      unit: l.unit ?? null,
      amount: Math.abs(Number(l.amount ?? 0)),
      entryType: l.entryType ?? 'debit',
    })),
  };
}

// ── Loader for invoice-id input ─────────────────────────────────────────────
async function loadForPdf(invoiceId: string, tenantId: string | undefined, dbOrTx: DBOrTx = db) {
  const conds =
    tenantId !== undefined
      ? and(eq(invoices.id, invoiceId), eq(invoices.tenantId, tenantId))
      : eq(invoices.id, invoiceId);
  const invRows = await (dbOrTx as typeof db).select().from(invoices).where(conds).limit(1);
  const inv = invRows[0];
  if (!inv) throw new Error('Invoice not found');
  const [lines, summary, userRows, tenantRows] = await Promise.all([
    (dbOrTx as typeof db).select().from(invoiceLineItems).where(eq(invoiceLineItems.invoiceId, inv.id)),
    (dbOrTx as typeof db).select().from(invoiceProductSummary).where(eq(invoiceProductSummary.invoiceId, inv.id)),
    (dbOrTx as typeof db)
      .select({ name: users.name, phone: users.phone, email: users.email })
      .from(users)
      .where(eq(users.id, inv.userId))
      .limit(1),
    (dbOrTx as typeof db).select().from(tenants).where(eq(tenants.id, inv.tenantId)).limit(1),
  ]);
  return { inv, lines, summary, user: userRows[0] ?? null, tenant: tenantRows[0] ?? null };
}

function toPdfInvoice(
  inv: typeof invoices.$inferSelect,
  lines: Array<typeof invoiceLineItems.$inferSelect>,
  summary: Array<typeof invoiceProductSummary.$inferSelect>,
  user: PdfCustomer | null,
): PdfInvoice {
  return {
    id: inv.id,
    invoiceNumber: inv.invoiceNumber,
    status: inv.status,
    billingMonth: inv.billingMonth,
    billingYear: inv.billingYear,
    previousBalance: inv.previousBalance,
    totalCharges: inv.totalCharges,
    orderCredits: inv.orderCredits,
    totalPayments: inv.totalPayments,
    totalAdjustments: inv.totalAdjustments,
    totalRefunds: inv.totalRefunds,
    netAmountDue: inv.netAmountDue,
    notes: inv.notes,
    isEarlyBilling: inv.isEarlyBilling,
    sentAt: inv.sentAt,
    paidAt: inv.paidAt,
    createdAt: inv.createdAt,
    productSummary: summary.map((s) => ({
      productId: s.productId,
      productName: s.productName,
      variantLabel: s.variantLabel,
      unit: s.unit,
      totalQuantity: s.totalQuantity,
      avgRate: s.avgRate,
      totalAmount: s.totalAmount,
      paidAmount: s.paidAmount,
      outstandingAmount: s.outstandingAmount,
    })),
    lineItems: lines.map((l) => ({
      entryDate: l.entryDate,
      description: l.description,
      productName: l.productName,
      variantLabel: l.variantLabel,
      quantity: l.quantity,
      unit: l.unit,
      amount: l.amount,
      entryType: l.entryType,
    })),
    customer: user,
  };
}

// ── Public API ──────────────────────────────────────────────────────────────

/**
 * Render a PDF buffer from explicit parts.
 * `invoice` may already embed lineItems/productSummary/customer; the separate
 * args act as fallbacks (and productSummary is loaded from DB when missing
 * but the invoice id is known).
 */
export async function generateInvoicePDFBuffer(
  invoice: PdfInvoice,
  lineItems: PdfLineItem[] = [],
  tenant: PdfTenant | null = null,
  user: PdfCustomer | null = null,
  opts: PdfOptions = {},
): Promise<Buffer> {
  let products: PdfProductRow[] = invoice.productSummary ?? [];
  if (products.length === 0 && invoice.id) {
    try {
      const rows = await db
        .select()
        .from(invoiceProductSummary)
        .where(eq(invoiceProductSummary.invoiceId, invoice.id));
      products = rows.map((s) => ({
        productId: s.productId,
        productName: s.productName,
        variantLabel: s.variantLabel,
        unit: s.unit,
        totalQuantity: s.totalQuantity,
        avgRate: s.avgRate,
        totalAmount: s.totalAmount,
        paidAmount: s.paidAmount,
        outstandingAmount: s.outstandingAmount,
      }));
    } catch {
      products = [];
    }
  }
  const norm = normalize({ ...invoice, productSummary: products }, lineItems, user);
  return renderPdf(norm, tenant, opts);
}

/**
 * Generate an invoice PDF from either an invoice id or invoice data.
 * When given an id, `opts.tenantId` scopes the lookup.
 */
export async function generateInvoicePDF(
  invoiceOrId: string | PdfInvoice,
  opts: PdfOptions = {},
): Promise<Buffer> {
  if (typeof invoiceOrId === 'string') {
    const { inv, lines, summary, user, tenant } = await loadForPdf(invoiceOrId, opts.tenantId);
    return renderPdf(
      normalize(toPdfInvoice(inv, lines, summary, user)),
      tenant
        ? {
            name: tenant.name,
            brandPhone: tenant.brandPhone,
            upiId: tenant.upiId,
            upiName: tenant.upiName,
            brandLogoUrl: tenant.brandLogoUrl,
          }
        : null,
      opts,
    );
  }
  let tenantBrand: PdfTenant | null = null;
  if (opts.tenantId) {
    try {
      const rows = await db.select().from(tenants).where(eq(tenants.id, opts.tenantId)).limit(1);
      const t = rows[0];
      if (t) {
        tenantBrand = {
          name: t.name,
          brandPhone: t.brandPhone,
          upiId: t.upiId,
          upiName: t.upiName,
          brandLogoUrl: t.brandLogoUrl,
        };
      }
    } catch {
      tenantBrand = null;
    }
  }
  return generateInvoicePDFBuffer(invoiceOrId, invoiceOrId.lineItems ?? [], tenantBrand, null, opts);
}

// ── Renderer ────────────────────────────────────────────────────────────────
async function renderPdf(norm: NormInvoice, tenant: PdfTenant | null, opts: PdfOptions): Promise<Buffer> {
  const { PDFDocument, QRCode } = await loadPdfRenderers();
  const brandName = (tenant?.name ?? 'FARMILKY').toUpperCase();
  const brandPhone = opts.phone ?? tenant?.brandPhone ?? env.brandPhone;
  const upiId = (opts.upiId ?? tenant?.upiId ?? env.upiId).trim();
  const upiName = (opts.upiName ?? tenant?.upiName ?? env.upiName).trim();
  const detailed = opts.detailed ?? false;

  let upiUri: string | null = null;
  let tapLink: string | null = null;
  if (upiId && norm.netAmountDue > 0) {
    const params = new URLSearchParams({
      pa: upiId,
      pn: upiName,
      am: norm.netAmountDue.toFixed(2),
      cu: 'INR',
      tn: `Farmilky Invoice ${norm.invoiceNumber}`,
    });
    upiUri = `upi://pay?${params.toString()}`;
    const backendUrl = env.backendUrl.replace(/\/$/, '');
    tapLink = backendUrl ? `${backendUrl}/pay/upi?${params.toString()}` : upiUri;
  }

  let qrBuffer: Buffer | null = null;
  if (upiUri) {
    try {
      qrBuffer = await (QRCode as any).toBuffer(upiUri, {
        type: 'png',
        width: 200,
        margin: 1,
        color: { dark: '#1a4731', light: '#ffffff' },
      });
    } catch {
      qrBuffer = null;
    }
  }

  return new Promise<Buffer>((resolve, reject) => {
    const M = 38;
    const doc = new (PDFDocument as any)({
      margins: { top: M, left: M, right: M, bottom: 0 },
      size: 'A4',
      autoFirstPage: true,
      bufferPages: true,
      info: {
        Title: `Invoice ${norm.invoiceNumber}`,
        Author: 'Farmilky',
        Subject: `Billing period ${norm.month}/${norm.year}`,
      },
    });

    const PW = doc.page.width;
    const PH = doc.page.height;
    const W = PW - M * 2;

    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const FOOT_H = 30;
    const SAFE_BOTTOM = PH - FOOT_H - 12;
    let y = 0;

    function newPage(): void {
      doc.addPage();
      y = M;
    }
    function addPageIfNeeded(needed: number): boolean {
      if (y + needed > SAFE_BOTTOM) {
        newPage();
        return true;
      }
      return false;
    }
    function rule(x: number, yy: number, w: number, color: string = C.border, lw = 0.5): void {
      doc.save().moveTo(x, yy).lineTo(x + w, yy).strokeColor(color).lineWidth(lw).stroke().restore();
    }
    function titleBar(mm: number, ww: number, yy: number, label: string): number {
      const H = 22;
      doc.save().roundedRect(mm, yy, ww, H, 2).fill(C.greenTitleBg).restore();
      doc.save().rect(mm, yy, 3, H).fill(C.greenAccent).restore();
      doc.fillColor(C.greenTitleText).font('Helvetica-Bold').fontSize(8)
        .text(label, mm + 10, yy + 7, { width: ww - 18, lineBreak: false });
      return yy + H;
    }
    function measureHeight(text: string, width: number, fontName = 'Helvetica', fontSize = 8): number {
      if (!text) return fontSize + 2;
      doc.font(fontName).fontSize(fontSize);
      return doc.heightOfString(String(text), { width });
    }
    function drawKV(
      x: number,
      yy: number,
      totalW: number,
      label: string,
      value: string,
      bold = false,
      labelW = 74,
      fontSize = 8.2,
    ): number {
      const gap = 6;
      const valW = totalW - labelW - gap;
      const fName = bold ? 'Helvetica-Bold' : 'Helvetica';
      const hVal = measureHeight(value, valW, fName, fontSize);
      const rowH = Math.max(hVal, fontSize + 2);
      doc.fillColor(C.muted).font('Helvetica').fontSize(fontSize)
        .text(label, x, yy + 1, { width: labelW, lineBreak: false });
      doc.fillColor(C.text).font(fName).fontSize(fontSize)
        .text(value, x + labelW + gap, yy + 1, { width: valW });
      return rowH + 6;
    }
    function drawCheckBadge(cx: number, cy: number, r: number, bgColor: string, checkColor: string): void {
      doc.save().circle(cx, cy, r).fill(bgColor).restore();
      doc.save()
        .moveTo(cx - r * 0.42, cy + r * 0.05)
        .lineTo(cx - r * 0.1, cy + r * 0.36)
        .lineTo(cx + r * 0.45, cy - r * 0.32)
        .strokeColor(checkColor)
        .lineWidth(2)
        .lineCap('round')
        .lineJoin('round')
        .stroke()
        .restore();
    }
    function drawAllFooters(): void {
      const range = doc.bufferedPageRange();
      const totalPages = range.count;
      const fy = PH - FOOT_H;
      for (let i = 0; i < totalPages; i++) {
        doc.switchToPage(range.start + i);
        doc.save().rect(0, fy, PW, FOOT_H).fill(C.greenDark).restore();
        const leftText = brandPhone ? `${brandName}  |  ${brandPhone}` : brandName;
        doc.fillColor(C.greenSubtle).font('Helvetica').fontSize(7.5)
          .text(leftText, M, fy + 10.5, { width: W * 0.42, lineBreak: false });
        doc.fillColor(C.white).font('Helvetica-Bold').fontSize(8)
          .text('Pure Milk, Pure Promise', M, fy + 10, { width: W, align: 'center', lineBreak: false });
        doc.fillColor(C.greenSubtle).font('Helvetica').fontSize(7.5)
          .text(`Page ${i + 1} of ${totalPages}`, M + W * 0.65, fy + 10.5, {
            width: W * 0.35,
            align: 'right',
            lineBreak: false,
          });
      }
    }
    function finishDoc(): void {
      drawAllFooters();
      doc.end();
    }

    // ── Header band ──
    const HDR_H = 82;
    doc.save().rect(0, 0, PW, HDR_H).fill(C.greenDark).restore();
    doc.fillColor(C.white).font('Helvetica-Bold').fontSize(22)
      .text(brandName, M, 15, { width: W * 0.55, lineBreak: false });
    doc.fillColor(C.greenText).font('Helvetica').fontSize(8.2)
      .text('Fresh & Pure Milk Delivered Daily', M, 43, { width: W * 0.55, lineBreak: false });
    if (brandPhone) {
      doc.fillColor(C.greenSubtle).font('Helvetica').fontSize(7.6)
        .text(`Ph / WhatsApp: ${brandPhone}`, M, 57, { width: W * 0.55, lineBreak: false });
    }

    const RX = M + W * 0.58;
    const RW = W * 0.42;
    doc.fillColor(C.white).font('Helvetica-Bold').fontSize(14)
      .text('INVOICE', RX, 14, { width: RW, align: 'right', lineBreak: false });
    doc.fillColor(C.greenText).font('Helvetica').fontSize(8.5)
      .text(norm.invoiceNumber, RX, 34, { width: RW, align: 'right', lineBreak: false });

    const sk = norm.status || 'draft';
    const sW = 76;
    const sH = 17;
    const sX = M + W - sW;
    const sY = 53;
    doc.save().roundedRect(sX, sY, sW, sH, 3).fill(STATUS_BG[sk] || C.green).restore();
    doc.fillColor(C.white).font('Helvetica-Bold').fontSize(7.2)
      .text(STATUS_LABELS[sk] || sk.toUpperCase(), sX, sY + 4.8, { width: sW, align: 'center', lineBreak: false });

    if (norm.status === 'paid') {
      doc.save();
      doc.rotate(-45, { origin: [PW / 2, PH / 2] });
      doc.fillColor('#16a34a').fillOpacity(0.05).font('Helvetica-Bold').fontSize(148)
        .text('PAID', 0, PH / 2 - 74, { width: PW, align: 'center', lineBreak: false });
      doc.restore();
    } else if (norm.status === 'void' || norm.status === 'cancelled') {
      doc.save();
      doc.rotate(-45, { origin: [PW / 2, PH / 2] });
      doc.fillColor('#dc2626').fillOpacity(0.05).font('Helvetica-Bold').fontSize(128)
        .text(norm.status === 'void' ? 'VOID' : 'CANCELLED', 0, PH / 2 - 64, { width: PW, align: 'center', lineBreak: false });
      doc.restore();
    }

    y = HDR_H + 14;

    // ── Customer | Meta boxes ──
    const custRows: Array<[string, string, boolean]> = [
      ['Name', norm.customer.name, true],
      ['Mobile', norm.customer.phone, false],
      ...(norm.customer.email ? [['Email', norm.customer.email, false] as [string, string, boolean]] : []),
    ];
    const metaRows: Array<[string, string, boolean]> = [
      ['Billing Period', monthLabel(norm.month, norm.year), true],
      ['Bill Date', fmtDate(norm.createdAt), false],
      ...(norm.sentAt ? [['Sent On', fmtDate(norm.sentAt), false] as [string, string, boolean]] : []),
      ...(norm.paidAt ? [['Paid On', fmtDate(norm.paidAt), false] as [string, string, boolean]] : []),
      ...(norm.isEarlyBilling ? [['Billing Type', 'Early Billing', false] as [string, string, boolean]] : []),
    ];

    const BOX_HDR_H = 22;
    const BOX_PAD_X = 12;
    const BOX_PAD_T = 10;
    const BOX_PAD_B = 10;
    const BOX_GAP = 12;
    const COL_W = (W - BOX_GAP) / 2;
    const LX = M;
    const RX2 = M + COL_W + BOX_GAP;
    const innerW = COL_W - BOX_PAD_X * 2;

    function sumRowsH(rows: Array<[string, string, boolean]>): number {
      let h = 0;
      rows.forEach(([, val, bld]) => {
        const vW = innerW - 74 - 6;
        h += Math.max(measureHeight(String(val ?? '--'), vW, bld ? 'Helvetica-Bold' : 'Helvetica', 8.2), 10.2) + 6;
      });
      return h;
    }
    const INFO_H = Math.max(
      BOX_HDR_H + BOX_PAD_T + sumRowsH(custRows) + BOX_PAD_B,
      BOX_HDR_H + BOX_PAD_T + sumRowsH(metaRows) + BOX_PAD_B,
      102,
    );
    addPageIfNeeded(INFO_H + 10);

    const drawInfoBoxHeader = (bx: number, title: string): void => {
      doc.save().roundedRect(bx, y, COL_W, BOX_HDR_H, 3).fill(C.greenTitleBg);
      doc.rect(bx, y + BOX_HDR_H - 3, COL_W, 3).fill(C.greenTitleBg);
      doc.restore();
      rule(bx, y + BOX_HDR_H, COL_W, C.borderMid, 0.6);
      doc.fillColor(C.greenTitleText).font('Helvetica-Bold').fontSize(7.5)
        .text(title, bx + BOX_PAD_X, y + 7, { width: COL_W - BOX_PAD_X * 2, lineBreak: false });
    };

    doc.save().roundedRect(LX, y, COL_W, INFO_H, 3).strokeColor(C.borderMid).lineWidth(0.6).stroke().restore();
    drawInfoBoxHeader(LX, 'BILLED TO');
    let liy = y + BOX_HDR_H + BOX_PAD_T;
    custRows.forEach(([lbl, val, bld]) => {
      liy += drawKV(LX + BOX_PAD_X, liy, innerW, lbl, val, bld);
    });

    doc.save().roundedRect(RX2, y, COL_W, INFO_H, 3).strokeColor(C.borderMid).lineWidth(0.6).stroke().restore();
    drawInfoBoxHeader(RX2, 'INVOICE DETAILS');
    let riy = y + BOX_HDR_H + BOX_PAD_T;
    metaRows.forEach(([lbl, val, bld]) => {
      riy += drawKV(RX2 + BOX_PAD_X, riy, innerW, lbl, val, bld);
    });

    y += INFO_H + 14;

    // ── Invoice summary ──
    addPageIfNeeded(120);
    y = titleBar(M, W, y, 'INVOICE SUMMARY');
    y += 10;

    const SUM_LX = M + 12;
    const SUM_LW = W * 0.55;
    const SUM_VW = W * 0.35;
    const SUM_VX_START = M + W - 12 - SUM_VW;

    function drawSummaryRow(label: string, value: string, color: string = C.text, bold = false): void {
      addPageIfNeeded(18);
      const sz = bold ? 9 : 8.5;
      doc.fillColor(C.muted).font('Helvetica').fontSize(8.5)
        .text(label, SUM_LX, y, { width: SUM_LW, lineBreak: false });
      doc.fillColor(color).font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(sz)
        .text(value, SUM_VX_START, y, { width: SUM_VW, align: 'right', lineBreak: false });
      y += sz + 6;
    }

    if (norm.previousBalance !== 0) {
      drawSummaryRow(
        'Previous Balance B/F',
        norm.previousBalance > 0 ? fmt(norm.previousBalance) : fmtC(norm.previousBalance),
        norm.previousBalance > 0 ? C.debit : C.credit,
        true,
      );
    }
    drawSummaryRow('Total Charges', fmt(norm.totalCharges));
    if (norm.orderCredits > 0) drawSummaryRow('Order Credits', fmtC(norm.orderCredits), C.credit);
    drawSummaryRow('Payments Received', fmtC(norm.totalPayments), C.credit);
    if (norm.totalRefunds !== 0) {
      drawSummaryRow('Refunds', fmtC(norm.totalRefunds), C.credit);
    }
    if (norm.totalAdjustments !== 0) {
      drawSummaryRow(
        'Adjustments',
        norm.totalAdjustments < 0 ? fmtC(norm.totalAdjustments) : fmt(norm.totalAdjustments),
        norm.totalAdjustments < 0 ? C.credit : C.debit,
      );
    }

    y += 4;
    rule(SUM_LX, y, W - 24, C.borderMid, 0.9);
    y += 9;
    addPageIfNeeded(24);
    const netColor = norm.netAmountDue <= 0 ? C.settled : C.due;
    const netValue = norm.netAmountDue < 0 ? fmtC(norm.netAmountDue) : fmt(norm.netAmountDue);
    doc.fillColor(C.text).font('Helvetica-Bold').fontSize(9.5)
      .text('Net Amount Due', SUM_LX, y, { width: SUM_LW, lineBreak: false });
    doc.fillColor(netColor).font('Helvetica-Bold').fontSize(12)
      .text(netValue, SUM_VX_START, y - 1.5, { width: SUM_VW, align: 'right', lineBreak: false });
    y += 18;
    if (norm.netAmountDue <= 0) {
      addPageIfNeeded(14);
      doc.fillColor(C.settled).font('Helvetica-Bold').fontSize(7.8)
        .text('Account fully settled', SUM_LX, y, { width: W - 24, lineBreak: false });
      y += 13;
    }
    y += 10;

    // ── Product summary ──
    if (norm.products.length > 0) {
      if (y + 130 > SAFE_BOTTOM) newPage();
      y = titleBar(M, W, y, 'PRODUCT / MILK SUMMARY');
      const pCols = [
        { label: '#', x: M, w: 22, align: 'left' as const },
        { label: 'PRODUCT', x: M + 22, w: 142, align: 'left' as const },
        { label: 'TOTAL QTY', x: M + 164, w: 58, align: 'right' as const },
        { label: 'RATE', x: M + 222, w: 68, align: 'right' as const },
        { label: 'AMOUNT', x: M + 290, w: 72, align: 'right' as const },
        { label: 'PAID', x: M + 362, w: 66, align: 'right' as const },
        { label: 'BALANCE', x: M + 428, w: W - 428, align: 'right' as const },
      ];
      const drawProdHeader = (yy: number): number => {
        doc.save().rect(M, yy, W, 20).fill(C.bgAlt).restore();
        doc.save().rect(M, yy + 20, W, 0.8).fill(C.borderMid).restore();
        pCols.forEach((col) => {
          doc.fillColor(C.muted).font('Helvetica-Bold').fontSize(6.8)
            .text(col.label, col.x + 3, yy + 6.5, { width: col.w - 6, align: col.align, lineBreak: false });
        });
        return yy + 20;
      };
      y = drawProdHeader(y);
      let totAmt = 0;
      let totPaid = 0;
      let totOut = 0;
      for (let idx = 0; idx < norm.products.length; idx++) {
        const p = norm.products[idx]!;
        const label = p.productName + (p.variantLabel ? ` (${p.variantLabel})` : '');
        const nameH = measureHeight(label, pCols[1].w - 6, 'Helvetica', 8);
        const RH = Math.max(23, nameH + 11);
        const reserve = idx === norm.products.length - 1 ? 28 : 0;
        if (y + RH + reserve > SAFE_BOTTOM) {
          newPage();
          y = drawProdHeader(y);
        }
        if (idx % 2 === 1) doc.save().rect(M, y, W, RH).fill(C.rowAlt).restore();
        const cyName = y + 6.5;
        doc.fillColor(C.muted).font('Helvetica-Bold').fontSize(7.8)
          .text(String(idx + 1), pCols[0].x + 3, cyName, { width: pCols[0].w - 6, lineBreak: false });
        doc.fillColor(C.text).font('Helvetica').fontSize(8)
          .text(label, pCols[1].x + 3, cyName, { width: pCols[1].w - 6 });
        const midY = y + RH / 2 - 4;
        const unitSuffix = p.unit ? ` ${p.unit}` : '';
        const rateSuffix = p.unit ? `/${p.unit}` : '';
        doc.fillColor(C.muted).font('Helvetica').fontSize(7.8)
          .text(`${p.totalQuantity}${unitSuffix}`, pCols[2].x, midY, { width: pCols[2].w - 4, align: 'right', lineBreak: false })
          .text(`Rs.${p.avgRate.toFixed(2)}${rateSuffix}`, pCols[3].x, midY, { width: pCols[3].w - 4, align: 'right', lineBreak: false });
        doc.fillColor(C.text).font('Helvetica-Bold').fontSize(7.8)
          .text(fmt(p.totalAmount), pCols[4].x, midY, { width: pCols[4].w - 4, align: 'right', lineBreak: false });
        doc.fillColor(C.credit).font('Helvetica').fontSize(7.8)
          .text(fmt(p.paidAmount), pCols[5].x, midY, { width: pCols[5].w - 4, align: 'right', lineBreak: false });
        doc.fillColor(p.outstandingAmount > 0 ? C.debit : C.credit).font('Helvetica-Bold').fontSize(7.8)
          .text(fmt(p.outstandingAmount), pCols[6].x, midY, { width: pCols[6].w - 4, align: 'right', lineBreak: false });
        totAmt += p.totalAmount;
        totPaid += p.paidAmount;
        totOut += p.outstandingAmount;
        rule(M, y + RH, W, C.border, 0.25);
        y += RH;
      }
      if (y + 24 > SAFE_BOTTOM) newPage();
      doc.save().rect(M, y, W, 23).fill(C.greenLight).restore();
      rule(M, y, W, C.greenBorder, 1.2);
      doc.fillColor(C.text).font('Helvetica-Bold').fontSize(8.2)
        .text('TOTAL', pCols[1].x + 3, y + 7.5, { width: 80, lineBreak: false });
      doc.fillColor(C.text).font('Helvetica-Bold').fontSize(8.2)
        .text(fmt(totAmt), pCols[4].x, y + 7.5, { width: pCols[4].w - 4, align: 'right', lineBreak: false });
      doc.fillColor(C.credit).font('Helvetica-Bold').fontSize(8.2)
        .text(fmt(totPaid), pCols[5].x, y + 7.5, { width: pCols[5].w - 4, align: 'right', lineBreak: false });
      doc.fillColor(totOut > 0 ? C.debit : C.credit).font('Helvetica-Bold').fontSize(8.2)
        .text(fmt(totOut), pCols[6].x, y + 7.5, { width: pCols[6].w - 4, align: 'right', lineBreak: false });
      y += 23 + 14;
    }

    // ── Detailed ledger ──
    if (detailed && norm.lines.length > 0) {
      const dCols = [
        { label: 'DATE', x: M, w: 66, align: 'left' as const },
        { label: 'DESCRIPTION', x: M + 66, w: 266, align: 'left' as const },
        { label: 'QTY', x: M + 332, w: 70, align: 'right' as const },
        { label: 'AMOUNT', x: M + 402, w: W - 402, align: 'right' as const },
      ];
      const drawLedgerHeader = (yy: number): number => {
        doc.save().rect(M, yy, W, 20).fill(C.bgAlt).restore();
        rule(M, yy + 20, W, C.borderMid, 0.6);
        dCols.forEach((col) => {
          doc.fillColor(C.muted).font('Helvetica-Bold').fontSize(6.8)
            .text(col.label, col.x + 3, yy + 6.5, { width: col.w - 6, align: col.align, lineBreak: false });
        });
        return yy + 20;
      };
      if (y + 64 > SAFE_BOTTOM) newPage();
      y = titleBar(M, W, y, `TRANSACTION LOG (${norm.lines.length} entries)`);
      y = drawLedgerHeader(y);
      for (let i = 0; i < norm.lines.length; i++) {
        const item = norm.lines[i]!;
        const byline = item.productName
          ? item.variantLabel ? `${item.productName} (${item.variantLabel})` : item.productName
          : null;
        const descW = dCols[1].w - 6;
        const mainH = measureHeight(item.description, descW, 'Helvetica', 7.8);
        const byH = byline ? measureHeight(byline, descW, 'Helvetica', 6.8) + 2 : 0;
        const RH = Math.max(22, mainH + byH + 10);
        if (y + RH > SAFE_BOTTOM) {
          newPage();
          y = drawLedgerHeader(y);
        }
        if (i % 2 === 1) doc.save().rect(M, y, W, RH).fill(C.rowAlt).restore();
        rule(M, y, W, C.border, 0.25);
        const cy = y + 5.5;
        doc.fillColor(C.muted).font('Helvetica').fontSize(7.6)
          .text(fmtDate(item.date), dCols[0].x + 3, cy, { width: dCols[0].w - 6, lineBreak: false });
        doc.fillColor(C.text).font('Helvetica').fontSize(7.8)
          .text(item.description, dCols[1].x + 3, cy, { width: descW });
        if (byline) {
          doc.fillColor(C.muted).font('Helvetica').fontSize(6.8)
            .text(byline, dCols[1].x + 3, cy + mainH + 2, { width: descW });
        }
        const isCr = item.entryType === 'credit';
        const qtyStr = item.quantity != null ? `${item.quantity}${item.unit ? ' ' + item.unit : ''}` : '--';
        doc.fillColor(C.muted).font('Helvetica').fontSize(7.6)
          .text(qtyStr, dCols[2].x, cy, { width: dCols[2].w - 3, align: 'right', lineBreak: false });
        doc.fillColor(isCr ? C.credit : C.debit).font('Helvetica-Bold').fontSize(7.8)
          .text(`${isCr ? '+' : '-'}${fmt(item.amount)}`, dCols[3].x, cy,
            { width: dCols[3].w - 3, align: 'right', lineBreak: false });
        y += RH;
      }
      rule(M, y, W, C.border, 0.25);
      y += 14;
    }

    // ── Notes ──
    if (norm.notes) {
      const noteH = measureHeight(norm.notes, W - 28, 'Helvetica-Oblique', 8);
      addPageIfNeeded(noteH + 24);
      doc.save().roundedRect(M, y, W, noteH + 14, 3).fill(C.bgAlt).restore();
      doc.save().rect(M, y, 3, noteH + 14).fill(C.borderMid).restore();
      doc.fillColor(C.muted).font('Helvetica-Oblique').fontSize(8)
        .text(norm.notes, M + 14, y + 7, { width: W - 28 });
      y += noteH + 24;
    }

    // ── Payment options / thank-you ──
    if (norm.status === 'void' || norm.status === 'cancelled') {
      addPageIfNeeded(64);
      y = titleBar(M, W, y, 'INVOICE STATUS');
      y += 10;
      const vH = 44;
      doc.save().roundedRect(M, y, W, vH, 5).fill('#fef2f2').restore();
      doc.save().roundedRect(M, y, W, vH, 5)
        .strokeColor('#fecaca').lineWidth(0.9).stroke().restore();
      doc.fillColor('#991b1b').font('Helvetica-Bold').fontSize(9.5)
        .text(
          norm.status === 'void'
            ? 'This invoice has been voided. No payment is required.'
            : 'This invoice has been cancelled. No payment is required.',
          M + 14,
          y + 16,
          { width: W - 28, align: 'center', lineBreak: false },
        );
      y += vH + 14;
      finishDoc();
      return;
    } else if (norm.status === 'paid') {
      addPageIfNeeded(112);
      y = titleBar(M, W, y, 'PAYMENT STATUS');
      y += 10;
      const tyH = 84;
      doc.save().roundedRect(M, y, W, tyH, 5).fill(C.surfaceMuted).restore();
      doc.save().roundedRect(M, y, W, tyH, 5)
        .strokeColor(C.greenBorder).lineWidth(0.9).stroke().restore();
      drawCheckBadge(M + W / 2, y + 22, 11, C.greenAccent, C.white);
      doc.fillColor(C.greenDark).font('Helvetica-Bold').fontSize(13)
        .text('Thank You!', M, y + 38, { width: W, align: 'center', lineBreak: false });
      doc.fillColor(C.text).font('Helvetica').fontSize(8.8)
        .text('This invoice has been fully settled.', M, y + 55, { width: W, align: 'center', lineBreak: false });
      const dateLine = norm.paidAt ? `Paid on ${fmtDate(norm.paidAt)}  |  Farmilky Team` : 'Farmilky Team';
      doc.fillColor(C.muted).font('Helvetica').fontSize(7.6)
        .text(dateLine, M, y + 69, { width: W, align: 'center', lineBreak: false });
      y += tyH + 14;
      finishDoc();
      return;
    }

    const QR_IMG = 104;
    const QR_PAD = 4;
    const QR_BOX = qrBuffer ? QR_IMG + QR_PAD * 2 : 0;
    const PAY_GAP1 = qrBuffer ? 16 : 0;
    const CONT_W = 136;
    const PAY_GAP2 = 14;
    const MID_L = M + QR_BOX + PAY_GAP1;
    const MID_W = W - QR_BOX - PAY_GAP1 - CONT_W - PAY_GAP2;
    const CONT_L = M + W - CONT_W;

    const payBodyH = upiId ? (qrBuffer ? Math.max(QR_BOX + 28, 115) : 100) : 70;
    if (y + 22 + 10 + payBodyH + 14 > SAFE_BOTTOM) newPage();
    y = titleBar(M, W, y, 'PAYMENT OPTIONS');
    y += 10;
    const payTopY = y;

    if (upiId) {
      if (qrBuffer) {
        doc.save().roundedRect(M, payTopY, QR_BOX, QR_BOX, 4)
          .strokeColor(C.greenBorder).lineWidth(1.1).stroke().restore();
        doc.image(qrBuffer, M + QR_PAD, payTopY + QR_PAD, { width: QR_IMG, height: QR_IMG, link: upiUri ?? undefined });
        doc.fillColor(C.muted).font('Helvetica-Bold').fontSize(6.8)
          .text('SCAN & PAY', M, payTopY + QR_BOX + 6, { width: QR_BOX, align: 'center', lineBreak: false });
        doc.fillColor(C.green).font('Helvetica-Bold').fontSize(9)
          .text(fmt(norm.netAmountDue), M, payTopY + QR_BOX + 17, { width: QR_BOX, align: 'center', lineBreak: false });
      }
      let midY = payTopY;
      doc.fillColor(C.text).font('Helvetica-Bold').fontSize(8.2)
        .text('Pay via UPI, Google Pay, PhonePe, or Paytm', MID_L, midY, { width: MID_W, lineBreak: false });
      midY += 16;
      const pillH = 28;
      doc.save().roundedRect(MID_L, midY, MID_W, pillH, 4).fill(C.surfaceMuted).restore();
      doc.save().roundedRect(MID_L, midY, MID_W, pillH, 4)
        .strokeColor(C.greenBorder).lineWidth(0.7).stroke().restore();
      doc.fillColor(C.muted).font('Helvetica-Bold').fontSize(6.8)
        .text('UPI ID', MID_L + 8, midY + 9.5, { width: 38, lineBreak: false });
      doc.save().moveTo(MID_L + 46, midY + 5).lineTo(MID_L + 46, midY + pillH - 5)
        .strokeColor(C.greenBorder).lineWidth(0.5).stroke().restore();
      doc.fillColor(C.green).font('Helvetica-Bold').fontSize(8.5)
        .text(upiId, MID_L + 54, midY + 9, { width: MID_W - 62, lineBreak: false });
      midY += pillH + 9;
      if (tapLink) {
        const tapH = 28;
        doc.save().roundedRect(MID_L, midY, MID_W, tapH, 4).fill(C.green).restore();
        doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(9)
          .text('Pay via UPI  >>', MID_L, midY + 9.5, { width: MID_W, align: 'center', lineBreak: false });
        doc.link(MID_L, midY, MID_W, tapH, tapLink);
        midY += tapH + 10;
      }
      const payNote = 'After payment, please share a screenshot as confirmation.';
      doc.fillColor(C.muted).font('Helvetica-Oblique').fontSize(7.4)
        .text(payNote, MID_L, midY, { width: MID_W });
      midY += measureHeight(payNote, MID_W, 'Helvetica-Oblique', 7.4) + 4;

      if (brandPhone) {
        let contY = payTopY;
        doc.fillColor(C.muted).font('Helvetica-Bold').fontSize(7)
          .text('SUPPORT / QUERIES', CONT_L, contY, { width: CONT_W, lineBreak: false });
        contY += 14;
        doc.save().roundedRect(CONT_L, contY, CONT_W, 34, 4).fill(C.surfaceMuted).restore();
        doc.save().roundedRect(CONT_L, contY, CONT_W, 34, 4)
          .strokeColor(C.borderMid).lineWidth(0.6).stroke().restore();
        doc.fillColor(C.muted).font('Helvetica').fontSize(6.8)
          .text('Phone / WhatsApp', CONT_L + 9, contY + 6, { width: CONT_W - 18, lineBreak: false });
        doc.fillColor(C.text).font('Helvetica-Bold').fontSize(8.5)
          .text(brandPhone, CONT_L + 9, contY + 18, { width: CONT_W - 18, lineBreak: false });
      }
      const qrColH = qrBuffer ? QR_BOX + 28 : 0;
      y = Math.max(payTopY + qrColH, midY) + 12;
    } else if (brandPhone) {
      const BW = 340;
      const BH = 64;
      const BX = M + (W - BW) / 2;
      doc.save().roundedRect(BX, y, BW, BH, 6).strokeColor(C.greenBorder).lineWidth(0.8).stroke().restore();
      doc.fillColor(C.muted).font('Helvetica').fontSize(8)
        .text('For payments or queries, contact us:', BX + 10, y + 10, { width: BW - 20, align: 'center', lineBreak: false });
      doc.fillColor(C.text).font('Helvetica-Bold').fontSize(10.5)
        .text(`Ph / WhatsApp: ${brandPhone}`, BX + 10, y + 25, { width: BW - 20, align: 'center', lineBreak: false });
      doc.fillColor(C.muted).font('Helvetica-Oblique').fontSize(7.4)
        .text('Please share payment screenshot after transfer.', BX + 10, y + 44,
          { width: BW - 20, align: 'center', lineBreak: false });
      y += BH + 12;
    }

    finishDoc();
  });
}
