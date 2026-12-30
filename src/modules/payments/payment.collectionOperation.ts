import { createMiddleware } from 'hono/factory';
import { afterCommit, withTransaction, type DrizzleTx } from '../../shared/db/transaction.js';
import type { PaymentJson } from '../../shared/db/schema/paymentOperations.js';
import type { Transaction } from '../../shared/db/schema/transactions.js';
import { AppError } from '../../shared/middleware/errorHandler.js';
import { idempotency } from '../../shared/middleware/idempotency.js';
import type { HonoEnv } from '../../shared/types/index.js';
import { beginPaymentOperation, type PaymentOperationIdentity } from './payment.operation.js';

export function collectionKey(key: string | undefined) {
  if (key !== undefined && (!key.length || key.length > 128 || /[^!-~]/.test(key))) {
    throw new AppError('Idempotency-Key must contain 1 to 128 visible ASCII characters', 400, 'INVALID_IDEMPOTENCY_KEY');
  }
  return key;
}

export const unkeyedCollectionReplay = createMiddleware<HonoEnv>(async (c, next) => {
  if (collectionKey(c.req.header('Idempotency-Key')) !== undefined) {
    await next();
    return;
  }
  return idempotency(c, next);
});

export function receiptSnapshot(receipt: Transaction) {
  return {
    id: receipt.id, tenantId: receipt.tenantId, txnNumber: receipt.txnNumber,
    partyType: receipt.partyType, partyId: receipt.partyId, txnType: receipt.txnType,
    entryType: receipt.entryType, amount: receipt.amount, effectiveDate: receipt.effectiveDate,
    referenceType: receipt.referenceType, referenceId: receipt.referenceId,
    paymentMethod: receipt.paymentMethod, receivedDate: receipt.receivedDate, status: receipt.status,
    createdById: receipt.createdById, createdAt: receipt.createdAt.toISOString(),
    updatedAt: receipt.updatedAt.toISOString(),
  };
}

// Newly inserted receipts have these lifecycle defaults. Recover private
// command fields from the authorized request that matched the fingerprint.
export function publicReceipt(data: Record<string, PaymentJson>, command: {
  description: string; notes: string | null; paymentRef: string | null;
}) {
  return {
    ...data, ...command, txnCategory: null, reconciled: false, voidedByTxnId: null,
    correctsTxnId: null, voidReason: null, modifiedById: null, modifiedAt: null,
  };
}

export async function runKeyedCollection(
  identity: PaymentOperationIdentity,
  status: 200 | 201,
  authorize: (tx: DrizzleTx) => Promise<boolean>,
  execute: (tx: DrizzleTx) => Promise<{
    data: Record<string, PaymentJson>;
    references: { resultTransactionId: string; resultCustomerId: string; resultDeliveryId?: string };
    effects: () => Promise<unknown>;
  }>,
) {
  return withTransaction(async tx => {
    const operation = await beginPaymentOperation(tx, identity, { current: authorize, replay: authorize });
    switch (operation.kind) {
      case 'denied': throw new AppError('Forbidden', 403);
      case 'conflict': throw new AppError('Idempotency-Key already used for a different operation or command', 409, operation.code);
      case 'wait-timeout': throw new AppError(operation.error.message, operation.error.status, operation.error.code);
      case 'replay': {
        if (operation.status !== status) throw new Error('Unexpected stored collection status');
        return operation.response.data as Record<string, PaymentJson>;
      }
      case 'execute': {
        const prepared = await execute(tx);
        const stored = await operation.complete({ status, response: { success: true, data: prepared.data }, references: prepared.references });
        afterCommit(tx, prepared.references.resultTransactionId, prepared.effects);
        return stored.data as Record<string, PaymentJson>;
      }
    }
  });
}
