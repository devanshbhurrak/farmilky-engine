import { and, eq, isNull, lte, sql } from 'drizzle-orm';
import { invoiceSyncOutbox, users } from '../../db/schema/index.js';
import { withTransaction, type DrizzleTx } from '../../db/transaction.js';
import { refreshInvoiceFromLedger } from '../../services/invoiceService.js';
import { logger } from '../../utils/logger.js';

export async function enqueueInvoiceSync(tx: DrizzleTx, event: typeof invoiceSyncOutbox.$inferInsert): Promise<string> {
  const [row] = await tx.insert(invoiceSyncOutbox).values(event).returning({ id: invoiceSyncOutbox.id });
  return row.id;
}

export function invoiceOutboxRetry(attempt: number, now: Date) {
  return {
    availableAt: new Date(now.getTime() + Math.min(60 * 2 ** (attempt - 1), 3600) * 1000),
    failedAt: attempt >= 8 ? now : null,
  };
}

/** Claim and process one event under a row lock. A dead worker releases its claim by rolling back. */
export async function processInvoiceOutboxEvent(tenantId?: string): Promise<boolean> {
  return withTransaction(async tx => {
    await tx.execute(sql`set local statement_timeout = '15s'`);
    await tx.execute(sql`set local idle_in_transaction_session_timeout = '20s'`);
    const [event] = await tx.select().from(invoiceSyncOutbox).where(and(
      isNull(invoiceSyncOutbox.completedAt), isNull(invoiceSyncOutbox.failedAt),
      lte(invoiceSyncOutbox.availableAt, new Date()),
      tenantId ? eq(invoiceSyncOutbox.tenantId, tenantId) : undefined,
    )).orderBy(invoiceSyncOutbox.availableAt, invoiceSyncOutbox.id).limit(1).for('update', { skipLocked: true });
    if (!event) return false;

    const attempts = event.attempts + 1;
    const scope = and(eq(invoiceSyncOutbox.id, event.id), eq(invoiceSyncOutbox.tenantId, event.tenantId));
    try {
      await tx.transaction(async savepoint => {
        await savepoint.execute(sql`select set_config('app.tenant_id', ${event.tenantId}, true)`);
        const [customer] = await savepoint.select({ id: users.id }).from(users).where(and(
          eq(users.id, event.customerId), eq(users.tenantId, event.tenantId), eq(users.role, 'customer'),
        )).limit(1);
        if (!customer) throw new Error('Invoice event customer is outside the tenant');
        const key = JSON.stringify(['invoice-sync', event.tenantId, event.customerId]);
        await savepoint.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
        await refreshInvoiceFromLedger(event.tenantId, event.customerId, event.effectiveDate, savepoint);
      });
    } catch {
      const retry = invoiceOutboxRetry(attempts, new Date());
      await tx.update(invoiceSyncOutbox).set({ attempts, ...retry, lastError: 'Invoice refresh failed' }).where(scope);
      logger.warn({ eventId: event.id, tenantId: event.tenantId, attempts, terminal: Boolean(retry.failedAt) }, 'Invoice outbox refresh failed');
      return true;
    }
    await tx.update(invoiceSyncOutbox).set({ attempts, lastError: null, completedAt: new Date() }).where(scope);
    return true;
  });
}

export async function invoiceOutboxProcessor(payload: { tenantId?: string } = {}): Promise<void> {
  for (let n = 0; n < 20; n++) {
    if (!await processInvoiceOutboxEvent(payload.tenantId)) break;
  }
}
