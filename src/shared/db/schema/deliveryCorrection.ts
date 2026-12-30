import { sql } from 'drizzle-orm';
import { check, date, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { tenants } from './tenants.js';
import { users } from './users.js';
import { deliveries } from './deliveries.js';
import { transactions } from './transactions.js';

// A pending delivery can already have a scheduling or reschedule key.
// Keep its subsequent fulfillment key without replacing the creation key.
export const deliveryOutcomeReplays = pgTable('delivery_outcome_replays', {
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id),
  deliveryId: uuid('delivery_id').notNull().references(() => deliveries.id),
  key: text('key').notNull(),
  fingerprint: text('fingerprint').notNull(),
}, t => [uniqueIndex('delivery_outcome_replays_tenant_key_uidx').on(t.tenantId, t.key)]);

export const invoiceSyncOutbox = pgTable('invoice_sync_outbox', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id),
  customerId: uuid('customer_id').notNull().references(() => users.id),
  deliveryId: uuid('delivery_id').references(() => deliveries.id),
  originalDebitId: uuid('original_debit_id').references(() => transactions.id),
  replacementDebitId: uuid('replacement_debit_id').references(() => transactions.id),
  effectiveDate: date('effective_date').notNull(),
  kind: text('kind', { enum: ['delivery_correction', 'delivery_reversal'] }).notNull(),
  attempts: integer('attempts').notNull().default(0),
  availableAt: timestamp('available_at', { withTimezone: true }).notNull().defaultNow(),
  lastError: text('last_error'),
  failedAt: timestamp('failed_at', { withTimezone: true }),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  index('invoice_sync_outbox_pending_idx').on(t.availableAt, t.id)
    .where(sql`${t.completedAt} is null and ${t.failedAt} is null`),
  check('invoice_sync_outbox_valid_kind', sql`${t.kind} in ('delivery_correction', 'delivery_reversal')`),
]);

export interface CorrectionSnapshot {
  status: string;
  totalAmount: string;
  scheduledQuantity: string;
  actualQuantity: string | null;
  items: Array<{
    productId: string | null;
    variantId: string | null;
    quantity: string;
    deliveredQuantity: string | null;
    unitPrice: string;
    amount: string;
    itemStatus: string;
  }>;
}

export const deliveryCorrectionAudits = pgTable('delivery_correction_audits', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id),
  deliveryId: uuid('delivery_id').notNull().references(() => deliveries.id),
  actorId: uuid('actor_id').notNull().references(() => users.id),
  actorRole: text('actor_role').notNull(),
  previousVersion: integer('previous_version').notNull(),
  newVersion: integer('new_version').notNull(),
  reason: text('reason'),
  requestId: text('request_id'),
  before: jsonb('before').$type<CorrectionSnapshot>().notNull(),
  after: jsonb('after').$type<CorrectionSnapshot>().notNull(),
  originalDebitId: uuid('original_debit_id').references(() => transactions.id),
  replacementDebitId: uuid('replacement_debit_id').references(() => transactions.id),
  outboxEventId: uuid('outbox_event_id').references(() => invoiceSyncOutbox.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  uniqueIndex('delivery_correction_audits_version_uidx').on(t.tenantId, t.deliveryId, t.newVersion),
  check('delivery_correction_audits_version_step', sql`${t.newVersion} = ${t.previousVersion} + 1`),
]);
