import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { DrizzleTx } from '../../shared/db/transaction.js';
import { AppError } from '../../shared/middleware/errorHandler.js';

export function deliveryFingerprint(operation: string, payload: unknown): string {
  const canonical = JSON.stringify([operation, payload], (_key, value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export async function lockDeliveryKey(tx: DrizzleTx, tenantId: string, key?: string | null) {
  if (!key) return;
  const scope = JSON.stringify(['delivery-idempotency', tenantId, key]);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${scope}, 0))`);
}

export function checkDeliveryFingerprint(stored: string | null, requested: string): void {
  if (stored && stored !== requested) throw new AppError('Delivery key was already used for a different request', 409);
}
