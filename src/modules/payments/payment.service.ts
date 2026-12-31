import { assertFinancialAdministrator, assertPaymentCustomer, assertFinancialTransactionCustomer } from './payment.authorization.js';
import type { AuthUser } from '../../shared/types/index.js';
import { db } from '../../shared/db/client.js';
import { withTransaction } from '../../shared/db/transaction.js';
import { users } from '../../shared/db/schema/users.js';
import { eq } from 'drizzle-orm';
import { enqueueWhatsAppNotification } from '../whatsapp/whatsapp.service.js';
import { AppError } from '../../shared/middleware/errorHandler.js';
import type { DBOrTx, DrizzleTx } from '../../shared/types/index.js';
import { istToday, toDateOnlyString } from '../../shared/utils/dateUtils.js';
import { buildMeta, parsePagination } from '../../shared/utils/pagination.js';
import { transactionService, type CreateTxnParams } from '../transactions/transaction.service.js';
import { findItemsByTransactionIds, updateTransaction } from '../transactions/transaction.repository.js';
import { findChargeableDeliveryItemsByDeliveryIds } from '../deliveries/delivery.repository.js';
import {
  normalizeTxnItem,
  summarizeItemQuantities,
  type NormalizedTxnItem,
} from '../../shared/utils/quantitySummary.js';
import { settlementService } from '../transactions/settlement.service.js';
import {
  findPaymentById,
  listCustomerLedgerForPeriod,
  listCustomerPassbook,
} from './payment.repository.js';
import type {
  DeletePaymentInput,
  LedgerQuery,
  PassbookQuery,
  RecordPaymentInput,
  UpdatePaymentInput,
} from './payment.schema.js';

async function fireInvoiceSync(tenantId: string, userId: string, effectiveDate?: string): Promise<void> {
  try {
    const { syncInvoiceStatusAfterPayment } = await import('../../shared/services/invoiceService.js');
    await syncInvoiceStatusAfterPayment(tenantId, userId, effectiveDate);
  } catch {
    // invoice sync must never break the main flow
  }
}

export async function prepareCustomerReceipt(
  tenantId: string,
  input: RecordPaymentInput,
  admin: AuthUser,
  t: DrizzleTx,
) {
  const adminId = admin.id;
  await assertFinancialAdministrator(tenantId, admin, t);
  await assertPaymentCustomer(tenantId, input.userId, t);
  const effectiveDate = input.receivedDate ?? input.date ?? toDateOnlyString(istToday());
  const txn = await transactionService.createTransaction(
    {
      tenantId,
      partyType: 'customer',
      partyId: input.userId,
      txnType: 'payment',
      entryType: 'credit',
      amount: input.amount,
      effectiveDate,
      receivedDate: effectiveDate,
      paymentMethod: input.paymentMethod ?? 'cash',
      paymentRef: input.paymentRef ?? input.transactionId ?? null,
      description: input.description ?? 'Payment received',
      notes: input.notes ?? null,
      createdById: adminId,
    },
    t,
  );

  // Automatic FIFO settlement across open customer debits
  await settlementService.allocateFifo(tenantId, txn.id, t);

  return txn;
}

function notifyCustomerReceipt(tenantId: string, input: RecordPaymentInput, result: Awaited<ReturnType<typeof prepareCustomerReceipt>>) {
  return db
    .select({ name: users.name, phone: users.phone })
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1)
    .then(([customer]) => {
      if (!customer?.phone) return;
      return enqueueWhatsAppNotification({
        tenantId,
        recipientPhone: customer.phone,
        recipientName: customer.name,
        recipientType: 'customer',
        recipientId: input.userId,
        eventType: 'payment_received',
        templateParams: [
          customer.name,
          String(input.amount),
          input.paymentMethod ?? 'cash',
          result.effectiveDate,
        ],
        idempotencyKey: `payment_received:${tenantId}:${result.id}`,
      });
    })
    .catch(() => undefined);
}

export async function recordPayment(
  tenantId: string,
  input: RecordPaymentInput,
  actor: AuthUser | string,
  tx?: DrizzleTx,
) {
  const admin = typeof actor === 'string' ? { id: actor, tenantId, role: 'admin' } : actor;
  const run = (t: DrizzleTx) => prepareCustomerReceipt(tenantId, input, admin, t);
  const result = tx ? await run(tx) : await withTransaction(run);
  await fireInvoiceSync(tenantId, input.userId, result.effectiveDate);
  void notifyCustomerReceipt(tenantId, input, result);
  return result;
}

export async function finishCustomerReceipt(tenantId: string, input: RecordPaymentInput, result: Awaited<ReturnType<typeof prepareCustomerReceipt>>) {
  await fireInvoiceSync(tenantId, input.userId, result.effectiveDate);
  await notifyCustomerReceipt(tenantId, input, result);
}

export async function updatePayment(
  paymentTxnId: string,
  tenantId: string,
  input: UpdatePaymentInput,
  actor: AuthUser | string,
  tx?: DrizzleTx,
) {
  let syncUserId: string | null = null;
  let syncDate: string | undefined;
  const admin = typeof actor === 'string' ? { id: actor, tenantId, role: 'admin' } : actor;
  const adminId = admin.id;
  const run = async (t: DrizzleTx) => {
    await assertFinancialAdministrator(tenantId, admin, t);
    await requireCustomerPayment(paymentTxnId, tenantId, t);
    const patch: Partial<CreateTxnParams> = {};
    if (input.amount !== undefined) patch.amount = input.amount;
    if (input.description !== undefined) patch.description = input.description;
    if (input.notes !== undefined) patch.notes = input.notes;
    if (input.paymentMethod !== undefined) patch.paymentMethod = input.paymentMethod;
    const resolvedDate = input.receivedDate ?? input.date;
    if (resolvedDate !== undefined) {
      patch.effectiveDate = resolvedDate;
      patch.receivedDate = resolvedDate;
    }
    const updated = await transactionService.editTransaction(
      paymentTxnId,
      tenantId,
      patch,
      input.void_reason,
      adminId,
      t,
    );
    // editTransaction voids the original (reversing its settlements) and
    // creates a replacement. Re-apply FIFO so open debits stay reconciled
    // with the edited payment instead of silently becoming unpaid.
    await settlementService.allocateFifo(tenantId, updated.id, t);
    syncUserId = updated.partyId;
    syncDate = updated.effectiveDate;
    return updated;
  };
  const result = tx ? await run(tx) : await withTransaction(run);
  if (syncUserId) fireInvoiceSync(tenantId, syncUserId, syncDate);
  return result;
}

export async function deletePayment(
  paymentTxnId: string,
  tenantId: string,
  input: DeletePaymentInput,
  actor: AuthUser | string,
  tx?: DrizzleTx,
) {
  let syncUserId: string | null = null;
  let syncDate: string | undefined;
  const admin = typeof actor === 'string' ? { id: actor, tenantId, role: 'admin' } : actor;
  const adminId = admin.id;
  const run = async (t: DrizzleTx) => {
    await assertFinancialAdministrator(tenantId, admin, t);
    const original = await requireCustomerPayment(paymentTxnId, tenantId, t);
    const result = await transactionService.deleteTransaction(
      paymentTxnId,
      tenantId,
      input.void_reason,
      adminId,
      t,
    );
    syncUserId = original.partyId;
    syncDate = original.effectiveDate;
    return result;
  };
  const result = tx ? await run(tx) : await withTransaction(run);
  if (syncUserId) fireInvoiceSync(tenantId, syncUserId, syncDate);
  return result;
}

/**
 * Manually confirm a UPI/bank-transfer payment (admin only). Sets the
 * `reconciled` flag on the active payment transaction.
 */
export async function reconcilePayment(
  paymentTxnId: string,
  tenantId: string,
  actor: AuthUser | string,
  tx?: DrizzleTx,
) {
  const admin = typeof actor === 'string' ? { id: actor, tenantId, role: 'admin' } : actor;
  const adminId = admin.id;
  const run = async (t: DrizzleTx) => {
    await assertFinancialAdministrator(tenantId, admin, t);
    const original = await requireCustomerPayment(paymentTxnId, tenantId, t);
    if (original.status !== 'active') throw new AppError('Only active payments can be reconciled', 400);
    if (original.reconciled) return original;
    const updated = await updateTransaction(
      paymentTxnId,
      tenantId,
      { reconciled: true, modifiedById: adminId, modifiedAt: new Date() },
      t,
    );
    if (!updated) throw new AppError('Payment transaction not found', 404);
    return updated;
  };
  if (tx) return run(tx);
  return withTransaction(run);
}

export async function requireCustomerPayment(id: string, tenantId: string, dbOrTx: DBOrTx = db) {
  const payment = await findPaymentById(id, tenantId, dbOrTx);
  if (!payment) throw new AppError('Payment transaction not found', 404);
  if (payment.partyType !== 'customer' || payment.txnType !== 'payment' || payment.entryType !== 'credit') {
    throw new AppError('Expected a customer payment receipt', 400);
  }
  await assertFinancialTransactionCustomer(tenantId, payment.partyId, dbOrTx);
  return payment;
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** Inclusive first/last day of a calendar month, using UTC to avoid DST drift. */
function monthBounds(year: number, month: number): { startDate: string; endDate: string } {
  const mm = String(month).padStart(2, '0');
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return {
    startDate: `${year}-${mm}-01`,
    endDate: `${year}-${mm}-${String(lastDay).padStart(2, '0')}`,
  };
}

export async function getPassbook(
  tenantId: string,
  userId: string,
  query: PassbookQuery,
  dbOrTx: DBOrTx = db,
) {
  const { page, limit, offset } = parsePagination(query);
  let startDate: string | undefined;
  let endDate: string | undefined;
  const year = query.year !== undefined ? Number(query.year) : undefined;
  const month = query.month !== undefined ? Number(query.month) : undefined;
  if (year !== undefined && Number.isFinite(year)) {
    if (month !== undefined && Number.isFinite(month)) {
      ({ startDate, endDate } = monthBounds(year, month));
    } else {
      startDate = `${year}-01-01`;
      endDate = `${year}-12-31`;
    }
  }
  const { rows, total } = await listCustomerPassbook(
    tenantId,
    userId,
    { startDate, endDate },
    { limit, offset },
    dbOrTx,
  );
  return { rows, meta: buildMeta(total, page, limit) };
}

/**
 * Full ledger for one customer and calendar month.
 *
 * Unlike the paginated passbook this returns every active transaction in the
 * period, so the UI can render an accurate month summary and never silently
 * drops entries after the first page.
 */
export async function getCustomerLedger(
  tenantId: string,
  userId: string,
  query: LedgerQuery,
  dbOrTx: DBOrTx = db,
) {
  const { startDate, endDate } = monthBounds(query.year, query.month);
  const rows = await listCustomerLedgerForPeriod(tenantId, userId, startDate, endDate, dbOrTx);

  const txnIds = rows.map((r) => r.id);
  const rawItems = await findItemsByTransactionIds(txnIds, dbOrTx);
  const itemsByTxnId = new Map<string, NormalizedTxnItem[]>();
  for (const item of rawItems) {
    const normalized = normalizeTxnItem(item);
    const list = itemsByTxnId.get(item.transactionId);
    if (list) list.push(normalized);
    else itemsByTxnId.set(item.transactionId, [normalized]);
  }

  // Fallback for historical delivery debit transactions created before
  // transaction_items were populated: pull authoritative delivered_quantity
  // from delivery_items. Guard strictly on entryType === 'debit' and
  // txnType === 'delivery' so payment/adjustment rows referencing a delivery
  // can never inherit delivered product items.
  const missingDeliveryIds = rows
    .filter(
      (r) =>
        r.entryType === 'debit' &&
        r.txnType === 'delivery' &&
        r.referenceType === 'delivery' &&
        r.referenceId &&
        (itemsByTxnId.get(r.id)?.length ?? 0) === 0,
    )
    .map((r) => r.referenceId as string);
  const uniqueMissingDeliveryIds = [...new Set(missingDeliveryIds)];
  const fallbackItemsByDeliveryId = new Map<string, NormalizedTxnItem[]>();
  if (uniqueMissingDeliveryIds.length > 0) {
    const deliveryItemRows = await findChargeableDeliveryItemsByDeliveryIds(
      tenantId,
      userId,
      uniqueMissingDeliveryIds,
      dbOrTx,
    );
    for (const di of deliveryItemRows) {
      const normalized = normalizeTxnItem({
        productId: di.productId,
        productName: di.productName,
        variantLabel: di.variantLabel,
        description: di.productName,
        quantity: di.deliveredQuantity,
        unit: di.unit,
        rate: di.unitPrice,
        amount: di.amount,
      });
      if (normalized.quantity === null || normalized.quantity <= 0) continue;
      const list = fallbackItemsByDeliveryId.get(di.deliveryId);
      if (list) list.push(normalized);
      else fallbackItemsByDeliveryId.set(di.deliveryId, [normalized]);
    }
  }

  let totalDebit = 0;
  let totalCredit = 0;
  let deliveryCount = 0;
  let deliveryCharges = 0;
  const deliveredItemsForSummary: NormalizedTxnItem[] = [];

  const entries = rows.map((row) => {
    const amount = Number(row.amount);
    if (Number.isFinite(amount)) {
      if (row.entryType === 'debit') totalDebit += amount;
      else totalCredit += amount;
    }

    const isDeliveryChargeWithFallback =
      row.entryType === 'debit' &&
      row.txnType === 'delivery' &&
      row.referenceType === 'delivery' &&
      Boolean(row.referenceId);
    const txnItems =
      itemsByTxnId.get(row.id) ??
      (isDeliveryChargeWithFallback ? fallbackItemsByDeliveryId.get(row.referenceId as string) ?? [] : []);

    if (row.entryType === 'debit' && (row.txnType === 'delivery' || row.txnType === 'order')) {
      deliveryCount += 1;
      if (Number.isFinite(amount)) deliveryCharges += amount;
      for (const item of txnItems) {
        deliveredItemsForSummary.push(item);
      }
    }

    return {
      ...row,
      items: txnItems,
    };
  });

  const debit = roundMoney(totalDebit);
  const credit = roundMoney(totalCredit);
  const { unitTotals, productTotals } = summarizeItemQuantities(deliveredItemsForSummary);

  return {
    entries,
    summary: {
      debit,
      credit,
      net: roundMoney(debit - credit),
      count: rows.length,
      deliveryCount,
      deliveryCharges: roundMoney(deliveryCharges),
      unitTotals,
      productTotals,
      period: { month: query.month, year: query.year, startDate, endDate },
    },
  };
}
