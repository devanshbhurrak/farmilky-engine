import { sql } from 'drizzle-orm';
import { check, index, integer, jsonb, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { tenants } from './tenants.js';
import { users } from './users.js';
import { transactions } from './transactions.js';
import { deliveries } from './deliveries.js';

export const paymentOperationNames = [
  'customer.record', 'delivery.collect', 'payment.edit', 'payment.delete',
  'transaction.edit', 'transaction.delete', 'transaction.void',
  'delivery.outcome', 'delivery.instant',
] as const;
export const paymentResourceTypes = ['customer', 'transaction', 'delivery', 'occurrence', 'instant'] as const;

export type PaymentJson = null | boolean | number | string | PaymentJson[] | { [key: string]: PaymentJson };
export type PaymentResponse = { success: true; data: PaymentJson };

export const paymentOperations = pgTable('payment_operations', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id),
  actorId: uuid('actor_id').notNull().references(() => users.id),
  key: text('key').notNull(),
  operation: text('operation', { enum: paymentOperationNames }).notNull(),
  resourceType: text('resource_type', { enum: paymentResourceTypes }).notNull(),
  resourceKey: text('resource_key').notNull(),
  fingerprintVersion: integer('fingerprint_version').notNull(),
  fingerprint: text('fingerprint').notNull(),
  responseStatus: integer('response_status').notNull(),
  response: jsonb('response').$type<PaymentResponse>().notNull(),
  resultTransactionId: uuid('result_transaction_id').references(() => transactions.id),
  resultDeliveryId: uuid('result_delivery_id').references(() => deliveries.id),
  resultCustomerId: uuid('result_customer_id').references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, t => [
  unique('payment_operations_tenant_key_unique').on(t.tenantId, t.key),
  index('payment_operations_actor_idx').on(t.tenantId, t.actorId, t.createdAt),
  check('payment_operations_key_format', sql`${t.key} ~ '^[!-~]{1,128}$'`),
  check('payment_operations_resource_format', sql`length(${t.resourceKey}) between 1 and 1024`),
  check('payment_operations_fingerprint_format', sql`${t.fingerprintVersion} > 0 and ${t.fingerprint} ~ '^[a-f0-9]{64}$'`),
  check('payment_operations_success_status', sql`${t.responseStatus} between 200 and 299 and ${t.responseStatus} not in (202, 204, 205)`),
  check('payment_operations_success_response', sql`jsonb_typeof(${t.response}) = 'object'
    and ${t.response} @> '{"success": true}'::jsonb and ${t.response} ? 'data'`),
  check('payment_operations_completion_order', sql`${t.completedAt} >= ${t.createdAt}`),
]);
