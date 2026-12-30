import { round2 } from '../../shared/utils/dateUtils.js';
import type { PaymentJson } from '../../shared/db/schema/paymentOperations.js';
import { authorizeDeliveryCollection } from '../payments/payment.authorization.js';
import { fingerprintPaymentCommand } from '../payments/payment.fingerprint.js';
import { collectionKey, publicReceipt, receiptSnapshot, runKeyedCollection } from '../payments/payment.collectionOperation.js';
import type { Context } from 'hono';
import type { AuthUser } from '../../shared/types/index.js';
import { AppError } from '../../shared/middleware/errorHandler.js';
import { created, ok, paginated } from '../../shared/utils/response.js';
import { invalidateAdminDashboardCache } from '../admin/admin.service.js';
import { buildMeta, parsePagination } from '../../shared/utils/pagination.js';
import {
  recordDeliveryOutcome,
  recordInstantDelivery,
  correctDelivery,
  rescheduleDelivery,
  cancelDelivery,
  prepareDeliveryCollection,
  recordPaymentAgainstDelivery,
  refreshDeliveryCollectionInvoice,
  markMissedDeliveries,
  getCustomerDeliverySummary,
  listUnconfirmedDeliveries,
  confirmUnconfirmedDeliveries,
  isEveningOpen,
  getOperationalDelivery,
  listOperationalDeliveries,
} from './delivery.service.js';
import { assertOperationalActor, DELIVERY_CAPABILITIES } from './delivery.authorization.js';
import type {
  RecordDeliveryOutcomeInput,
  RecordInstantDeliveryInput,
  RescheduleDeliveryInput,
  CancelDeliveryInput,
  DeliveryQuery,
  DeliveryIdParam,
  SessionStateQuery,
} from './delivery.schema.js';
import { toDateOnlyString } from '../../shared/utils/dateUtils.js';
import { istToday } from '../../shared/utils/dateUtils.js';
import type { CustomerDeliverySummaryInput } from './delivery.schema.js';

export const isAdmin = (user: AuthUser) => user.role === 'admin';

export const recordInstantDeliveryController = async (c: Context) => {
  const user = c.get('user') as AuthUser;
  const tenantId = user.tenantId;
  const body = c.get('body') as RecordInstantDeliveryInput;
  const result = await recordInstantDelivery(user.tenantId, body, user);
  await invalidateAdminDashboardCache(tenantId);
  return created(c, result);
};

export const recordDeliveryOutcomeController = async (c: Context) => {
  const user = c.get('user') as AuthUser;
  const body = c.get('body') as RecordDeliveryOutcomeInput;
  const result = await recordDeliveryOutcome(
    user.tenantId,
    {
      customerId: body.customerId,
      type: body.type,
      referenceType: body.referenceType ?? null,
      referenceId: body.referenceId ?? null,
      deliveryDate: body.deliveryDate,
      deliverySlot: body.deliverySlot ?? null,
      status: body.status,
      scheduledQuantity: body.scheduledQuantity,
      actualQuantity: body.actualQuantity,
      pricePerPacket: body.pricePerPacket,
      items: body.items,
      paymentMode: body.paymentMode ?? null,
      reason: body.reason ?? null,
      notes: body.notes ?? null,
      idempotencyKey: body.idempotencyKey ?? null,
      expectedVersion: body.expectedVersion,
      paymentReceived: body.paymentReceived ?? null,
    },
    user,
  );
  void invalidateAdminDashboardCache(user.tenantId).catch(() => undefined);
  return created(c, result);
};

export const correctDeliveryController = async (c: Context) => {
  const user = c.get('user') as AuthUser;
  const params = c.get('params') as DeliveryIdParam;
  const body = c.get('body') as {
    status?: RecordDeliveryOutcomeInput['status'];
    actualQuantity?: number;
    scheduledQuantity?: number;
    pricePerPacket?: number;
    reason?: string | null;
    notes?: string | null;
    expectedVersion: number;
    items?: Parameters<typeof correctDelivery>[2]['items'];
  };
  if (body.expectedVersion == null) {
    return c.json({ success: false, message: 'expectedVersion is required for corrections' }, 422);
  }
  const result = await correctDelivery(
    user.tenantId,
    params.id,
    {
      status: body.status,
      items: body.items,
      requestId: c.get('requestId'),
      actualQuantity: body.actualQuantity,
      scheduledQuantity: body.scheduledQuantity,
      pricePerPacket: body.pricePerPacket,
      reason: body.reason ?? null,
      notes: body.notes ?? null,
    },
    user,
    body.expectedVersion,
  );
  void invalidateAdminDashboardCache(user.tenantId).catch(() => undefined);
  return ok(c, result);
};

export const rescheduleDeliveryController = async (c: Context) => {
  const user = c.get('user') as AuthUser;
  const params = c.get('params') as DeliveryIdParam;
  const body = c.get('body') as RescheduleDeliveryInput;
  const result = await rescheduleDelivery(
    user.tenantId,
    params.id,
    {
      newDeliveryDate: body.newDeliveryDate,
      newDeliverySlot: body.newDeliverySlot ?? null,
      reason: body.reason,
      idempotencyKey: body.idempotencyKey ?? null,
    },
    user,
  );
  return ok(c, result);
};

export const cancelDeliveryController = async (c: Context) => {
  const user = c.get('user') as AuthUser;
  const params = c.get('params') as DeliveryIdParam;
  const body = c.get('body') as CancelDeliveryInput;
  const result = await cancelDelivery(user.tenantId, params.id, body, user);
  void invalidateAdminDashboardCache(user.tenantId).catch(() => undefined);
  return ok(c, result);
};

export const recordPaymentController = async (c: Context) => {
  const user = c.get('user') as AuthUser;
  const params = c.get('params') as DeliveryIdParam;
  const body = c.get('body') as {
    amount: number;
    paymentMethod: string;
    paymentRef?: string | null;
    receivedDate?: string | null;
    description?: string | null;
    notes?: string | null;
  };
  const key = collectionKey(c.req.header('Idempotency-Key'));
  if (key !== undefined) {
    const delivery = await authorizeDeliveryCollection(user.tenantId, params.id, user);
    const command = {
      deliveryId: delivery.id,
      customerId: delivery.customerId,
      amount: round2(body.amount).toFixed(2),
      paymentMethod: body.paymentMethod,
      paymentRef: body.paymentRef ?? null,
      receivedDate: body.receivedDate ?? { default: 'ist-today' },
      description: body.description ?? { default: 'delivery-description' },
      notes: body.notes ?? null,
    };
    const data = await runKeyedCollection({
      tenantId: user.tenantId, actorId: user.id, key, operation: 'delivery.collect',
      resourceType: 'delivery', resourceKey: delivery.id, ...fingerprintPaymentCommand(command),
    }, 200, async tx => {
      const current = await authorizeDeliveryCollection(user.tenantId, delivery.id, user, tx);
      if (current.customerId !== command.customerId) throw new AppError('Delivery customer changed', 409, 'IDEMPOTENCY_KEY_CONFLICT');
      return true;
    }, async tx => {
      const { result, deliveryDate } = await prepareDeliveryCollection(
        user.tenantId, delivery.id, body, user, tx, command.customerId,
      );
      const receipt = result.transaction;
      return {
        data: {
          transaction: receiptSnapshot(receipt), paymentStatus: result.paymentStatus,
          outstanding: result.outstanding, deliveryDate,
        },
        references: { resultTransactionId: receipt.id, resultDeliveryId: delivery.id, resultCustomerId: command.customerId },
        effects: () => refreshDeliveryCollectionInvoice(user.tenantId, command.customerId, receipt.effectiveDate),
      };
    });
    return ok(c, {
      transaction: publicReceipt(data.transaction as Record<string, PaymentJson>, {
        description: body.description ?? `Payment for delivery ${data.deliveryDate}`,
        notes: command.notes,
        paymentRef: command.paymentRef,
      }),
      paymentStatus: data.paymentStatus,
      outstanding: data.outstanding,
    });
  }
  const result = await recordPaymentAgainstDelivery(
    user.tenantId,
    params.id,
    {
      amount: body.amount,
      paymentMethod: body.paymentMethod,
      paymentRef: body.paymentRef ?? null,
      receivedDate: body.receivedDate ?? null,
      description: body.description ?? null,
      notes: body.notes ?? null,
    },
    user,
  );
  return ok(c, result);
};

export const getDeliveryController = async (c: Context) => {
  const user = c.get('user') as AuthUser;
  const params = c.get('params') as DeliveryIdParam;
  const detail = await getOperationalDelivery(user.tenantId, params.id, user);
  if (!detail) throw new AppError('Delivery not found', 404);
  return ok(c, detail);
};

export const listDeliveriesController = async (c: Context) => {
  const user = c.get('user') as AuthUser;
  const query = (c.get('query') ?? {}) as DeliveryQuery;
  const { page, limit, offset } = parsePagination(query);
  const { items, total } = await listOperationalDeliveries(user.tenantId, user, {
    customerId: query.customerId ?? null,
    type: query.type ?? null,
    status: query.status ?? null,
    paymentStatus: query.paymentStatus ?? null,
    date: query.date ?? null,
    fromDate: query.fromDate ?? null,
    toDate: query.toDate ?? null,
    slot: query.slot ?? null,
    search: query.search ?? null,
  }, {
    limit,
    offset,
    sortBy: query.sortBy,
    sortOrder: query.sortOrder,
  });
  return paginated(c, items, buildMeta(total, page, limit));
};

export const customerDeliverySummaryController = async (c: Context) => {
  const user = c.get('user') as AuthUser;
  const query = (c.get('query') ?? {}) as CustomerDeliverySummaryInput & { customerId?: string };
  const customerId = query.customerId ?? user.id;
  const summary = await getCustomerDeliverySummary(user.tenantId, {
    customerId,
    fromDate: query.fromDate ?? null,
    toDate: query.toDate ?? null,
  }, user);
  return ok(c, summary);
};

export const markMissedDeliveriesController = async (c: Context) => {
  const user = c.get('user') as AuthUser;
  if (!isAdmin(user)) return c.json({ success: false, message: 'Forbidden' }, 403);
  const body = (c.get('body') ?? {}) as { beforeDate?: string | null };
  const cutoff = body.beforeDate ?? new Date().toISOString().slice(0, 10);
  const marked = await markMissedDeliveries(user.tenantId, cutoff, user);
  return ok(c, { marked: marked.length, items: marked });
};

export const unconfirmedDeliveriesController = async (c: Context) => {
  const user = c.get('user') as AuthUser;
  const query = (c.get('query') ?? {}) as { days?: number; slot?: 'morning' | 'evening' };
  const result = await listUnconfirmedDeliveries(user.tenantId, {
    days: query.days,
    slot: query.slot,
  }, user);
  return ok(c, result);
};

export const confirmUnconfirmedDeliveriesController = async (c: Context) => {
  const user = c.get('user') as AuthUser;
  const body = (c.get('body') ?? {}) as { days?: number; slot?: 'morning' | 'evening' };
  const result = await confirmUnconfirmedDeliveries(
    user.tenantId,
    { days: body.days, slot: body.slot },
    user,
  );
  return ok(c, result);
};

export const getSessionStateController = async (c: Context) => {
  const user = c.get('user') as AuthUser;
  await assertOperationalActor(user.tenantId, user, DELIVERY_CAPABILITIES.view);
  const query = (c.get('query') ?? {}) as SessionStateQuery;
  const date = query.date ?? toDateOnlyString(istToday());
  const isToday = date === toDateOnlyString(istToday());
  return ok(c, {
    date,
    isToday,
    morningOpen: true,
    eveningOpen: isEveningOpen(date),
    eveningOpensAt: '17:00 IST',
  });
};
