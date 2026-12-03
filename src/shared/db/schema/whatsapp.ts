import { index, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { tenants } from './tenants.js';

export const whatsappNotifications = pgTable(
  'whatsapp_notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    recipientPhone: text('recipient_phone').notNull(),
    recipientName: text('recipient_name'),
    recipientType: text('recipient_type').notNull().default('customer'), // 'customer' | 'supplier' | 'other'
    recipientId: uuid('recipient_id'),
    eventType: text('event_type').notNull(),
    templateName: text('template_name').notNull(),
    templateParams: jsonb('template_params').$type<string[]>().notNull().default([]),
    idempotencyKey: text('idempotency_key').notNull().unique(),
    status: text('status').notNull().default('queued'), // 'queued' | 'sent' | 'delivered' | 'read' | 'failed' | 'skipped'
    metaMessageId: text('meta_message_id'),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    readAt: timestamp('read_at', { withTimezone: true }),
    failedAt: timestamp('failed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_whatsapp_notifications_tenant_created').on(table.tenantId, table.createdAt),
    index('idx_whatsapp_notifications_meta_msg_id').on(table.metaMessageId),
    index('idx_whatsapp_notifications_status').on(table.status),
  ],
);

export type WhatsappNotification = typeof whatsappNotifications.$inferSelect;
export type NewWhatsappNotification = typeof whatsappNotifications.$inferInsert;
