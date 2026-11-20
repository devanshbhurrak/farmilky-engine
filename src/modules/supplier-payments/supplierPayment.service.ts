import { db } from '../../shared/db/client.js';
import { withTransaction } from '../../shared/db/transaction.js';
import { AppError } from '../../shared/middleware/errorHandler.js';
import type { DBOrTx, DrizzleTx } from '../../shared/types/index.js';
import { istToday, round2, toDateOnlyString } from '../../shared/utils/dateUtils.js';
import { buildMeta, parsePagination } from '../../shared/utils/pagination.js';
import {
  listConfirmedUnsettled,
  unsettledRemaining,
} from '../milk-collections/milkCollection.repository.js';
import { findSupplierById } from '../suppliers/supplier.repository.js';
import { transactionService } from '../transactions/transaction.service.js';
import {
  insertSettlement,
  listSupplierHistoryTxns,
  summarizeCollectionTotal,
} from './supplierPayment.repository.js';
import type {
  CollectionTotalQuery,
  ListSupplierPaymentsQuery,
  OutstandingQuery,
  RecordSupplierPaymentInput,
  SupplierHistoryQuery,
} from './supplierPayment.schema.js';

export interface SupplierOutstandingLike {
  txnId: string;
  collectionDate: string;
  session: string;
  txnAmount: string;
  settledAmount: string;
}

export interface SupplierSettlementPlan {
  allocations: Array<{ txnId: string; amount: number }>;
  settledTotal: number;
  unappliedAmount: number;
}

/**
 * Allocate a supplier payment FIFO across each collection's remaining balance.
 *
 * Invariants:
 * - a collection is never over-settled (`txnAmount - settledAmount` is the cap)
 * - total allocation never exceeds the amount paid (excess is an advance)
 * - partial payments leave an exact remainder rather than settling the whole row
 */
export function planSupplierSettlements(
  items: SupplierOutstandingLike[],
  amount: number,
): SupplierSettlementPlan {
  // Same-day morning collections are paid before evening ones.
  const sessionRank = (session: string) => (session === 'morning' ? 0 : 1);
  const ordered = [...items].sort(
    (a, b) =>
      a.collectionDate.localeCompare(b.collectionDate) || sessionRank(a.session) - sessionRank(b.session),
  );
  let remaining = round2(amount);
  const allocations: Array<{ txnId: string; amount: number }> = [];
  for (const item of ordered) {
    if (remaining <= 0) break;
    const outstanding = unsettledRemaining(item);
    if (outstanding <= 0) continue;
    const apply = round2(Math.min(outstanding, remaining));
    if (apply <= 0) continue;
    allocations.push({ txnId: item.txnId, amount: apply });
    remaining = round2(remaining - apply);
  }
  return {
    allocations,
    settledTotal: round2(allocations.reduce((s, a) => s + a.amount, 0)),
    unappliedAmount: remaining,
  };
}

export async function recordSupplierPayment(
  tenantId: string,
  input: RecordSupplierPaymentInput,
  adminId: string,
  tx?: DrizzleTx,
) {
  const run = async (t: DrizzleTx) => {
    const supplier = await findSupplierById(tenantId, input.supplierId, t);
    if (!supplier) throw new AppError('Supplier not found', 404);

    let candidates = await listConfirmedUnsettled(tenantId, input.supplierId, t);

    if (input.settleCollectionIds && input.settleCollectionIds.length > 0) {
      const wanted = new Set(input.settleCollectionIds);
      candidates = candidates.filter((o) => wanted.has(o.collectionId));
      if (candidates.length !== wanted.size) {
        throw new AppError('One or more collections are invalid, not confirmed, or already settled', 400);
      }
    }
    if (input.fromDate) {
      candidates = candidates.filter((i) => i.collectionDate >= input.fromDate!);
    }
    if (input.toDate) {
      candidates = candidates.filter((i) => i.collectionDate <= input.toDate!);
    }

    // Allocate the payment FIFO across each collection's *remaining* balance.
    // Never settle more than was actually paid: an underpayment leaves a
    // partial remainder, and an overpayment is a genuine supplier advance.
    const plan = planSupplierSettlements(candidates, input.amount);
    const { allocations, settledTotal, unappliedAmount: remaining } = plan;

    const effectiveDate = input.date ?? toDateOnlyString(istToday());

    const paymentTxn = await transactionService.createTransaction(
      {
        tenantId,
        partyType: 'supplier',
        partyId: input.supplierId,
        txnType: 'supplier_payment',
        entryType: 'debit',
        amount: input.amount,
        effectiveDate,
        paymentMethod: input.paymentMethod ?? 'cash',
        paymentRef: input.paymentRef ?? null,
        description: input.description ?? 'Supplier payment',
        notes: input.notes ?? null,
        createdById: adminId,
      },
      t,
    );

    for (const allocation of allocations) {
      await insertSettlement(
        tenantId,
        paymentTxn.id,
        allocation.txnId,
        allocation.amount.toFixed(2),
        t,
      );
    }

    return {
      payment: paymentTxn,
      settledCount: allocations.length,
      settledTotal,
      unappliedAmount: remaining,
      // Retained for API compatibility: differences are no longer "corrected"
      // with a synthetic adjustment, which previously double-counted the ledger.
      adjustment: null,
    };
  };
  if (tx) return run(tx);
  return withTransaction(run);
}

export async function getOutstanding(tenantId: string, query: OutstandingQuery, dbOrTx: DBOrTx = db) {
  if (query.supplierId) {
    const supplier = await findSupplierById(tenantId, query.supplierId, dbOrTx);
    if (!supplier) throw new AppError('Supplier not found', 404);
    const items = await listConfirmedUnsettled(tenantId, query.supplierId, dbOrTx);
    const outstandingAmount = round2(items.reduce((s, i) => s + unsettledRemaining(i), 0));
    return {
      outstanding: [
        {
          supplierId: query.supplierId,
          supplierName: supplier.name,
          supplierPhone: supplier.phone,
          outstandingAmount,
          collectionCount: items.length,
          earliestDate: items.length > 0 ? items[0]!.collectionDate : null,
        },
      ],
    };
  }
  const items = await listConfirmedUnsettled(tenantId, undefined, dbOrTx);
  const bySupplier = new Map<string, { amount: number; count: number; earliest: string | null }>();
  for (const item of items) {
    const cur = bySupplier.get(item.supplierId) ?? { amount: 0, count: 0, earliest: null };
    cur.amount = round2(cur.amount + unsettledRemaining(item));
    cur.count += 1;
    if (!cur.earliest || item.collectionDate < cur.earliest) cur.earliest = item.collectionDate;
    bySupplier.set(item.supplierId, cur);
  }
  const outstanding: Array<{
    supplierId: string;
    supplierName: string;
    supplierPhone: string;
    outstandingAmount: number;
    collectionCount: number;
    earliestDate: string | null;
  }> = [];
  for (const [supplierId, agg] of bySupplier) {
    const supplier = await findSupplierById(tenantId, supplierId, dbOrTx);
    if (!supplier) continue;
    outstanding.push({
      supplierId,
      supplierName: supplier.name,
      supplierPhone: supplier.phone,
      outstandingAmount: agg.amount,
      collectionCount: agg.count,
      earliestDate: agg.earliest,
    });
  }
  outstanding.sort((a, b) => b.outstandingAmount - a.outstandingAmount);
  return { outstanding };
}

export async function getCollectionTotal(tenantId: string, query: CollectionTotalQuery, dbOrTx: DBOrTx = db) {
  const summary = await summarizeCollectionTotal(
    tenantId,
    { supplierId: query.supplierId, startDate: query.startDate, endDate: query.endDate },
    dbOrTx,
  );
  const collectionTotal = round2(summary.collectionTotal);
  const adjustmentNet = round2(summary.adjustmentNet);
  return {
    collectionTotal,
    // `total` is the field consumed by the console's supplier payment form.
    total: collectionTotal,
    collectionCount: summary.collectionCount,
    adjustmentNet,
    grandTotal: round2(collectionTotal + adjustmentNet),
    adjustmentCount: summary.adjustmentCount,
  };
}

export async function getSupplierPaymentHistory(
  tenantId: string,
  supplierId: string,
  query: SupplierHistoryQuery,
  dbOrTx: DBOrTx = db,
) {
  const supplier = await findSupplierById(tenantId, supplierId, dbOrTx);
  if (!supplier) throw new AppError('Supplier not found', 404);
  const { page, limit, offset } = parsePagination(query);
  const { rows, total } = await listSupplierHistoryTxns(tenantId, supplierId, { limit, offset }, dbOrTx);
  return { rows: rows.map(toSupplierPaymentDto), meta: buildMeta(total, page, limit), supplier };
}

export async function listSupplierPayments(
  tenantId: string,
  query: ListSupplierPaymentsQuery,
  dbOrTx: DBOrTx = db,
) {
  const { page, limit, offset } = parsePagination(query);
  const { rows, total } = await listSupplierHistoryTxns(
    tenantId,
    query.supplierId,
    { limit, offset, fromDate: query.fromDate, toDate: query.toDate },
    dbOrTx,
  );
  return { rows: rows.map(toSupplierPaymentDto), meta: buildMeta(total, page, limit) };
}

/** Flatten a transaction row into the supplier-payment shape the console renders. */
function toSupplierPaymentDto(row: {
  txn: {
    id: string;
    partyId: string | null;
    amount: string;
    effectiveDate: string;
    paymentMethod: string | null;
    paymentRef: string | null;
    notes: string | null;
    txnType: string;
    txnNumber: string;
    createdAt: Date;
  };
  supplierName: string | null;
}) {
  const { txn, supplierName } = row;
  return {
    id: txn.id,
    supplierId: txn.partyId,
    supplierName,
    amount: Number(txn.amount),
    date: txn.effectiveDate,
    fromDate: null,
    toDate: null,
    paymentMethod: txn.paymentMethod,
    transactionRef: txn.paymentRef,
    notes: txn.notes,
    type: txn.txnType,
    txnNumber: txn.txnNumber,
    createdAt: txn.createdAt,
  };
}
