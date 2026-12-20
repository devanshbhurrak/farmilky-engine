import { and, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { db } from '../../shared/db/client.js';
import { withTransaction, type DrizzleTx } from '../../shared/db/transaction.js';
import { idempotencyRecords, transactions, transactionSettlements, wholesaleBuyers } from '../../shared/db/schema/index.js';
import { AppError } from '../../shared/middleware/errorHandler.js';
import { sha256 } from '../../shared/utils/crypto.js';
import { transactionService } from '../transactions/transaction.service.js';

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function canonicalStringify(val: unknown): string {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(canonicalStringify).join(',')}]`;
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`).join(',')}}`;
}

async function runWithIdempotency<T>(
  tx: DrizzleTx,
  opts: {
    tenantId: string;
    userId: string;
    method: string;
    endpoint: string;
    idempotencyKey?: string;
    payload: unknown;
    status: number;
  },
  fn: () => Promise<T>,
): Promise<T> {
  if (!opts.idempotencyKey) {
    return fn();
  }

  const requestHash = sha256(canonicalStringify(opts.payload));

  // Atomically claim the idempotency key; concurrent requests wait on the unique index.
  const inserted = await tx
    .insert(idempotencyRecords)
    .values({
      tenantId: opts.tenantId,
      userId: opts.userId,
      method: opts.method,
      endpoint: opts.endpoint,
      idempotencyKey: opts.idempotencyKey,
      requestHash,
      responseStatus: 0,
      responseBody: '',
    })
    .onConflictDoNothing()
    .returning({ id: idempotencyRecords.id });

  if (inserted.length > 0) {
    const result = await fn();
    await tx
      .update(idempotencyRecords)
      .set({
        responseStatus: opts.status,
        responseBody: JSON.stringify(result),
      })
      .where(eq(idempotencyRecords.id, inserted[0].id));
    return result;
  }

  // Conflict: another transaction claimed it; lock and read the committed record.
  const [existing] = await tx
    .select()
    .from(idempotencyRecords)
    .where(
      and(
        eq(idempotencyRecords.tenantId, opts.tenantId),
        eq(idempotencyRecords.userId, opts.userId),
        eq(idempotencyRecords.method, opts.method),
        eq(idempotencyRecords.endpoint, opts.endpoint),
        eq(idempotencyRecords.idempotencyKey, opts.idempotencyKey),
      ),
    )
    .for('update')
    .limit(1);

  if (!existing) {
    // Prior claimant rolled back; retry cleanly.
    throw new AppError('Concurrent idempotency claim rolled back; please retry', 409, 'IDEMPOTENCY_RETRY');
  }
  if (existing.requestHash !== requestHash) {
    throw new AppError(
      'Idempotency-Key already used with a different request payload',
      409,
      'IDEMPOTENCY_KEY_CONFLICT',
    );
  }
  return JSON.parse(existing.responseBody) as T;
}

async function applySettlements(
  tx: DrizzleTx,
  tenantId: string,
  buyerId: string,
  paymentTxnId: string,
  availableCredit: number,
  allocations: Array<{ receivableTxnId: string; amount: number }>,
) {
  const requestedByReceivable = new Map<string, number>();
  let totalRequested = 0;
  for (const alloc of allocations) {
    requestedByReceivable.set(
      alloc.receivableTxnId,
      round2((requestedByReceivable.get(alloc.receivableTxnId) ?? 0) + alloc.amount),
    );
    totalRequested = round2(totalRequested + alloc.amount);
  }

  if (totalRequested > availableCredit) {
    throw new AppError(
      `Total settlement (${totalRequested.toFixed(2)}) exceeds available payment/advance credit (${availableCredit.toFixed(2)})`,
      400,
      'EXCESSIVE_SETTLEMENT',
    );
  }

  const receivableIds = Array.from(requestedByReceivable.keys()).sort();
  const lockedReceivables = await tx
    .select()
    .from(transactions)
    .where(and(eq(transactions.tenantId, tenantId), inArray(transactions.id, receivableIds)))
    .for('update');

  const recMap = new Map(lockedReceivables.map((r) => [r.id, r]));

  const existingSettlements = await tx
    .select({
      settledTxnId: transactionSettlements.settledTxnId,
      settled: sql<string>`COALESCE(SUM(${transactionSettlements.amount}), 0)`,
    })
    .from(transactionSettlements)
    .where(
      and(
        eq(transactionSettlements.tenantId, tenantId),
        inArray(transactionSettlements.settledTxnId, receivableIds),
        eq(transactionSettlements.status, 'active'),
      ),
    )
    .groupBy(transactionSettlements.settledTxnId);

  const settledMap = new Map(existingSettlements.map((s) => [s.settledTxnId, Number(s.settled)]));

  const inserted = [];
  for (const [recId, allocAmt] of requestedByReceivable.entries()) {
    const rec = recMap.get(recId);
    if (!rec) {
      throw new AppError(`Receivable transaction ${recId} not found`, 404, 'RECEIVABLE_NOT_FOUND');
    }
    if (rec.partyType !== 'buyer' || rec.partyId !== buyerId) {
      throw new AppError(`Receivable ${recId} does not belong to this buyer`, 403, 'CROSS_BUYER_SETTLEMENT');
    }
    if (rec.status !== 'active' || rec.entryType !== 'debit') {
      throw new AppError(`Receivable ${recId} is not an active debit transaction`, 400, 'INVALID_RECEIVABLE');
    }

    const alreadySettled = settledMap.get(recId) ?? 0;
    const remaining = round2(Number(rec.amount) - alreadySettled);
    if (allocAmt > remaining) {
      throw new AppError(
        `Settlement (${allocAmt.toFixed(2)}) exceeds remaining receivable balance (${remaining.toFixed(2)}) for ${rec.txnNumber}`,
        409,
        'EXCESSIVE_RECEIVABLE_SETTLEMENT',
      );
    }

    const [row] = await tx
      .insert(transactionSettlements)
      .values({
        tenantId,
        settlementTxnId: paymentTxnId,
        settledTxnId: recId,
        amount: allocAmt.toFixed(2),
        status: 'active',
      })
      .returning();

    inserted.push(row);
  }

  return inserted;
}

export async function recordBuyerPayment(
  tenantId: string,
  userId: string,
  buyerId: string,
  input: {
    paymentDate: string;
    amount: number;
    paymentMethod: 'cash' | 'upi' | 'bank_transfer' | 'card' | 'online' | 'COD';
    paymentRef?: string;
    notes?: string;
    allocations?: Array<{ receivableTxnId: string; amount: number }>;
  },
  idempotencyKey?: string,
) {
  return withTransaction(async (tx) => {
    return runWithIdempotency(
      tx,
      {
        tenantId,
        userId,
        method: 'POST',
        endpoint: `/api/wholesale/buyers/${buyerId}/payments`,
        idempotencyKey,
        payload: input,
        status: 201,
      },
      async () => {
        const [buyer] = await tx
          .select()
          .from(wholesaleBuyers)
          .where(and(eq(wholesaleBuyers.id, buyerId), eq(wholesaleBuyers.tenantId, tenantId)))
          .limit(1);

        if (!buyer) throw new AppError('Wholesale buyer not found', 404, 'BUYER_NOT_FOUND');
        if (!buyer.isActive) throw new AppError('Cannot record payment for an inactive buyer', 400, 'BUYER_INACTIVE');

        const paymentTxn = await transactionService.createTransaction(
          {
            tenantId,
            partyType: 'buyer',
            partyId: buyerId,
            txnType: 'payment',
            entryType: 'credit',
            amount: input.amount,
            effectiveDate: input.paymentDate,
            paymentMethod: input.paymentMethod,
            paymentRef: input.paymentRef ?? null,
            receivedDate: input.paymentDate,
            description: `Wholesale buyer payment (${buyer.name})`,
            notes: input.notes ?? null,
            createdById: userId,
          },
          tx,
        );

        const settlements = input.allocations?.length
          ? await applySettlements(tx, tenantId, buyerId, paymentTxn.id, input.amount, input.allocations)
          : [];

        return { payment: paymentTxn, settlements };
      },
    );
  });
}

export async function allocateBuyerAdvance(
  tenantId: string,
  buyerId: string,
  input: {
    paymentTxnId: string;
    allocations: Array<{ receivableTxnId: string; amount: number }>;
  },
  userId?: string,
  idempotencyKey?: string,
) {
  return withTransaction(async (tx) => {
    return runWithIdempotency(
      tx,
      {
        tenantId,
        userId: userId ?? buyerId,
        method: 'POST',
        endpoint: `/api/wholesale/buyers/${buyerId}/allocate-advance`,
        idempotencyKey,
        payload: input,
        status: 201,
      },
      async () => {
        const [paymentTxn] = await tx
          .select()
          .from(transactions)
          .where(and(eq(transactions.id, input.paymentTxnId), eq(transactions.tenantId, tenantId)))
          .for('update')
          .limit(1);

        if (!paymentTxn) throw new AppError('Payment transaction not found', 404, 'PAYMENT_NOT_FOUND');
        if (paymentTxn.partyType !== 'buyer' || paymentTxn.partyId !== buyerId) {
          throw new AppError('Payment does not belong to this buyer', 403, 'CROSS_BUYER_PAYMENT');
        }
        if (paymentTxn.status !== 'active' || paymentTxn.entryType !== 'credit') {
          throw new AppError('Payment is not an active credit transaction', 400, 'INVALID_PAYMENT');
        }

        const [{ used }] = await tx
          .select({
            used: sql<string>`COALESCE(SUM(${transactionSettlements.amount}), 0)`,
          })
          .from(transactionSettlements)
          .where(
            and(
              eq(transactionSettlements.tenantId, tenantId),
              eq(transactionSettlements.settlementTxnId, paymentTxn.id),
              eq(transactionSettlements.status, 'active'),
            ),
          );

        const availableCredit = round2(Number(paymentTxn.amount) - Number(used));
        const settlements = await applySettlements(
          tx,
          tenantId,
          buyerId,
          paymentTxn.id,
          availableCredit,
          input.allocations,
        );

        return { paymentTxnId: paymentTxn.id, settlements };
      },
    );
  });
}

export async function getBuyerBalance(tenantId: string, buyerId: string) {
  const [buyer] = await db
    .select({ id: wholesaleBuyers.id })
    .from(wholesaleBuyers)
    .where(and(eq(wholesaleBuyers.id, buyerId), eq(wholesaleBuyers.tenantId, tenantId)))
    .limit(1);

  if (!buyer) throw new AppError('Wholesale buyer not found', 404, 'BUYER_NOT_FOUND');

  const txns = await db
    .select({
      id: transactions.id,
      entryType: transactions.entryType,
      amount: transactions.amount,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.tenantId, tenantId),
        eq(transactions.partyType, 'buyer'),
        eq(transactions.partyId, buyerId),
        eq(transactions.status, 'active'),
      ),
    );

  let totalReceivables = 0;
  let totalPayments = 0;
  const debitIds: string[] = [];
  const creditIds: string[] = [];

  for (const t of txns) {
    const amt = Number(t.amount);
    if (t.entryType === 'debit') {
      totalReceivables += amt;
      debitIds.push(t.id);
    } else {
      totalPayments += amt;
      creditIds.push(t.id);
    }
  }

  let settledAgainstReceivables = 0;
  if (debitIds.length > 0) {
    const [{ settled }] = await db
      .select({
        settled: sql<string>`COALESCE(SUM(${transactionSettlements.amount}), 0)`,
      })
      .from(transactionSettlements)
      .where(
        and(
          eq(transactionSettlements.tenantId, tenantId),
          inArray(transactionSettlements.settledTxnId, debitIds),
          eq(transactionSettlements.status, 'active'),
        ),
      );
    settledAgainstReceivables = Number(settled);
  }

  let settledFromPayments = 0;
  if (creditIds.length > 0) {
    const [{ settled }] = await db
      .select({
        settled: sql<string>`COALESCE(SUM(${transactionSettlements.amount}), 0)`,
      })
      .from(transactionSettlements)
      .where(
        and(
          eq(transactionSettlements.tenantId, tenantId),
          inArray(transactionSettlements.settlementTxnId, creditIds),
          eq(transactionSettlements.status, 'active'),
        ),
      );
    settledFromPayments = Number(settled);
  }

  totalReceivables = round2(totalReceivables);
  totalPayments = round2(totalPayments);
  settledAgainstReceivables = round2(settledAgainstReceivables);
  settledFromPayments = round2(settledFromPayments);

  const outstandingReceivables = round2(totalReceivables - settledAgainstReceivables);
  const unallocatedAdvance = round2(totalPayments - settledFromPayments);
  const netBalance = round2(outstandingReceivables - unallocatedAdvance);

  return {
    totalReceivables,
    totalPayments,
    totalSettled: settledAgainstReceivables,
    outstandingReceivables,
    unallocatedAdvance,
    netBalance,
  };
}

export async function listBuyerLedger(
  tenantId: string,
  buyerId: string,
  filters: {
    startDate?: string;
    endDate?: string;
    txnType?: string;
    paymentMethod?: 'cash' | 'upi' | 'bank_transfer' | 'card' | 'online' | 'COD';
    page: number;
    limit: number;
  },
) {
  const conditions = [
    eq(transactions.tenantId, tenantId),
    eq(transactions.partyType, 'buyer'),
    eq(transactions.partyId, buyerId),
  ];
  if (filters.startDate) conditions.push(gte(transactions.effectiveDate, filters.startDate));
  if (filters.endDate) conditions.push(lte(transactions.effectiveDate, filters.endDate));
  if (filters.txnType) conditions.push(eq(transactions.txnType, filters.txnType as never));
  if (filters.paymentMethod) conditions.push(eq(transactions.paymentMethod, filters.paymentMethod));

  const offset = (filters.page - 1) * filters.limit;
  const [rows, [{ count }]] = await Promise.all([
    db
      .select()
      .from(transactions)
      .where(and(...conditions))
      .orderBy(desc(transactions.effectiveDate), desc(transactions.createdAt))
      .limit(filters.limit)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(transactions)
      .where(and(...conditions)),
  ]);

  return {
    data: rows,
    pagination: { page: filters.page, limit: filters.limit, total: count },
  };
}
