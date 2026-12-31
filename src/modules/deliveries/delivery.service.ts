import { assertCollectionActor, assertFinancialAdministrator, authorizeDeliveryCollection } from '../payments/payment.authorization.js';
import { assertOperationalActor, assertDeliveryAssignment, assertAssignedArea, deliveryAssignmentCondition, DELIVERY_CAPABILITIES } from './delivery.authorization.js';
import { db } from '../../shared/db/client.js';
import { withTransaction } from '../../shared/db/transaction.js';
import { AppError } from '../../shared/middleware/errorHandler.js';
import type { AuthUser, DBOrTx, DrizzleTx } from '../../shared/types/index.js';
import { and, eq, isNull, sql } from 'drizzle-orm';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { env } from '../../shared/config/env.js';
import { userAddresses } from '../../shared/db/schema/users.js';
import { logger } from '../../shared/utils/logger.js';
import { round2, toDateOnlyString, addDays, istToday, istNow } from '../../shared/utils/dateUtils.js';
import {
  advanceToNextDue,
  isSubscriptionDueOnDate,
} from '../subscriptions/subscription.schedule.js';
import { getHolidayDateSet } from '../holidays/holiday.service.js';
import {
  decrementVariantStock,
  incrementVariantStock,
  resolvePrice,
} from '../products/product.service.js';
import { findProductById, findVariantById } from '../products/product.repository.js';
import { transactionService } from '../transactions/transaction.service.js';
import { enqueueInvoiceSync } from '../../shared/jobs/processors/invoiceOutbox.js';
import { checkDeliveryFingerprint, deliveryFingerprint, lockDeliveryKey } from './delivery.idempotency.js';
import { findActiveTransactionByRef } from '../transactions/transaction.repository.js';
import { findActiveSettlementsForDebit } from '../transactions/settlement.repository.js';
import {
  insertDelivery,
  insertDeliveryItems,
  deleteDeliveryItems,
  findDeliveryById,
  findDeliveryByIdempotencyKey,
  findDeliveryByReference,
  lockReferenceRow,
  updateDeliveryOptimistic,
  findDeliveryWithItems,
  linkOrderAttempt,
  findActiveChargeTransactionsForDelivery,
  findActiveCreditTransactionsForDelivery,
  markMissedDeliveries as markMissedDeliveriesRepo,
  aggregateCustomerDeliveries,
  listDeliveries as listDeliveriesRepo,
  type DeliveryListFilters,
  type DeliveryStatus,
  type DeliveryType,
  type DeliveryPaymentMode,
  type DeliveryPaymentStatus,
  type NewDeliveryItem,
} from './delivery.repository.js';
import {
  findOrderById,
  updateOrderRow,
  findOrderItems,
  decrementProductStockRow,
  incrementProductStockRow,
} from '../orders/order.repository.js';
import {
  findSubscriptionById,
  findDeliveryBySubscriptionAndDate,
  updateSubscriptionRow,
  listSubscriptionSlots,
  type SubscriptionRow,
} from '../subscriptions/subscription.repository.js';
import { deliveries, deliveryCorrectionAudits, deliveryOutcomeReplays, transactions, users, type CorrectionSnapshot } from '../../shared/db/schema/index.js';

type Subscription = SubscriptionRow;

const CHARGEABLE: Record<DeliveryStatus, boolean> = {
  delivered: true,
  partial: true,
  extra: true,
  failed: false,
  skipped: false,
  missed: false,
  pending: false,
};

/**
 * Whether an existing delivery outcome had a debit/stock effect that must be
 * reversed before recording a replacement outcome (regardless of whether the
 * new outcome is chargeable or non-chargeable).
 */
export function shouldReverseExistingDelivery(
  existing: { status: string } | null | undefined,
): boolean {
  return Boolean(existing && CHARGEABLE[existing.status as DeliveryStatus]);
}

const num = (v: string | number | null | undefined): number => (v == null ? 0 : Number(v));
const money = (v: number): string => round2(v).toFixed(2);
const deliveryQuantity = (value: number): string => value.toFixed(3);

interface SlotConfig {
  slot: 'morning' | 'evening';
  qty: number;
}

async function loadSlotConfig(tenantId: string, sub: SubscriptionRow, dbOrTx: DBOrTx): Promise<SlotConfig[]> {
  const rows = await listSubscriptionSlots(tenantId, sub.id, dbOrTx);
  if (rows.length > 0) {
    return rows.map((r) => ({ slot: r.deliverySlot as SlotConfig['slot'], qty: num(r.quantityPerDelivery) }));
  }
  return [{ slot: sub.deliverySlot as SlotConfig['slot'], qty: num(sub.quantityPerDelivery) }];
}

function chargeableQty(status: DeliveryStatus, scheduledQty: number, actualQty?: number): number {
  if (!CHARGEABLE[status]) return 0;
  if (status === 'delivered') return scheduledQty;
  if (status === 'partial' || status === 'extra') {
    const qty = actualQty ?? 0;
    if (!(qty > 0)) throw new AppError(`actualQuantity must be positive for ${status} outcomes`, 422);
    return qty;
  }
  return 0;
}

async function findDefaultVariant(
  tenantId: string,
  productId: string,
  dbOrTx: DBOrTx,
): Promise<{ id: string; label: string; unit: string | null } | null> {
  const { productVariants } = await import('../../shared/db/schema/index.js');
  const { and, eq } = await import('drizzle-orm');
  const all = await dbOrTx
    .select()
    .from(productVariants)
    .where(
      and(
        eq(productVariants.tenantId, tenantId),
        eq(productVariants.productId, productId),
        eq(productVariants.isAvailable, true),
      ),
    );
  const def = all.find((v) => v.isDefault);
  if (def) return { id: def.id, label: def.label, unit: def.unit };
  if (all[0]) return { id: all[0].id, label: all[0].label, unit: all[0].unit };
  return null;
}

/** Resolve unit price honoring customer-specific pricing; falls back to product base price. */
async function resolveUnitPrice(
  tenantId: string,
  customerId: string | null,
  productId: string,
  variantId: string | null | undefined,
  dbOrTx: DBOrTx,
): Promise<{ price: number; productName: string; unit: string | null; variantLabel: string | null }> {
  const product = await findProductById(tenantId, productId, dbOrTx);
  if (!product) throw new AppError('Product not found', 404);
  let variantIdResolved = variantId;
  let variantLabel: string | null = null;
  let unit: string | null = product.unit;

  if (variantIdResolved) {
    const variant = await findVariantById(tenantId, variantIdResolved, dbOrTx);
    if (!variant || variant.productId !== productId) {
      throw new AppError('Product variant not found', 404);
    }
    variantLabel = variant.label;
    unit = variant.unit;
  } else {
    const defaultVariant = await findDefaultVariant(tenantId, productId, dbOrTx);
    if (defaultVariant) {
      variantIdResolved = defaultVariant.id;
      variantLabel = defaultVariant.label;
      unit = defaultVariant.unit;
    }
  }

  let price: number;
  if (variantIdResolved) {
    const resolved = await resolvePrice(tenantId, customerId ?? null, variantIdResolved, dbOrTx);
    price = resolved.price;
  } else if (product.basePrice != null) {
    price = Number(product.basePrice);
  } else {
    throw new AppError('Price not available for product', 404);
  }
  return { price, productName: product.name, unit, variantLabel };
}

interface DeliveryOutcomeResult {
  delivery: NonNullable<Awaited<ReturnType<typeof findDeliveryWithItems>>>['delivery'];
  items: NonNullable<Awaited<ReturnType<typeof findDeliveryWithItems>>>['items'];
  transactionId: string | null;
  ledgerChanged: boolean;
}

/**
 * Record (or re-record/correct) a delivery outcome for a specific customer.
 *
 * Canonical transactional entry point for daily subscriptions, one-time orders
 * and instant/rush deliveries. Idempotent via `idempotencyKey`, optimistic
 * locked via `expectedVersion`, and keeps the delivery record, stock, ledger
 * and schedule consistent.
 */
export async function recordDeliveryOutcome(
  tenantId: string,
  input: {
    customerId: string;
    type: DeliveryType;
    referenceType?: 'subscription' | 'order' | null;
    referenceId?: string | null;
    deliveryDate: string;
    deliverySlot?: (typeof deliveries.deliverySlot.enumValues)[number] | null;
    status: DeliveryStatus;
    scheduledQuantity?: number;
    actualQuantity?: number;
    pricePerPacket?: number;
    items?: Array<{
      productId: string;
      variantId?: string | null;
      productName: string;
      variantLabel?: string | null;
      unit?: string | null;
      quantity: number;
      unitPrice: number;
      deliveredQuantity?: number;
      itemStatus?: DeliveryStatus;
      status?: DeliveryStatus;
      failureReason?: string | null;
      failureNotes?: string | null;
    }>;
    paymentMode?: (typeof deliveries.paymentMode.enumValues)[number] | null;
    reason?: string | null;
    notes?: string | null;
    idempotencyKey?: string | null;
    expectedVersion?: number | null;
    paymentReceived?: {
      amount: number;
      paymentMethod?: string;
      paymentRef?: string | null;
    } | null;
  },
  actor: AuthUser,
  tx?: DrizzleTx,
  instantFingerprint?: string,
): Promise<DeliveryOutcomeResult> {
  const fingerprint = instantFingerprint ?? deliveryFingerprint('outcome', input);
  const run = async (t: DrizzleTx): Promise<DeliveryOutcomeResult> => {
    const capability = input.type === 'instant' ? DELIVERY_CAPABILITIES.instant : DELIVERY_CAPABILITIES.fulfill;
    await assertOperationalActor(tenantId, actor, capability, t);
    if (input.paymentReceived) await assertCollectionActor(tenantId, actor, t);
    await lockDeliveryKey(t, tenantId, input.idempotencyKey);
    const actorId = actor.id;
    if (input.referenceType && input.referenceType !== input.type) throw new AppError('Invalid delivery reference type', 422);
    // ---- customer ----
    const customerRows = await t
      .select({ id: users.id, role: users.role, isActive: users.isActive })
      .from(users)
      .where(and(eq(users.id, input.customerId), eq(users.tenantId, tenantId)))
      .limit(1);
    const customer = customerRows[0];
    if (!customer) throw new AppError('Customer not found', 404);
    if (customer.role !== 'customer') throw new AppError('Party is not a customer', 400);
    if (!customer.isActive) throw new AppError('Customer is inactive', 403);

    const chargeable = CHARGEABLE[input.status];
    const scheduledQty = num(input.scheduledQuantity ?? 0);

    // ---- serialize concurrent outcomes for the same reference ----
    // Prevents two simultaneous submissions from both seeing "no existing
    // delivery" and creating duplicate charges/records.
    if (input.referenceId && (input.type === 'subscription' || input.type === 'order')) {
      await lockReferenceRow(tenantId, input.type, input.referenceId, t);
    }

    let scopeSlot = input.deliverySlot ?? null;
    if (input.type === 'subscription' && input.referenceId && !scopeSlot) {
      const subscription = await findSubscriptionById(tenantId, input.referenceId, t);
      if (subscription) {
        const configs = await loadSlotConfig(tenantId, subscription, t);
        if (configs.length === 1) scopeSlot = configs[0].slot;
      }
    }
    if (input.type === 'order' && input.referenceId) {
      const order = await findOrderById(tenantId, input.referenceId, t);
      if (order) {
        if (actor.role !== 'admin' && input.deliverySlot && order.deliverySlot && input.deliverySlot !== order.deliverySlot) {
          throw new AppError('Order delivery slot does not match the assignment', 403);
        }
        scopeSlot = input.deliverySlot ?? order.deliverySlot;
      }
    }
    await assertDeliveryAssignment(tenantId, actor, { ...input, deliverySlot: scopeSlot }, t, true);
    // ---- idempotency ----
    if (input.idempotencyKey) {
      const replay = await findDeliveryByIdempotencyKey(tenantId, input.idempotencyKey, t);
      if (replay) {
        const existing = replay.delivery;
        await assertDeliveryAssignment(tenantId, actor, existing, t, true);
        if (existing.status === 'pending') throw new AppError('Delivery key belongs to a pending delivery creation', 409);
        checkDeliveryFingerprint(replay.fingerprint, fingerprint);
        if (existing.customerId !== input.customerId || existing.type !== input.type ||
            existing.referenceId !== (input.referenceId ?? null) || existing.deliveryDate !== input.deliveryDate ||
            existing.deliverySlot !== (input.deliverySlot ?? null)) {
          throw new AppError('Delivery replay does not match requested resource', 409);
        }
        const found = await findDeliveryWithItems(tenantId, existing.id, t);
        return { delivery: found!.delivery, items: found!.items, transactionId: null, ledgerChanged: false };
      }
    }

    // ---- resolve subscription / order context ----
    let sub: SubscriptionRow | null = null;
    let slotConfig: SlotConfig[] = [];
    let orderId: string | null = null;

    if (input.type === 'subscription') {
      if (!input.referenceId) throw new AppError('referenceId is required for subscription deliveries', 422);
      sub = await findSubscriptionById(tenantId, input.referenceId, t);
      if (!sub) throw new AppError('Subscription not found', 404);
      if (sub.userId !== input.customerId) throw new AppError('Subscription does not belong to this customer', 403);
      slotConfig = await loadSlotConfig(tenantId, sub, t);
      const slot = input.deliverySlot ?? (slotConfig.length === 1 ? slotConfig[0].slot : null);
      const resolvedQty = scheduledQtyFor('subscription', sub, slotConfig, slot);
      if (input.scheduledQuantity == null) input.scheduledQuantity = resolvedQty;
      if (chargeable && sub.status !== 'active') {
        throw new AppError('Only active subscriptions can be billed for a delivery', 409);
      }
      if (sub.status === 'active') {
        const holidays = await getHolidayDateSet(tenantId, t);
        const today = toDateOnlyString(istToday());
        const due = isSubscriptionDueOnDate(sub, input.deliveryDate, holidays);
        if (input.deliveryDate > today && !due) {
          throw new AppError('Subscription is not due for delivery on this date', 409);
        }
      }
    } else if (input.type === 'order') {
      if (!input.referenceId) throw new AppError('referenceId is required for order deliveries', 422);
      const order = await findOrderById(tenantId, input.referenceId, t);
      if (!order) throw new AppError('Order not found', 404);
      if (order.userId !== input.customerId) throw new AppError('Order does not belong to this customer', 403);
      orderId = order.id;
      if (order.orderStatus === 'delivered') {
        throw new AppError('Delivery outcome already recorded', 409, 'DELIVERY_ALREADY_COMPLETED');
      }
      if (order.orderStatus === 'cancelled') throw new AppError('Order is cancelled', 409);
    }

    // ---- existing delivery for same customer + reference + date + slot ----
    const slotForLookup = input.type === 'subscription' ? input.deliverySlot : null;
    const existing = input.referenceId
      ? await findDeliveryByReference(
          tenantId,
          input.type,
          input.referenceId,
          input.deliveryDate,
          slotForLookup ?? undefined,
          t,
        )
      : null;

    if (existing) {
      await assertDeliveryAssignment(tenantId, actor, existing, t, true);
      if (existing.status !== 'pending') {
        throw new AppError('Delivery outcome already recorded', 409, 'DELIVERY_ALREADY_COMPLETED');
      }
    }
    if (input.type === 'subscription' && input.referenceId && scopeSlot) {
      const legacy = await findDeliveryBySubscriptionAndDate(tenantId, input.referenceId, input.deliveryDate, scopeSlot, t);
      if (legacy && legacy.status !== 'pending') {
        throw new AppError('Delivery outcome already recorded', 409, 'DELIVERY_ALREADY_COMPLETED');
      }
    }
    // A pending delivery may already have an advance attached. A changed
    // receipt requires financial administration before writing the outcome.
    const [priorPayment] = existing && chargeable && input.paymentReceived
      ? await findActiveCreditTransactionsForDelivery(tenantId, 'delivery', existing.id, t)
      : [];
    if (priorPayment && input.paymentReceived && (
      round2(Number(priorPayment.amount)) !== round2(num(input.paymentReceived.amount)) ||
      priorPayment.paymentMethod !== (input.paymentReceived.paymentMethod ?? 'cash')
    )) {
      await assertFinancialAdministrator(tenantId, actor, t);
    }
    // ---- items & price ----
    let rows: Array<{
      productId: string;
      variantId: string | null;
      productName: string;
      variantLabel: string | null;
      unit: string | null;
      quantity: number;
      unitPrice: number;
      amount: number;
      deliveredQuantity?: number | null;
      itemStatus?: DeliveryStatus;
      failureReason?: string | null;
      failureNotes?: string | null;
    }> = [];
    let resolvedPrice = num(input.pricePerPacket ?? 0);

    if (input.items && input.items.length > 0) {
      for (const it of input.items) {
        const resolved = await resolveUnitPrice(tenantId, input.customerId, it.productId, it.variantId ?? null, t);
        const unitPrice = it.unitPrice > 0 ? it.unitPrice : resolved.price;
        const qty = num(it.quantity);
        const itemDeliveredQty = it.deliveredQuantity !== undefined
          ? num(it.deliveredQuantity)
          : (input.status === 'delivered' ? qty : 0);
        const itemStatus = it.itemStatus ?? it.status ?? input.status;
        const itemFailureReason = it.failureReason ?? (itemStatus === 'failed' ? input.reason ?? null : null);
        const itemAmount = round2(unitPrice * (chargeable ? itemDeliveredQty : 0));

        rows.push({
          productId: it.productId,
          variantId: it.variantId ?? null,
          productName: it.productName ?? resolved.productName,
          variantLabel: it.variantLabel ?? resolved.variantLabel ?? null,
          unit: it.unit ?? resolved.unit ?? null,
          quantity: qty,
          unitPrice,
          amount: itemAmount,
          deliveredQuantity: itemDeliveredQty,
          itemStatus,
          failureReason: itemFailureReason,
          failureNotes: it.failureNotes ?? null,
        });
        if (resolvedPrice === 0) resolvedPrice = unitPrice;
      }
    } else if (input.type === 'subscription' && sub) {
      const variantId = sub.variantId ?? undefined;
      const resolved = await resolveUnitPrice(tenantId, input.customerId, sub.productId, variantId, t);
      // Prioritize customPrice/pricePerPacket locked at subscription creation over current catalog price
      const subPrice = sub.pricePerPacket != null && Number(sub.pricePerPacket) > 0
        ? Number(sub.pricePerPacket)
        : resolved.price;
      if (resolvedPrice === 0) resolvedPrice = subPrice;
      const qty = num(input.scheduledQuantity ?? scheduledQty);
      rows.push({
        productId: sub.productId,
        variantId: variantId ?? null,
        productName: resolved.productName,
        variantLabel: resolved.variantLabel ?? null,
        unit: resolved.unit ?? null,
        quantity: qty,
        unitPrice: subPrice,
        amount: round2(subPrice * qty),
      });
    } else if (input.type === 'order' && orderId) {
      const items = await findOrderItems(orderId, t);
      for (const it of items) {
        const resolved = await resolveUnitPrice(tenantId, input.customerId, it.productId ?? '', it.variantId ?? null, t);
        const qty = num(it.quantity);
        // Prioritize unitPrice agreed at order creation over current catalog price
        const itemPrice = it.unitPrice != null && Number(it.unitPrice) > 0
          ? Number(it.unitPrice)
          : resolved.price;
        rows.push({
          productId: it.productId ?? '',
          variantId: it.variantId ?? null,
          productName: it.productName,
          variantLabel: it.variantLabel ?? null,
          unit: it.unit ?? resolved.unit ?? null,
          quantity: qty,
          unitPrice: itemPrice,
          amount: round2(itemPrice * qty),
        });
        if (resolvedPrice === 0) resolvedPrice = itemPrice;
      }
    }

    if (input.pricePerPacket == null) input.pricePerPacket = resolvedPrice;
    let finalQty = 0;
    let finalAmount = 0;
    if (input.items && input.items.length > 0) {
      // Caller supplied per-item outcomes: charge the sum of delivered lines.
      finalQty = rows.reduce((acc, r) => acc + (r.deliveredQuantity ?? (input.status === 'delivered' ? r.quantity : 0)), 0);
      finalAmount = round2(rows.reduce((acc, r) => acc + r.amount, 0));
    } else if (input.type === 'order' && rows.length > 0) {
      // Order lines were resolved from the order itself. Charge for what was
      // actually delivered instead of zero (scheduledQuantity is not set for
      // order deliveries). Partial/extra multi-item orders require explicit
      // per-item outcomes so line quantities cannot silently fall back to ordered qty.
      if (rows.length > 1 && (input.status === 'partial' || input.status === 'extra')) {
        throw new AppError(
          'Supply per-item deliveredQuantity for partial or extra multi-item order deliveries',
          422,
        );
      }
      const orderedQty = rows.reduce((acc, r) => acc + r.quantity, 0);
      finalQty = chargeableQty(input.status, num(input.scheduledQuantity ?? orderedQty), input.actualQuantity);
      const orderedAmount = round2(rows.reduce((acc, r) => acc + r.amount, 0));
      finalAmount = orderedQty > 0 ? round2((orderedAmount * finalQty) / orderedQty) : 0;
      if (rows.length > 1) {
        for (const r of rows) {
          r.deliveredQuantity = input.status === 'delivered' ? r.quantity : 0;
          if (!chargeable) r.amount = 0;
        }
      }
    } else {
      finalQty = chargeableQty(input.status, num(input.scheduledQuantity ?? scheduledQty), input.actualQuantity);
      finalAmount = round2(finalQty * resolvedPrice);
    }
    if (rows.length === 1 && (!input.items || input.items.length === 0)) {
      // Keep the single stored item line consistent with the ledger for partials.
      rows[0].amount = finalAmount;
      rows[0].deliveredQuantity = finalQty;
    }
    if (input.scheduledQuantity == null) {
      input.scheduledQuantity =
        input.type === 'instant' && rows.length === 1
          ? rows[0].quantity
          : (finalQty || scheduledQty);
    }

    // ---- re-record: reverse old ledger + stock ----
    let previousTxnId: string | null = null;
    let ledgerChanged = false;
    if (existing && shouldReverseExistingDelivery(existing)) {
      const linked = await findActiveTransactionByRef(tenantId, 'delivery', existing.id, t, 'debit');
      if (linked) {
        await transactionService.voidTransaction(linked.id, tenantId, 'Delivery outcome re-recorded', actorId, t);
        previousTxnId = linked.id;
        ledgerChanged = true;
      }
      const previous = await findDeliveryWithItems(tenantId, existing.id, t);
      await restoreStockForExistingDelivery(
        tenantId,
        existing,
        previous?.items ?? [],
        sub,
        t,
      );
    }

    // ---- insert / update delivery record ----
    let delivery: any;
    if (existing) {
      const updated = await updateDeliveryOptimistic(
        tenantId,
        existing.id,
        {
          status: input.status,
          scheduledQuantity: deliveryQuantity(num(input.scheduledQuantity ?? 0)),
          actualQuantity: finalQty > 0 ? deliveryQuantity(finalQty) : '0',
          pricePerPacket: money(resolvedPrice),
          totalAmount: money(finalAmount),
          paymentMode: input.paymentMode ?? null,
          paymentStatus: chargeable ? (existing.paymentStatus as any) : 'pending',
          reason: input.reason ?? null,
          notes: input.notes ?? null,
          handledById: actorId,
          attemptedAt: new Date(`${input.deliveryDate}T00:00:00`),
          deliveredAt: chargeable ? new Date() : null,
        },
        num(existing.version),
        t,
      );
      if (!updated) throw new AppError('Delivery record was concurrently modified', 409);
      delivery = updated;
    } else {
      const created = await insertDelivery(
        {
          tenantId,
          customerId: input.customerId,
          type: input.type,
          referenceType: input.referenceType ?? null,
          referenceId: input.referenceId ?? null,
          deliveryDate: input.deliveryDate,
          deliverySlot: input.deliverySlot ?? null,
          status: input.status,
          scheduledQuantity: deliveryQuantity(num(input.scheduledQuantity ?? 0)),
          actualQuantity: finalQty > 0 ? deliveryQuantity(finalQty) : '0',
          pricePerPacket: money(resolvedPrice),
          totalAmount: money(finalAmount),
          paymentMode: input.paymentMode ?? null,
          paymentStatus: chargeable ? 'pending' : 'pending',
          reason: input.reason ?? null,
          notes: input.notes ?? null,
          handledById: actorId,
          idempotencyKey: input.idempotencyKey ?? null,
          attemptedAt: new Date(`${input.deliveryDate}T00:00:00`),
          deliveredAt: chargeable ? new Date() : null,
        },
        t,
      );
      delivery = created;
    }
    if (input.idempotencyKey) await t.insert(deliveryOutcomeReplays).values({
      tenantId, deliveryId: delivery.id, key: input.idempotencyKey, fingerprint,
    });

    const deliveryItemsRows = rows.map((r) => ({
      productId: r.productId,
      variantId: r.variantId,
      productName: r.productName,
      variantLabel: r.variantLabel,
      unit: r.unit,
      quantity: String(r.quantity),
      unitPrice: money(r.unitPrice),
      amount: money(r.amount),
      deliveredQuantity: r.deliveredQuantity !== undefined && r.deliveredQuantity !== null ? String(r.deliveredQuantity) : null,
      itemStatus: r.itemStatus ?? (input.status as any),
      failureReason: r.failureReason ?? null,
      failureNotes: r.failureNotes ?? null,
    }));
    if (existing) {
      await deleteDeliveryItems(delivery.id, t);
    }
    if (deliveryItemsRows.length > 0) await insertDeliveryItems(delivery.id, deliveryItemsRows, t);

    // ---- financial: debit customer ----
    let transactionId: string | null = null;
    if (chargeable) {
      if (finalAmount > 0) {
        const txn = await transactionService.createTransaction(
          {
            tenantId,
            partyType: 'customer',
            partyId: input.customerId,
            txnType: 'delivery',
            entryType: 'debit',
            amount: finalAmount,
            effectiveDate: input.deliveryDate,
            referenceType: 'delivery',
            referenceId: delivery.id,
            paymentMethod: null,
            description: `${input.type} delivery ${input.deliveryDate}`,
            notes: input.notes ?? null,
            createdById: actorId,
            items: deliveryItemsRows.map((r, i) => {
              if (r.deliveredQuantity == null) {
                throw new AppError('Delivered quantity is required for chargeable delivery items', 422);
              }
              return {
                description: r.productName,
                productId: r.productId ?? undefined,
                productName: r.productName,
                variantLabel: r.variantLabel ?? undefined,
                quantity: num(r.deliveredQuantity),
                unit: r.unit ?? undefined,
                rate: num(r.unitPrice),
                amount: num(r.amount),
                referenceType: 'delivery',
                referenceId: delivery.id,
                sortOrder: i,
              };
            }),
          },
          t,
        );
        transactionId = txn.id;
        if (previousTxnId) {
          await t
            .update(transactions)
            .set({ correctsTxnId: previousTxnId, updatedAt: new Date() })
            .where(and(eq(transactions.id, txn.id), eq(transactions.tenantId, tenantId)));
        }
        ledgerChanged = true;
      }

      // ---- stock ----
      // Order stock is reserved at order placement, so it must not be taken
      // again here. Ad-hoc items and subscription deliveries decrement now.
      if (input.type !== 'order') {
        if (input.items && input.items.length > 0 && rows.length > 0) {
          for (const r of rows) {
            await decrementItemStock(
              tenantId,
              { productId: r.productId, variantId: r.variantId },
              num(r.deliveredQuantity),
              t,
            );
          }
        } else if (input.type === 'subscription') {
          await decrementStock(tenantId, sub?.variantId ?? null, sub?.productId ?? null, finalQty, t);
        }
      }

      // ---- order completion ----
      if (input.type === 'order' && orderId) {
        const order = await findOrderById(tenantId, orderId, t);
        if (order && order.orderStatus !== 'delivered') {
          await updateOrderRow(tenantId, orderId, { orderStatus: 'delivered', deliveredAt: new Date() }, t);
          await linkOrderAttempt(orderId, input.deliveryDate, 'delivered', input.reason ?? null, actorId, t);
        }
      }

      // ---- subscription schedule advancement ----
      // Only advance the subscription's nextDeliveryDate if ALL scheduled slots for this
      // subscription on this date have been handled (delivered, partial, failed, skipped, etc.)
      if (input.type === 'subscription' && sub && input.deliveryDate) {
        const today = toDateOnlyString(istToday());
        if (input.deliveryDate >= today) {
          let canAdvance = true;
          if (slotConfig.length > 1) {
            const currentSlot = input.deliverySlot ?? (slotConfig.length === 1 ? slotConfig[0].slot : null);
            const otherSlots = slotConfig.filter((sc) => sc.slot !== currentSlot);
            for (const osc of otherSlots) {
              const otherDel = await findDeliveryByReference(tenantId, 'subscription', sub.id, input.deliveryDate, osc.slot, t);
              // In multi-slot subscriptions, the date schedule can advance ONLY when all slots
              // have been handled. If the other slot's delivery hasn't been created yet or is still
              // pending, do not advance the date.
              if (!otherDel || otherDel.status === 'pending') {
                canAdvance = false;
                break;
              }
            }
          }
          if (canAdvance) {
            const holidays = await getHolidayDateSet(tenantId, t);
            const next = toDateOnlyString(advanceToNextDue(sub, addDays(input.deliveryDate, 1), holidays));
            await updateSubscriptionRow(tenantId, sub.id, { nextDeliveryDate: next }, t);
          }
        }
      }
      // ---- delivery-time payment & targeted settlement ----
      if (input.paymentReceived && input.paymentReceived.amount > 0) {
        const payAmount = round2(num(input.paymentReceived.amount));
        let paymentTxn: typeof priorPayment | undefined = priorPayment;
        if (priorPayment && (
          round2(Number(priorPayment.amount)) !== payAmount ||
          priorPayment.paymentMethod !== (input.paymentReceived.paymentMethod ?? 'cash')
        )) {
          await transactionService.voidTransaction(
            priorPayment.id,
            tenantId,
            'Delivery payment modified upon re-recording',
            actorId,
            t,
          );
          paymentTxn = undefined;
        }

        if (!paymentTxn) {
          paymentTxn = await transactionService.createTransaction(
            {
              tenantId,
              partyType: 'customer',
              partyId: input.customerId,
              txnType: 'payment',
              entryType: 'credit',
              amount: payAmount,
              effectiveDate: input.deliveryDate,
              referenceType: 'delivery',
              referenceId: delivery.id,
              paymentMethod: (input.paymentReceived.paymentMethod ?? 'cash') as any,
              paymentRef: input.paymentReceived.paymentRef ?? null,
              receivedDate: input.deliveryDate,
              description: `Payment for delivery ${input.deliveryDate}`,
              createdById: actorId,
            },
            t,
          );
        }

        if (transactionId && finalAmount > 0) {
          const { settlementService } = await import('../transactions/settlement.service.js');
          await settlementService.allocateTargeted(tenantId, paymentTxn.id, transactionId, Math.min(payAmount, finalAmount), t);
        }

        const initialStatus = finalAmount > 0
          ? (payAmount >= finalAmount ? 'paid' : 'partially_paid')
          : 'paid';
        await updateDeliveryOptimistic(
          tenantId,
          delivery.id,
          { paymentStatus: initialStatus, updatedAt: new Date() },
          num(delivery.version),
          t,
        );
      } else if (existing && transactionId && finalAmount > 0) {
        // If no new payment was received in the payload, but an existing active payment is already attached to this delivery,
        // target the existing payment to the new debit transaction.
        const existingPayments = await findActiveCreditTransactionsForDelivery(
          tenantId,
          'delivery',
          delivery.id,
          t,
        );
        if (existingPayments.length > 0) {
          const prevPay = existingPayments[0];
          const payAmount = round2(Number(prevPay.amount));
          const { settlementService } = await import('../transactions/settlement.service.js');
          await settlementService.allocateTargeted(tenantId, prevPay.id, transactionId, Math.min(payAmount, finalAmount), t);
          const initialStatus = payAmount >= finalAmount ? 'paid' : 'partially_paid';
          await updateDeliveryOptimistic(
            tenantId,
            delivery.id,
            { paymentStatus: initialStatus, updatedAt: new Date() },
            num(delivery.version),
            t,
          );
        }
      }
    }

    const found = await findDeliveryWithItems(tenantId, delivery.id, t);
    return { delivery: found!.delivery, items: found!.items, transactionId, ledgerChanged };
  };

  return tx ? await run(tx) : await withTransaction(run);
}

/** Correct a previously recorded delivery with a full audit trail. */
export async function correctDelivery(
  tenantId: string,
  deliveryId: string,
  input: {
    items?: Array<{ productId: string; variantId?: string; quantity: number; deliveredQuantity?: number }>;
    status?: DeliveryStatus;
    actualQuantity?: number;
    scheduledQuantity?: number;
    pricePerPacket?: number;
    reason?: string | null;
    notes?: string | null;
    requestId?: string;
  },
  actor: AuthUser,
  expectedVersion: number,
  tx?: DrizzleTx,
) {
  const run = async (t: DrizzleTx) => {
    await assertOperationalActor(tenantId, actor, DELIVERY_CAPABILITIES.correct, t);
    const actorId = actor.id;
    const initial = await findDeliveryById(tenantId, deliveryId, t);
    if (!initial) throw new AppError('Delivery not found', 404);
    if (initial.referenceId && (initial.type === 'subscription' || initial.type === 'order')) {
      await lockReferenceRow(tenantId, initial.type, initial.referenceId, t);
    }
    await t.select({ id: deliveries.id }).from(deliveries)
      .where(and(eq(deliveries.tenantId, tenantId), eq(deliveries.id, deliveryId))).for('update');
    const existing = await findDeliveryById(tenantId, deliveryId, t);
    if (!existing) throw new AppError('Delivery not found', 404);
    await assertDeliveryAssignment(tenantId, actor, existing, t, true);
    if (num(existing.version) !== expectedVersion) {
      throw new AppError('Delivery record version mismatch — concurrent modification', 409);
    }

    if (existing.status === 'pending') {
      throw new AppError('Record a delivery outcome before correcting it', 409);
    }
    const oldChargeable = CHARGEABLE[existing.status as DeliveryStatus];
    const existingFull = await findDeliveryWithItems(tenantId, deliveryId, t);
    const existingItems = (existingFull?.items ?? []) as StoredDeliveryItem[];
    const newStatus = input.status ?? (existing.status as DeliveryStatus);
    if (!existingItems.length && (oldChargeable || CHARGEABLE[newStatus])) {
      throw new AppError('Delivery has no historical item records. Reconcile its inventory and charge before correcting it.', 409);
    }
    if (newStatus === 'pending') throw new AppError('A correction cannot reopen a delivery as pending', 409);
    const price = input.pricePerPacket ?? num(existing.pricePerPacket);
    let scheduled = num(input.scheduledQuantity ?? existing.scheduledQuantity);
    let qty: number;
    let amount: number;
    const singleItem = existingFull?.items.length === 1 ? existingFull.items[0] : undefined;
    const correctedItems: Parameters<typeof insertDeliveryItems>[1] = [];
    if (input.items !== undefined) {
      if (!input.items.length || input.pricePerPacket != null || input.actualQuantity != null || input.scheduledQuantity != null) {
        throw new AppError('Supply a nonempty item list without aggregate quantity or price overrides', 422);
      }
      for (const item of input.items) {
        const delivered = item.deliveredQuantity ?? (newStatus === 'delivered' ? item.quantity : 0);
        if (!Number.isFinite(item.quantity) || item.quantity <= 0 || !Number.isFinite(delivered) || delivered < 0 || (!CHARGEABLE[newStatus] && delivered > 0)) {
          throw new AppError('Invalid corrected item quantities', 422);
        }
        const variantId = item.variantId ?? null;
        const product = await findProductById(tenantId, item.productId, t);
        const variant = variantId ? await findVariantById(tenantId, variantId, t) : null;
        if (!product?.isAvailable || (variantId && (!variant?.isAvailable || variant.productId !== item.productId))) {
          throw new AppError('Corrected item is unavailable', 422);
        }
        const previous = existingFull?.items.find(row => row.productId === item.productId && row.variantId === variantId);
        const resolved = await resolveUnitPrice(tenantId, existing.customerId, item.productId, variantId, t);
        const unitPrice = previous ? num(previous.unitPrice) : resolved.price;
        const scheduledLine = deliveryQuantity(item.quantity);
        const deliveredLine = deliveryQuantity(delivered);
        if (num(scheduledLine) <= 0) throw new AppError('Corrected quantity is below delivery precision', 422);
        correctedItems.push({
          productId: item.productId, variantId,
          productName: previous?.productName ?? resolved.productName,
          variantLabel: previous?.variantLabel ?? resolved.variantLabel,
          unit: previous?.unit ?? resolved.unit,
          quantity: scheduledLine, deliveredQuantity: deliveredLine,
          unitPrice: money(unitPrice), amount: money(num(deliveredLine) * num(money(unitPrice))),
          itemStatus: delivered === 0 && CHARGEABLE[newStatus] ? 'failed' : newStatus,
        });
      }
      scheduled = num(deliveryQuantity(correctedItems.reduce((sum, item) => sum + num(item.quantity), 0)));
      qty = num(deliveryQuantity(correctedItems.reduce((sum, item) => sum + num(item.deliveredQuantity), 0)));
      amount = round2(correctedItems.reduce((sum, item) => sum + num(item.amount), 0));
      if (CHARGEABLE[newStatus] && qty <= 0) throw new AppError('Corrected delivery must contain a delivered quantity', 422);
    } else {
      if (existingItems.length > 1) throw new AppError('Supply corrected items for a multi-item delivery', 422);
      if (existing.type === 'instant' && singleItem) {
        const authoritativeScheduled = num(deliveryQuantity(num(singleItem.quantity)));
        if (
          input.scheduledQuantity != null &&
          Math.abs(num(deliveryQuantity(input.scheduledQuantity)) - authoritativeScheduled) > 0.0001
        ) {
          throw new AppError(
            'scheduledQuantity conflicts with the persisted delivery item quantity',
            422,
          );
        }
        scheduled = authoritativeScheduled;
      } else {
        scheduled = num(deliveryQuantity(scheduled));
      }
      qty = num(deliveryQuantity(chargeableQty(newStatus, scheduled, input.actualQuantity ?? num(existing.actualQuantity))));
      amount = round2(qty * num(money(price)));
      if (singleItem) correctedItems.push({
        productId: singleItem.productId, variantId: singleItem.variantId,
        productName: singleItem.productName, variantLabel: singleItem.variantLabel, unit: singleItem.unit,
        quantity: deliveryQuantity(scheduled), deliveredQuantity: deliveryQuantity(qty), unitPrice: money(price),
        amount: money(amount), itemStatus: newStatus,
      });
    }
    if (existing.type === 'order' && correctedItems.length) {
      if (!existing.referenceId) throw new AppError('Order reservation could not be identified', 409);
      const reserved = new Map<string, number>();
      const itemKey = (item: { productId?: string | null; variantId?: string | null }) =>
        JSON.stringify([item.productId ?? null, item.variantId ?? null]);
      for (const item of await findOrderItems(existing.referenceId, t)) {
        const key = itemKey(item);
        reserved.set(key, (reserved.get(key) ?? 0) + Math.round(num(item.quantity) * 1000));
      }
      for (const item of correctedItems) {
        const key = itemKey(item);
        const remaining = reserved.get(key);
        const quantity = Math.round(num(item.quantity) * 1000);
        if (remaining == null || remaining < quantity || Math.round(num(item.deliveredQuantity) * 1000) > quantity) {
          throw new AppError('Correction exceeds the order reservation. Use the order workflow to change ordered items.', 409);
        }
        reserved.set(key, remaining - quantity);
      }
      if ([...reserved.values()].some(quantity => quantity !== 0)) {
        throw new AppError('Correction changes the order reservation. Keep ordered items and record their delivered quantities.', 409);
      }
    }
    let previousTxnId: string | undefined;
    let previousSettlements: Awaited<ReturnType<typeof findActiveSettlementsForDebit>> = [];
    if (oldChargeable) {
      const linked = await findActiveTransactionByRef(tenantId, 'delivery', deliveryId, t, 'debit');
      if (linked) {
        // Freeze the debit before reading allocations. The settlement writer
        // also locks the debit before attaching a payment.
        await t.select({ id: transactions.id }).from(transactions)
          .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, linked.id))).for('update');
        previousSettlements = (await findActiveSettlementsForDebit(tenantId, linked.id, t)).sort(
          (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
        );
        await transactionService.voidTransaction(linked.id, tenantId, input.reason?.trim() || 'Delivery corrected', actorId, t, 'correction');
        previousTxnId = linked.id;
      } else if (num(existing.totalAmount) > 0) {
        throw new AppError('Original delivery debit could not be identified', 409);
      }
      if (existing.type !== 'order') {
        for (const item of existingItems) {
          if (item.deliveredQuantity == null) throw new AppError('Historical delivered quantity is missing', 409);
          const delivered = num(item.deliveredQuantity);
          if (delivered <= 0) continue;
          if (item.variantId) {
            await incrementVariantStock(tenantId, item.variantId, delivered, t);
          } else if (!item.productId || (await incrementProductStockRow(tenantId, item.productId, delivered, t)).length === 0) {
            throw new AppError('Historical stock could not be restored', 409);
          }
        }
      }
    }

    const updated = await updateDeliveryOptimistic(
      tenantId,
      deliveryId,
      {
        status: newStatus,
        scheduledQuantity: deliveryQuantity(scheduled),
        actualQuantity: deliveryQuantity(qty),
        pricePerPacket: money(price),
        totalAmount: money(amount),
        reason: input.reason ?? existing.reason ?? null,
        notes: input.notes ?? existing.notes ?? null,
        handledById: actorId,
        deliveredAt: CHARGEABLE[newStatus] ? new Date() : null,
      },
      expectedVersion,
      t,
    );
    if (!updated) throw new AppError('Delivery not found', 404);

    if (correctedItems.length) {
      await deleteDeliveryItems(deliveryId, t);
      await insertDeliveryItems(deliveryId, correctedItems, t);
    }

    let transactionId: string | null = null;
    if (CHARGEABLE[newStatus]) {
      if (amount > 0) {
        const txn = await transactionService.createTransaction(
          {
            tenantId,
            partyType: 'customer',
            partyId: existing.customerId,
            txnType: 'delivery',
            entryType: 'debit',
            amount,
            effectiveDate: existing.deliveryDate,
            referenceType: 'delivery',
            referenceId: deliveryId,
            description: `Corrected delivery ${existing.deliveryDate}`,
            notes: input.notes ?? null,
            createdById: actorId,
            items: correctedItems.map((correctedItem, index) => ({
              description: correctedItem.productName,
              productId: correctedItem.productId ?? undefined,
              productName: correctedItem.productName,
              variantLabel: correctedItem.variantLabel ?? undefined,
              quantity: num(correctedItem.deliveredQuantity),
              unit: correctedItem.unit ?? undefined,
              rate: num(correctedItem.unitPrice),
              amount: num(correctedItem.amount),
              referenceType: 'delivery',
              referenceId: deliveryId,
              sortOrder: index,
            })),
          },
          t,
        );
        transactionId = txn.id;
        if (previousTxnId) {
          await t.update(transactions).set({ correctsTxnId: previousTxnId, updatedAt: new Date() })
            .where(and(eq(transactions.tenantId, tenantId), eq(transactions.id, txn.id)));
        }
      }
      if (existing.type !== 'order' && correctedItems.length) {
        for (const item of correctedItems) {
          const delivered = num(item.deliveredQuantity);
          if (delivered <= 0) continue;
          if (item.variantId) {
            await decrementVariantStock(tenantId, item.variantId, delivered, t);
          } else if (item.productId) {
            const updated = await decrementProductStockRow(tenantId, item.productId, delivered, t);
            if (updated.length === 0) throw new AppError('Insufficient stock for corrected delivery', 409);
          } else {
            throw new AppError('Corrected delivery item has no stock reference', 422);
          }
        }
      }
    }

    if (previousTxnId) {
      let settled = 0;
      if (transactionId && previousSettlements.length) {
        const { settlementService } = await import('../transactions/settlement.service.js');
        for (const allocation of previousSettlements) {
          const remaining = round2(amount - settled);
          if (remaining <= 0) break;
          // Only reapply previously allocated value. Any excess stays unapplied
          // on the existing credit, as with other targeted settlements.
          const result = await settlementService.allocateTargeted(
            tenantId, allocation.settlementTxnId, transactionId, Math.min(remaining, num(allocation.amount)), t,
            'Reallocated from corrected delivery',
          );
          settled = round2(settled + result.totalAllocated);
        }
      }
      const paymentStatus = !CHARGEABLE[newStatus] ? 'failed'
        : settled <= 0 ? 'pending' : settled >= amount ? 'paid' : 'partially_paid';
      await t.update(deliveries).set({ paymentStatus }).where(and(eq(deliveries.tenantId, tenantId), eq(deliveries.id, deliveryId)));
    }
    const found = await findDeliveryWithItems(tenantId, deliveryId, t);
    if (!found || !existingFull) throw new AppError('Delivery not found', 404);
    const outboxEventId = previousTxnId || transactionId ? await enqueueInvoiceSync(t, {
      kind: 'delivery_correction', tenantId, deliveryId, customerId: existing.customerId,
      originalDebitId: previousTxnId, replacementDebitId: transactionId, effectiveDate: existing.deliveryDate,
    }) : null;
    const snapshot = ({ delivery, items }: typeof found): CorrectionSnapshot => ({
      status: delivery.status, totalAmount: delivery.totalAmount,
      scheduledQuantity: delivery.scheduledQuantity, actualQuantity: delivery.actualQuantity,
      items: items.map(({ productId, variantId, quantity, deliveredQuantity, unitPrice, amount, itemStatus }) =>
        ({ productId, variantId, quantity, deliveredQuantity, unitPrice, amount, itemStatus })),
    });
    await t.insert(deliveryCorrectionAudits).values({
      tenantId, deliveryId, actorId, actorRole: actor.role,
      previousVersion: existing.version, newVersion: found.delivery.version,
      reason: input.reason, requestId: input.requestId, before: snapshot(existingFull), after: snapshot(found),
      originalDebitId: previousTxnId, replacementDebitId: transactionId, outboxEventId,
    });
    return { delivery: found!.delivery, items: found!.items, transactionId };
  };
  return tx ? await run(tx) : await withTransaction(run);
}

export async function listDeliveryCorrections(tenantId: string, deliveryId: string, actor: AuthUser) {
  if (actor.role !== 'admin') throw new AppError('Forbidden', 403);
  return withTransaction(async tx => {
    await assertOperationalActor(tenantId, actor, DELIVERY_CAPABILITIES.correct, tx);
    if (!await findDeliveryById(tenantId, deliveryId, tx)) throw new AppError('Delivery not found', 404);
    return tx.select().from(deliveryCorrectionAudits).where(and(
      eq(deliveryCorrectionAudits.tenantId, tenantId), eq(deliveryCorrectionAudits.deliveryId, deliveryId),
    )).orderBy(sql`${deliveryCorrectionAudits.newVersion} desc`).limit(100);
  });
}

/** Reschedule a delivery to a new date/slot (original kept as history). */
export async function rescheduleDelivery(
  tenantId: string,
  deliveryId: string,
  input: {
    newDeliveryDate: string;
    newDeliverySlot?: (typeof deliveries.deliverySlot.enumValues)[number] | null;
    reason: string;
    idempotencyKey?: string | null;
  },
  actor: AuthUser,
  tx?: DrizzleTx,
) {
  const run = async (t: DrizzleTx) => {
    await assertOperationalActor(tenantId, actor, DELIVERY_CAPABILITIES.reschedule, t);
    const fingerprint = deliveryFingerprint('reschedule', { deliveryId, ...input });
    await lockDeliveryKey(t, tenantId, input.idempotencyKey);
    const actorId = actor.id;
    const initial = await findDeliveryById(tenantId, deliveryId, t);
    if (!initial) throw new AppError('Delivery not found', 404);
    if (initial.referenceId && (initial.type === 'subscription' || initial.type === 'order')) {
      await lockReferenceRow(tenantId, initial.type, initial.referenceId, t);
    }
    await t.select({ id: deliveries.id }).from(deliveries)
      .where(and(eq(deliveries.tenantId, tenantId), eq(deliveries.id, deliveryId))).for('update');
    const existing = await findDeliveryById(tenantId, deliveryId, t);
    if (!existing) throw new AppError('Delivery not found', 404);
    await assertDeliveryAssignment(tenantId, actor, existing, t, true);
    if (CHARGEABLE[existing.status as DeliveryStatus]) {
      throw new AppError('Cannot reschedule an already delivered/chargeable delivery', 409);
    }
    await assertDeliveryAssignment(tenantId, actor, { ...existing, deliveryDate: input.newDeliveryDate, deliverySlot: input.newDeliverySlot ?? null }, t, true);
    if (input.idempotencyKey) {
      const replay = await findDeliveryByIdempotencyKey(tenantId, input.idempotencyKey, t);
      if (replay) {
        const dup = replay.delivery;
        await assertDeliveryAssignment(tenantId, actor, dup, t);
        checkDeliveryFingerprint(replay.fingerprint, fingerprint);
        if (dup.rescheduledFromId !== deliveryId) throw new AppError('Delivery replay does not match requested resource', 409);
        const f = await findDeliveryWithItems(tenantId, dup.id, t);
        return { delivery: f!.delivery, items: f!.items, rescheduled: false };
      }
    }
    const created = await insertDelivery(
      {
        tenantId,
        customerId: existing.customerId,
        type: existing.type,
        referenceType: existing.referenceType ?? undefined,
        referenceId: existing.referenceId ?? undefined,
        deliveryDate: input.newDeliveryDate,
        deliverySlot: input.newDeliverySlot ?? null,
        status: 'pending',
        scheduledQuantity: existing.scheduledQuantity,
        actualQuantity: null,
        pricePerPacket: existing.pricePerPacket,
        totalAmount: '0',
        paymentMode: existing.paymentMode ?? null,
        paymentStatus: 'pending',
        reason: input.reason,
        notes: `Rescheduled from ${existing.deliveryDate} ${existing.deliverySlot ?? ''}. ${input.reason}`,
        handledById: actorId,
        rescheduledFromId: existing.id,
        rescheduleReason: input.reason,
        idempotencyKey: input.idempotencyKey ?? null,
      },
      t,
    );
    if (input.idempotencyKey) await t.insert(deliveryOutcomeReplays).values({
      tenantId, deliveryId: created.id, key: input.idempotencyKey, fingerprint,
    });
    const createdFound = await findDeliveryWithItems(tenantId, created.id, t);
    return { delivery: createdFound!.delivery, items: createdFound!.items, rescheduled: true };
  };
  return tx ? await run(tx) : await withTransaction(run);
}

/** Cancel a delivery (reverse charges, restore stock). */
export async function cancelDelivery(
  tenantId: string,
  deliveryId: string,
  input: { reason: string; restock?: boolean },
  actor: AuthUser,
  tx?: DrizzleTx,
) {
  const run = async (t: DrizzleTx) => {
    await assertOperationalActor(tenantId, actor, DELIVERY_CAPABILITIES.cancel, t);
    const actorId = actor.id;
    const initial = await findDeliveryById(tenantId, deliveryId, t);
    if (!initial) throw new AppError('Delivery not found', 404);
    if (initial.referenceId && (initial.type === 'subscription' || initial.type === 'order')) {
      await lockReferenceRow(tenantId, initial.type, initial.referenceId, t);
    }
    await t.select({ id: deliveries.id }).from(deliveries)
      .where(and(eq(deliveries.tenantId, tenantId), eq(deliveries.id, deliveryId))).for('update');
    const existing = await findDeliveryById(tenantId, deliveryId, t);
    if (!existing) throw new AppError('Delivery not found', 404);
    await assertDeliveryAssignment(tenantId, actor, existing, t, true);
    const chargeable = CHARGEABLE[existing.status as DeliveryStatus];
    if (chargeable) {
      const linked = await findActiveTransactionByRef(tenantId, 'delivery', deliveryId, t, 'debit');
      if (linked) {
        await transactionService.voidTransaction(linked.id, tenantId, 'Delivery cancelled', actorId, t);
        if (input.restock !== false) {
          await restoreStock(tenantId, null, null, num(existing.actualQuantity ?? 0), t);
        }
      }
      // If there were any active payments recorded against this delivery, voiding the debit reversed their settlements.
      // Re-allocate those active credits FIFO across the customer's other open debits.
      const existingPayments = await findActiveCreditTransactionsForDelivery(tenantId, 'delivery', deliveryId, t);
      if (existingPayments.length > 0) {
        const { settlementService } = await import('../transactions/settlement.service.js');
        for (const payment of existingPayments) {
          await settlementService.allocateFifo(tenantId, payment.id, t);
        }
      }
    }
    const updated = await updateDeliveryOptimistic(
      tenantId,
      deliveryId,
      {
        status: 'skipped',
        actualQuantity: '0',
        totalAmount: '0',
        paymentStatus: 'failed',
        reason: input.reason,
        notes: (existing.notes ? `${existing.notes}; ` : '') + `Cancelled: ${input.reason}`,
        handledById: actorId,
        deliveredAt: null,
      },
      num(existing.version),
      t,
    );
    if (!updated) throw new AppError('Delivery was concurrently modified', 409);
    const cancelledFound = await findDeliveryWithItems(tenantId, deliveryId, t);
    if (chargeable) {
      void import('../invoices/invoice.service.js').then((mod) =>
        (mod as { syncInvoiceStatusAfterPayment?: (a: string, b: string, c?: string) => unknown })
          .syncInvoiceStatusAfterPayment?.(tenantId, existing.customerId, existing.deliveryDate),
      );
    }
    return { delivery: cancelledFound!.delivery, items: cancelledFound!.items, reversed: chargeable };
  };
  return tx ? await run(tx) : await withTransaction(run);
}

type StandaloneCollectionInput = {
  amount: number;
  paymentMethod: string;
  paymentRef?: string | null;
  receivedDate?: string | null;
  description?: string | null;
  notes?: string | null;
};

export async function prepareDeliveryCollection(
  tenantId: string,
  deliveryId: string,
  input: StandaloneCollectionInput,
  actor: AuthUser,
  t: DrizzleTx,
  expectedCustomerId?: string,
) {
  const delivery = await authorizeDeliveryCollection(tenantId, deliveryId, actor, t);
  if (expectedCustomerId && delivery.customerId !== expectedCustomerId) {
    throw new AppError('Delivery customer changed', 409);
  }
  const actorId = actor.id;
  const amount = round2(num(input.amount));
  if (!(amount > 0)) throw new AppError('Payment amount must be positive', 400);

  const effectiveDate = input.receivedDate ?? toDateOnlyString(istToday());

  const txn = await transactionService.createTransaction(
    {
      tenantId,
      partyType: 'customer',
      partyId: delivery.customerId,
      txnType: 'payment',
      entryType: 'credit',
      amount,
      effectiveDate,
      referenceType: 'delivery',
      referenceId: deliveryId,
      paymentMethod: input.paymentMethod as any,
      paymentRef: input.paymentRef ?? null,
      receivedDate: effectiveDate,
      description: input.description ?? `Payment for delivery ${delivery.deliveryDate}`,
      notes: input.notes ?? null,
      createdById: actorId,
    },
    t,
  );

  const charges = await findActiveChargeTransactionsForDelivery(tenantId, 'delivery', deliveryId, t);
  const targetDebit = charges[0];
  let outstanding = 0;
  let paymentStatus: DeliveryPaymentStatus = 'partially_paid';
  if (targetDebit) {
    const { settlementService } = await import('../transactions/settlement.service.js');
    await settlementService.allocateTargeted(tenantId, txn.id, targetDebit.id, amount, t);
    let paidAmount = 0;
    for (const debit of charges) {
      const settlement = await settlementService.getDebitSettlementStatus(tenantId, debit.id, t);
      outstanding = round2(outstanding + settlement.outstandingAmount);
      paidAmount = round2(paidAmount + settlement.paidAmount);
    }
    paymentStatus = outstanding === 0 ? 'paid' : paidAmount > 0 ? 'partially_paid' : 'pending';
  }

  await updateDeliveryOptimistic(
    tenantId,
    deliveryId,
    { paymentStatus, updatedAt: new Date() },
    num(delivery.version),
    t,
  );

  return { result: { transaction: txn, paymentStatus, outstanding }, deliveryDate: delivery.deliveryDate };
}

export function refreshDeliveryCollectionInvoice(tenantId: string, customerId: string, effectiveDate: string) {
  return import('../invoices/invoice.service.js').then(({ syncInvoiceStatusAfterPayment }) =>
    syncInvoiceStatusAfterPayment(tenantId, customerId, effectiveDate),
  );
}

/** Record a payment against a delivery and allocate it to the outstanding charge. */
export async function recordPaymentAgainstDelivery(
  tenantId: string,
  deliveryId: string,
  input: StandaloneCollectionInput,
  actor: AuthUser,
  tx?: DrizzleTx,
) {
  const run = async (t: DrizzleTx) => {
    const { result } = await prepareDeliveryCollection(tenantId, deliveryId, input, actor, t);
    void refreshDeliveryCollectionInvoice(tenantId, result.transaction.partyId!, result.transaction.effectiveDate);
    return result;
  };
  return tx ? await run(tx) : await withTransaction(run);
}

/** Mark pending deliveries on/before `cutoff` as `missed` (end-of-day). */
export async function markMissedDeliveries(tenantId: string, cutoff: string, actor: AuthUser, tx?: DrizzleTx) {
  const run = async (t: DrizzleTx) => {
    await assertOperationalActor(tenantId, actor, DELIVERY_CAPABILITIES.fulfill, t);
    if (actor.role !== 'admin') throw new AppError('Forbidden', 403);
    return markMissedDeliveriesRepo(tenantId, cutoff, t);
  };
  return tx ? run(tx) : withTransaction(run);
}

const deliveryScope = (tenantId: string, actor: AuthUser) =>
  actor.role === 'admin' ? undefined : deliveryAssignmentCondition(tenantId, actor, {
    customerId: deliveries.customerId, type: deliveries.type, referenceId: deliveries.referenceId,
    deliveryDate: deliveries.deliveryDate, deliverySlot: deliveries.deliverySlot,
  });

export async function listOperationalDeliveries(
  tenantId: string, actor: AuthUser, filters: DeliveryListFilters,
  pagination: { limit: number; offset: number; sortBy?: string; sortOrder?: 'asc' | 'desc' },
) {
  return withTransaction(async (t) => {
    await assertOperationalActor(tenantId, actor, DELIVERY_CAPABILITIES.view, t);
    return listDeliveriesRepo(tenantId, filters, pagination, t, deliveryScope(tenantId, actor));
  });
}

export async function getOperationalDelivery(tenantId: string, id: string, actor: AuthUser) {
  return withTransaction(async (t) => {
    await assertOperationalActor(tenantId, actor, DELIVERY_CAPABILITIES.view, t);
    const detail = await findDeliveryWithItems(tenantId, id, t);
    if (!detail) throw new AppError('Delivery not found', 404);
    await assertDeliveryAssignment(tenantId, actor, detail.delivery, t);
    return detail;
  });
}

/** Delivery summary for a customer over a date range. */
export async function getCustomerDeliverySummary(
  tenantId: string,
  input: { customerId: string; fromDate?: string | null; toDate?: string | null },
  actor: AuthUser,
  dbOrTx: DBOrTx = db,
) {
  await assertOperationalActor(tenantId, actor, DELIVERY_CAPABILITIES.view, dbOrTx);
  const to = input.toDate ?? toDateOnlyString(istToday());
  const from = input.fromDate ?? '0001-01-01';
  return aggregateCustomerDeliveries(tenantId, input.customerId, from, to, dbOrTx, deliveryScope(tenantId, actor));
}

// ---- stock helpers ----

async function restoreStock(
  tenantId: string,
  variantId: string | null | undefined,
  productId: string | null | undefined,
  qty: number,
  t: DrizzleTx,
): Promise<void> {
  if (!(qty > 0)) return;
  if (variantId) {
    await incrementVariantStock(tenantId, variantId, qty, t);
  } else if (productId) {
    const updated = await incrementProductStockRow(tenantId, productId, qty, t);
    if ((updated as unknown[]).length === 0) {
      // product may be deleted; no stock to restore.
    }
  }
}

async function decrementStock(
  tenantId: string,
  variantId: string | null | undefined,
  productId: string | null | undefined,
  qty: number,
  t: DrizzleTx,
): Promise<void> {
  if (!(qty > 0)) return;
  try {
    await t.transaction(async (sp) => {
      if (variantId) {
        await decrementVariantStock(tenantId, variantId, qty, sp);
      } else if (productId) {
        const updated = await decrementProductStockRow(tenantId, productId, qty, sp);
        if ((updated as unknown[]).length === 0) {
          logger.warn({ tenantId, productId, qty }, 'Insufficient stock for product on delivery — skipping stock decrement');
        }
      }
    });
  } catch (err) {
    logger.warn(
      { tenantId, variantId, productId, qty, err },
      'Stock decrement skipped on delivery',
    );
  }
}

interface StockItemRef {
  productId: string | null;
  variantId: string | null;
}

interface StoredDeliveryItem extends StockItemRef {
  quantity: string;
  deliveredQuantity: string | null;
}

async function incrementItemStock(
  tenantId: string,
  item: StockItemRef,
  qty: number,
  t: DrizzleTx,
): Promise<void> {
  if (!(qty > 0)) return;
  if (item.variantId) {
    await incrementVariantStock(tenantId, item.variantId, qty, t);
  } else if (item.productId) {
    // Product may have been deleted; nothing to restore in that case.
    await incrementProductStockRow(tenantId, item.productId, qty, t);
  }
}

async function decrementItemStock(
  tenantId: string,
  item: StockItemRef,
  qty: number,
  t: DrizzleTx,
): Promise<void> {
  await decrementStock(tenantId, item.variantId, item.productId, qty, t);
}

/**
 * Return stock for a previously charged delivery. Orders reserve stock at
 * placement, so they are never restored here. Item rows are used when present
 * (ad-hoc/multi-item deliveries); otherwise the subscription product is used.
 */
async function restoreStockForExistingDelivery(
  tenantId: string,
  delivery: { type: string; actualQuantity: string | null },
  items: StoredDeliveryItem[],
  sub: SubscriptionRow | null,
  t: DrizzleTx,
): Promise<void> {
  if (delivery.type === 'order') return;
  if (items.length > 0) {
    for (const it of items) {
      const qty = num(it.deliveredQuantity) > 0 ? num(it.deliveredQuantity) : num(it.quantity);
      await incrementItemStock(tenantId, it, qty, t);
    }
    return;
  }
  if (delivery.type === 'subscription') {
    await restoreStock(
      tenantId,
      sub?.variantId ?? null,
      sub?.productId ?? null,
      num(delivery.actualQuantity ?? 0),
      t,
    );
  }
}

function scheduledQtyFor(
  type: DeliveryType,
  sub: SubscriptionRow | null,
  slotConfig: SlotConfig[],
  slot?: (typeof deliveries.deliverySlot.enumValues)[number] | null,
): number {
  if (type === 'subscription') {
    if (!slotConfig.length) throw new AppError('Subscription has no delivery slot configured', 422);
    if (slot) {
      const found = slotConfig.find((c) => c.slot === slot);
      if (!found) throw new AppError(`Subscription is not configured for the ${slot} slot`, 422);
      return found.qty;
    }
    if (slotConfig.length === 1) return slotConfig[0].qty;
    throw new AppError('Multiple slots configured — specify `slot` (morning or evening)', 422);
  }
  return 0;
}

export async function confirmUnconfirmedDeliveries(
  tenantId: string,
  input: { days?: number; slot?: 'morning' | 'evening' },
  actor: AuthUser,
  tx?: DrizzleTx,
) {
  const run = async (t: DrizzleTx) => {
    await assertOperationalActor(tenantId, actor, DELIVERY_CAPABILITIES.confirm, t);
    await assertOperationalActor(tenantId, actor, DELIVERY_CAPABILITIES.fulfill, t);
    const actorId = actor.id;
    const today = toDateOnlyString(istToday());
    const days = Math.max(1, input.days ?? 7);
    // Unconfirmed deliveries to confirm are past deliveries up to yesterday
    const cursorEnd = toDateOnlyString(addDays(today, -1));
    const cursorStart = toDateOnlyString(addDays(today, -days));

    const conditions = [
      eq(deliveries.tenantId, tenantId),
      eq(deliveries.type, 'subscription'),
      eq(deliveries.status, 'pending'),
      sql`${deliveries.deliveryDate} >= ${cursorStart}`,
      sql`${deliveries.deliveryDate} <= ${cursorEnd}`,
    ];
    if (input.slot) conditions.push(eq(deliveries.deliverySlot, input.slot));
    const where = and(...conditions, deliveryScope(tenantId, actor));
    const list = await t.select().from(deliveries).where(where);

    let confirmed = 0;
    let failed = 0;
    const confirmedDeliveries: any[] = [];

    for (const item of list) {
      try {
        const result = await recordDeliveryOutcome(
          tenantId,
          {
            customerId: item.customerId,
            type: 'subscription',
            referenceType: (item.referenceType as 'subscription' | 'order' | null) ?? null,
            referenceId: item.referenceId,
            deliveryDate: item.deliveryDate,
            deliverySlot: (item.deliverySlot as 'morning' | 'evening' | null) ?? null,
            status: 'delivered',
            reason: `Bulk confirmed on ${today} via ${actorId}`,
          },
          actor,
          t,
        );
        confirmed++;
        confirmedDeliveries.push(result.delivery);
      } catch (err) {
        failed++;
        logger.error({ err, deliveryId: item.id }, 'Failed to bulk confirm delivery');
      }
    }

    return { confirmed, failed, deliveries: confirmedDeliveries };
  };
  return tx ? await run(tx) : await withTransaction(run);
}

export async function listUnconfirmedDeliveries(
  tenantId: string,
  input: { days?: number; slot?: 'morning' | 'evening' },
  actor: AuthUser,
  dbOrTx: DBOrTx = db,
) {
  await assertOperationalActor(tenantId, actor, DELIVERY_CAPABILITIES.view, dbOrTx);
  const conditions = [
    eq(deliveries.tenantId, tenantId),
    eq(deliveries.type, 'subscription'),
    eq(deliveries.status, 'pending'),
    sql`${deliveries.deliveryDate} <= ${toDateOnlyString(istToday())}`,
  ];
  if (input.slot) conditions.push(eq(deliveries.deliverySlot, input.slot));
  const where = and(...conditions, deliveryScope(tenantId, actor));
  const results = await dbOrTx.select().from(deliveries).where(where);
  return results;
}

export function isEveningOpen(date: string): boolean {
  const today = toDateOnlyString(istToday());
  // For future dates, evening is locked until that day arrives
  if (date > today) return false;
  // For past dates, evening is already open
  if (date < today) return true;
  // For today: evening opens at 17:00 IST (5:00 PM)
  // istNow() is computed as new Date(Date.now() + 5.5 hours), so its UTC methods represent IST components!
  const now = istNow();
  return now.getUTCHours() >= 17;
}

/**
 * Record an instant / walk-in delivery for either an existing customer or a
 * newly created minimal customer profile (no password or full profile required).
 */
export async function recordInstantDelivery(
  tenantId: string,
  input: {
    customerId?: string;
    newCustomer?: {
      name: string;
      phone?: string;
      address?: string;
      assignedAreaId?: string;
    };
    deliveryDate: string;
    deliverySlot?: (typeof deliveries.deliverySlot.enumValues)[number] | null;
    items: Array<{
      productId: string;
      variantId?: string | null;
      productName: string;
      variantLabel?: string | null;
      unit?: string | null;
      quantity: number;
      unitPrice: number;
      deliveredQuantity?: number;
      status?: DeliveryStatus;
    }>;
    paymentMode?: (typeof deliveries.paymentMode.enumValues)[number] | null;
    notes?: string | null;
    idempotencyKey?: string | null;
    paymentReceived?: {
      amount: number;
      paymentMethod?: string;
      paymentRef?: string | null;
    } | null;
  },
  actor: AuthUser,
): Promise<DeliveryOutcomeResult & { customerId: string }> {
  return withTransaction(async (tx) => {
    await assertOperationalActor(tenantId, actor, DELIVERY_CAPABILITIES.instant, tx);
    if (input.paymentReceived) await assertCollectionActor(tenantId, actor, tx);
    const fingerprint = deliveryFingerprint('instant', input);
    await lockDeliveryKey(tx, tenantId, input.idempotencyKey);
    const actorId = actor.id;
    let newCustomerAreaId: string | null = null;
    if (input.customerId) {
      await assertDeliveryAssignment(tenantId, actor, { ...input, customerId: input.customerId, type: 'instant' }, tx, true);
    } else if (input.newCustomer) {
      newCustomerAreaId = await assertAssignedArea(tenantId, actor, input.newCustomer.assignedAreaId, tx);
    }
    if (input.idempotencyKey) {
      const replay = await findDeliveryByIdempotencyKey(tenantId, input.idempotencyKey, tx);
      if (replay) {
        const existingDelivery = replay.delivery;
        await assertDeliveryAssignment(tenantId, actor, existingDelivery, tx);
        checkDeliveryFingerprint(replay.fingerprint, fingerprint);
        if (existingDelivery.type !== 'instant' || (input.customerId && existingDelivery.customerId !== input.customerId)) {
          throw new AppError('Delivery replay does not match requested resource', 409);
        }
        const found = await findDeliveryWithItems(tenantId, existingDelivery.id, tx);
        return {
          delivery: found?.delivery ?? existingDelivery,
          items: found?.items ?? [],
          transactionId: null,
          ledgerChanged: false,
          idempotentReplay: true,
          customerId: existingDelivery.customerId,
        };
      }
    }

    let customerId = input.customerId;

    if (!customerId && input.newCustomer) {
      const nc = input.newCustomer;
      const phone = nc.phone?.trim();

      if (phone) {
        const existing = await tx
          .select({ id: users.id })
          .from(users)
          .where(and(eq(users.tenantId, tenantId), eq(users.phone, phone), isNull(users.deletedAt)))
          .limit(1);
        if (existing[0]) {
          throw new AppError('A customer with this phone number already exists', 409);
        }
      }

      const generatedPhone = phone || `walkin-${crypto.randomUUID().slice(0, 12)}`;
      const passwordHash = await bcrypt.hash(crypto.randomUUID(), env.bcryptRounds);

      const [created] = await tx
        .insert(users)
        .values({
          tenantId,
          name: nc.name.trim(),
          phone: generatedPhone,
          passwordHash,
          role: 'customer',
          isActive: true,
          assignedAreaId: newCustomerAreaId,
          createdById: actorId,
        })
        .returning({ id: users.id });

      customerId = created.id;

      if (nc.address?.trim()) {
        await tx.insert(userAddresses).values({
          tenantId,
          userId: customerId,
          street: nc.address.trim(),
          isDefault: true,
        });
      }
    }

    if (!customerId) {
      throw new AppError('Customer is required', 400);
    }

    const result = await recordDeliveryOutcome(
      tenantId,
      {
        customerId,
        type: 'instant',
        deliveryDate: input.deliveryDate,
        deliverySlot: input.deliverySlot ?? null,
        status: 'delivered',
        items: input.items.map((item) => ({
          ...item,
          deliveredQuantity: item.deliveredQuantity ?? item.quantity,
          status: item.status ?? 'delivered',
        })),
        paymentMode: input.paymentMode ?? 'pay_at_delivery',
        notes: input.notes ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
        paymentReceived: input.paymentReceived ?? null,
      },
      actor,
      tx,
      fingerprint,
    );

    return { ...result, customerId };
  });
}
