import { and, desc, eq, ilike, inArray, or, sql } from 'drizzle-orm';
import { db } from '../../shared/db/client.js';
import { tenants } from '../../shared/db/schema/tenants.js';
import { users } from '../../shared/db/schema/users.js';
import {
  whatsappNotifications,
  type NewWhatsappNotification,
  type WhatsappNotification,
} from '../../shared/db/schema/whatsapp.js';

export async function isCustomerWhatsAppOptedIn(customerId: string): Promise<boolean> {
  const rows = await db
    .select({ whatsappOptIn: users.whatsappOptIn })
    .from(users)
    .where(eq(users.id, customerId))
    .limit(1);
  return rows[0]?.whatsappOptIn === true;
}

export async function findByIdempotencyKey(
  idempotencyKey: string,
): Promise<WhatsappNotification | undefined> {
  const rows = await db
    .select()
    .from(whatsappNotifications)
    .where(eq(whatsappNotifications.idempotencyKey, idempotencyKey))
    .limit(1);
  return rows[0];
}

export async function findById(id: string): Promise<WhatsappNotification | undefined> {
  const rows = await db
    .select()
    .from(whatsappNotifications)
    .where(eq(whatsappNotifications.id, id))
    .limit(1);
  return rows[0];
}

export async function createNotificationLog(
  data: NewWhatsappNotification,
): Promise<WhatsappNotification> {
  const rows = await db.insert(whatsappNotifications).values(data).returning();
  return rows[0];
}

export async function updateNotificationStatus(
  id: string,
  patch: Partial<
    Pick<
      WhatsappNotification,
      | 'status'
      | 'metaMessageId'
      | 'errorCode'
      | 'errorMessage'
      | 'sentAt'
      | 'deliveredAt'
      | 'readAt'
      | 'failedAt'
    >
  >,
): Promise<void> {
  await db
    .update(whatsappNotifications)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(whatsappNotifications.id, id));
}

export async function updateStatusByMetaMessageId(
  metaMessageId: string,
  status: 'sent' | 'delivered' | 'read' | 'failed',
  timestamp: Date,
  error?: { code?: string; message?: string },
): Promise<boolean> {
  const patch: Partial<WhatsappNotification> = {
    status,
    updatedAt: new Date(),
  };

  if (status === 'sent') patch.sentAt = timestamp;
  if (status === 'delivered') patch.deliveredAt = timestamp;
  if (status === 'read') patch.readAt = timestamp;
  if (status === 'failed') {
    patch.failedAt = timestamp;
    if (error?.code) patch.errorCode = error.code;
    if (error?.message) patch.errorMessage = error.message;
  }

  // Prevent out-of-order webhook status downgrades (e.g. 'delivered' arriving after 'read')
  const allowedPreviousStatuses =
    status === 'sent'
      ? ['queued', 'sent']
      : status === 'delivered'
        ? ['queued', 'sent', 'delivered']
        : status === 'read'
          ? ['queued', 'sent', 'delivered', 'read']
          : ['queued', 'sent', 'delivered', 'read', 'failed'];

  const updated = await db
    .update(whatsappNotifications)
    .set(patch)
    .where(
      and(
        eq(whatsappNotifications.metaMessageId, metaMessageId),
        inArray(whatsappNotifications.status, allowedPreviousStatuses),
      ),
    )
    .returning({ id: whatsappNotifications.id });

  return updated.length > 0;
}

export async function listNotifications(
  tenantId: string,
  opts: {
    page?: number;
    limit?: number;
    status?: string;
    eventType?: string;
    search?: string;
  },
) {
  const page = Math.max(1, opts.page ?? 1);
  const limit = Math.min(100, Math.max(1, opts.limit ?? 20));
  const offset = (page - 1) * limit;

  const conditions = [eq(whatsappNotifications.tenantId, tenantId)];
  if (opts.status) conditions.push(eq(whatsappNotifications.status, opts.status));
  if (opts.eventType) conditions.push(eq(whatsappNotifications.eventType, opts.eventType));
  if (opts.search) {
    const q = `%${opts.search}%`;
    conditions.push(
      or(
        ilike(whatsappNotifications.recipientPhone, q),
        ilike(whatsappNotifications.recipientName, q),
        ilike(whatsappNotifications.templateName, q),
      )!,
    );
  }

  const where = and(...conditions);

  const [items, countRows] = await Promise.all([
    db
      .select()
      .from(whatsappNotifications)
      .where(where)
      .orderBy(desc(whatsappNotifications.createdAt))
      .limit(limit)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(whatsappNotifications)
      .where(where),
  ]);

  return {
    items,
    total: countRows[0]?.count ?? 0,
    page,
    limit,
  };
}

export async function getTenantSettings(tenantId: string) {
  const rows = await db
    .select({ tenantSettings: tenants.tenantSettings })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  return rows[0]?.tenantSettings ?? {};
}

export async function updateTenantWhatsappSettings(
  tenantId: string,
  patch: {
    whatsappNotificationsEnabled?: boolean;
    whatsappEvents?: Record<string, boolean>;
    whatsappTemplates?: Record<string, string>;
  },
) {
  const current = await getTenantSettings(tenantId);
  const next = {
    ...current,
    ...(patch.whatsappNotificationsEnabled !== undefined
      ? { whatsappNotificationsEnabled: patch.whatsappNotificationsEnabled }
      : {}),
    ...(patch.whatsappEvents !== undefined
      ? { whatsappEvents: { ...(current.whatsappEvents ?? {}), ...patch.whatsappEvents } }
      : {}),
    ...(patch.whatsappTemplates !== undefined
      ? { whatsappTemplates: { ...(current.whatsappTemplates ?? {}), ...patch.whatsappTemplates } }
      : {}),
  };

  await db
    .update(tenants)
    .set({ tenantSettings: next, updatedAt: new Date() })
    .where(eq(tenants.id, tenantId));

  return next;
}
