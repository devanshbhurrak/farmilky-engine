import { and, eq, isNull } from 'drizzle-orm';
import { createMiddleware } from 'hono/factory';
import { assertDeliveryAssignment, assertOperationalActor } from '../deliveries/delivery.authorization.js';
import { findDeliveryById } from '../deliveries/delivery.repository.js';
import { findTransactionById } from '../transactions/transaction.repository.js';
import { PERMISSIONS } from '../../shared/constants/permissions.js';
import { db } from '../../shared/db/client.js';
import { users } from '../../shared/db/schema/index.js';
import { AppError } from '../../shared/middleware/errorHandler.js';
import type { AuthUser, DBOrTx, HonoEnv } from '../../shared/types/index.js';

// Financial administration is reserved for current administrators. Collection
// against an assigned delivery uses the separate collection capability below.
export async function assertFinancialAdministrator(tenantId: string, actor: AuthUser, dbOrTx: DBOrTx = db) {
  if (actor?.role !== 'admin') throw new AppError('Forbidden', 403);
  await assertOperationalActor(tenantId, actor, PERMISSIONS.COLLECTION_RECORD, dbOrTx);
}

export const financialAdministrator = createMiddleware<HonoEnv>(async (c, next) => {
  const actor = c.get('user');
  await assertFinancialAdministrator(actor.tenantId, actor);
  await next();
});

export async function assertPaymentCustomer(tenantId: string, customerId: string, dbOrTx: DBOrTx = db) {
  const customerQuery = dbOrTx.select({ id: users.id }).from(users)
    .where(and(eq(users.tenantId, tenantId), eq(users.id, customerId), eq(users.role, 'customer'),
      eq(users.isActive, true), isNull(users.deletedAt)));
  const [customer] = await (dbOrTx === db ? customerQuery : customerQuery.for('no key update'));
  if (!customer) throw new AppError('Active customer not found', 404);
}

export async function assertFinancialTransaction(tenantId: string, id: string, dbOrTx: DBOrTx = db) {
  const transaction = await findTransactionById(id, tenantId, dbOrTx);
  if (!transaction) throw new AppError('Transaction not found', 404);
  if (transaction.partyType === 'customer') {
    await assertFinancialTransactionCustomer(tenantId, transaction.partyId, dbOrTx);
  }
}

export async function assertFinancialTransactionCustomer(tenantId: string, customerId: string | null, dbOrTx: DBOrTx) {
  if (!customerId) throw new AppError('Transaction customer not found', 404);
  // Historical receipts remain correctable when a customer is deactivated.
  const [customer] = await dbOrTx.select({ id: users.id }).from(users)
    .where(and(eq(users.tenantId, tenantId), eq(users.id, customerId), eq(users.role, 'customer')));
  if (!customer) throw new AppError('Transaction customer not found', 404);
}

export async function assertCollectionActor(tenantId: string, actor: AuthUser, dbOrTx: DBOrTx = db) {
  await assertOperationalActor(tenantId, actor, PERMISSIONS.COLLECTION_RECORD, dbOrTx);
}

export async function authorizeDeliveryCollection(tenantId: string, deliveryId: string, actor: AuthUser, dbOrTx: DBOrTx = db) {
  await assertCollectionActor(tenantId, actor, dbOrTx);
  const delivery = await findDeliveryById(tenantId, deliveryId, dbOrTx);
  if (!delivery) throw new AppError('Delivery not found', 404);
  await assertDeliveryAssignment(tenantId, actor, delivery, dbOrTx, dbOrTx !== db);
  await assertPaymentCustomer(tenantId, delivery.customerId, dbOrTx);
  return delivery;
}
