import { and, eq, sql } from 'drizzle-orm';
import { env } from '../../shared/config/env.js';
import type { DrizzleTx } from '../../shared/db/transaction.js';
import { paymentOperations, type PaymentJson, type PaymentResponse } from '../../shared/db/schema/paymentOperations.js';

type OperationRow = typeof paymentOperations.$inferSelect;
export type PaymentOperationIdentity = Pick<OperationRow,
  'tenantId' | 'actorId' | 'key' | 'operation' | 'resourceType' | 'resourceKey' |
  'fingerprint' | 'fingerprintVersion'>;
type ResultReferences = Partial<Pick<OperationRow, 'resultTransactionId' | 'resultDeliveryId' | 'resultCustomerId'>>;
type ReplayMetadata = PaymentOperationIdentity & ResultReferences;

interface PaymentOperationAuthorization {
  current(tx: DrizzleTx, identity: PaymentOperationIdentity): Promise<boolean>;
  replay(tx: DrizzleTx, operation: ReplayMetadata): Promise<boolean>;
}

interface CompletedPayment {
  status: number;
  response: { success: true; data: { [key: string]: PaymentJson } };
  references?: ResultReferences;
}

export class PaymentOperationWaitTimeout extends Error {
  readonly code = 'IDEMPOTENCY_IN_PROGRESS';
  readonly status = 409;

  constructor() {
    super('Payment operation is in progress. Retry with the same Idempotency-Key.');
    this.name = 'PaymentOperationWaitTimeout';
  }
}

export type PaymentOperationDecision =
  | { kind: 'execute'; complete(result: CompletedPayment): Promise<PaymentResponse> }
  | { kind: 'replay'; status: number; response: PaymentResponse }
  | { kind: 'conflict'; code: 'IDEMPOTENCY_KEY_CONFLICT' }
  | { kind: 'denied' }
  | { kind: 'wait-timeout'; error: PaymentOperationWaitTimeout };

// Keep the durable response projection narrow. Route adapters must also
// assemble their response from trusted result fields, never from request JSON.
const responseFields = new Set([
  'id', 'tenantId', 'customerId', 'partyId', 'partyType', 'txnNumber', 'txnType',
  'entryType', 'amount', 'effectiveDate', 'receivedDate', 'referenceType',
  'referenceId', 'paymentMethod', 'status', 'paymentStatus', 'outstanding',
  'transaction', 'transactionId', 'delivery', 'deliveryId', 'type', 'deliveryDate',
  'deliverySlot', 'version', 'items', 'productId', 'variantId', 'quantity',
  'deliveredQuantity', 'unitPrice', 'totalAmount', 'scheduledQuantity',
  'actualQuantity', 'createdById', 'createdAt', 'updatedAt', 'correctsTxnId',
  'voidedByTxnId', 'ledgerChanged', 'idempotentReplay',
]);

function projectResult(value: PaymentJson): PaymentJson {
  if (Array.isArray(value)) return value.map(projectResult);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => responseFields.has(key))
    .map(([key, child]) => [key, projectResult(child)]));
}

function databaseCode(error: unknown): unknown {
  if (typeof error !== 'object' || !error) return undefined;
  if ('code' in error) return error.code;
  return 'cause' in error ? databaseCode(error.cause) : undefined;
}

export async function lockPaymentOperation(
  tx: DrizzleTx,
  tenantId: string,
  key: string,
  timeoutMs = env.paymentOperationLockTimeoutMs,
): Promise<void> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) {
    throw new RangeError('PAYMENT_OPERATION_LOCK_TIMEOUT_MS must be an integer from 1 to 60000');
  }
  const scope = JSON.stringify(['payment-operation', tenantId.toLowerCase(), key]);
  // A savepoint isolates a failed lock statement. Releasing the savepoint
  // keeps the successful transaction lock until the outer transaction ends.
  await tx.transaction(async savepoint => {
    const previous = await savepoint.execute<{ timeout: string }>(sql`select current_setting('lock_timeout') as timeout`);
    await savepoint.execute(sql`select set_config('lock_timeout', ${String(timeoutMs) + 'ms'}, true)`);
    try {
      await savepoint.execute(sql`select pg_advisory_xact_lock(hashtextextended(${scope}, 0))`);
    } catch (error) {
      if (databaseCode(error) === '55P03') throw new PaymentOperationWaitTimeout();
      throw error;
    }
    await savepoint.execute(sql`select set_config('lock_timeout', ${previous.rows[0]!.timeout}, true)`);
  });
}

export async function beginPaymentOperation(
  tx: DrizzleTx,
  requested: PaymentOperationIdentity,
  authorization: PaymentOperationAuthorization,
  timeoutMs?: number,
): Promise<PaymentOperationDecision> {
  if (!requested.key.length || requested.key.length > 128 || /[^!-~]/.test(requested.key)) {
    throw new TypeError('Invalid payment operation key');
  }
  const identity: PaymentOperationIdentity = {
    tenantId: requested.tenantId.toLowerCase(),
    actorId: requested.actorId.toLowerCase(),
    key: requested.key,
    operation: requested.operation,
    resourceType: requested.resourceType,
    resourceKey: requested.resourceKey,
    fingerprint: requested.fingerprint,
    fingerprintVersion: requested.fingerprintVersion,
  };
  try {
    await lockPaymentOperation(tx, identity.tenantId, identity.key, timeoutMs);
  } catch (error) {
    if (error instanceof PaymentOperationWaitTimeout) return { kind: 'wait-timeout', error };
    throw error;
  }
  if (!await authorization.current(tx, identity)) return { kind: 'denied' };

  const where = and(eq(paymentOperations.tenantId, identity.tenantId), eq(paymentOperations.key, identity.key));
  const [existing] = await tx.select({
    id: paymentOperations.id,
    tenantId: paymentOperations.tenantId,
    actorId: paymentOperations.actorId,
    key: paymentOperations.key,
    operation: paymentOperations.operation,
    resourceType: paymentOperations.resourceType,
    resourceKey: paymentOperations.resourceKey,
    fingerprint: paymentOperations.fingerprint,
    fingerprintVersion: paymentOperations.fingerprintVersion,
    resultTransactionId: paymentOperations.resultTransactionId,
    resultDeliveryId: paymentOperations.resultDeliveryId,
    resultCustomerId: paymentOperations.resultCustomerId,
  }).from(paymentOperations).where(where);

  if (existing) {
    if (existing.actorId !== identity.actorId) return { kind: 'denied' };
    if (existing.operation !== identity.operation || existing.resourceType !== identity.resourceType ||
        existing.resourceKey !== identity.resourceKey || existing.fingerprintVersion !== identity.fingerprintVersion ||
        existing.fingerprint !== identity.fingerprint) {
      return { kind: 'conflict', code: 'IDEMPOTENCY_KEY_CONFLICT' };
    }
    if (!await authorization.replay(tx, existing)) return { kind: 'denied' };
    const [result] = await tx.select({ status: paymentOperations.responseStatus, response: paymentOperations.response })
      .from(paymentOperations).where(eq(paymentOperations.id, existing.id));
    if (!result) throw new Error('Completed payment operation disappeared during replay');
    return { kind: 'replay', ...result };
  }

  return {
    kind: 'execute',
    async complete(result) {
      const response: PaymentResponse = { success: true, data: projectResult(result.response.data) };
      await tx.insert(paymentOperations).values({
        ...identity,
        resultTransactionId: result.references?.resultTransactionId,
        resultDeliveryId: result.references?.resultDeliveryId,
        resultCustomerId: result.references?.resultCustomerId,
        responseStatus: result.status,
        response,
      });
      return response;
    },
  };
}
