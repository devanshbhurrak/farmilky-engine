import { describe, expect, it } from 'vitest';
import { dbOnly, tenantSlug } from './helpers.js';
import { AppError } from '../../shared/middleware/errorHandler.js';

async function setupTenant(slug: string) {
  const { TenantService } = await import('../../modules/tenants/tenant.service.js');
  return TenantService.register({
    name: 'Del Dairy',
    slug,
    adminName: 'Admin',
    adminEmail: `admin-${slug}@test.local`,
    adminPhone: '9876543210',
    adminPassword: 'password123',
  });
}

async function setupCustomer(slug: string, phone: string) {
  const { AuthService } = await import('../../modules/users/user.service.js');
  return AuthService.register({
    name: 'Cust',
    phone,
    password: 'password123',
    tenantSlug: slug,
  } as never);
}

async function setupProduct(tenantId: string, price = 60) {
  const { createProduct } = await import('../../modules/products/product.service.js');
  const product = await createProduct(tenantId, {
    name: 'Milk',
    category: 'milk',
    variants: [{ label: '1L', quantity: 1, unit: 'L', price, stock: 100 }],
  } as never);
  return { product, variantId: (product.variants as Array<{ id: string }>)[0].id };
}

async function getBalance(userId: string): Promise<number> {
  const { db } = await import('../../shared/db/client.js');
  const { users } = await import('../../shared/db/schema/index.js');
  const { eq } = await import('drizzle-orm');
  const rows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  return Number(rows[0]?.accountBalance ?? NaN);
}

async function createSubDeliveryContext(slug: string) {
  const reg = await setupTenant(slug);
  const tenantId = reg.tenant.id;
  const adminId = (reg.admin as { id: string }).id;
  const cust = await setupCustomer(slug, `9${Date.now()}${Math.floor(Math.random() * 1e6)}`);
  const userId = cust.user.id as string;
  const { product, variantId } = await setupProduct(tenantId, 60);
  const { createSubscription } = await import('../../modules/subscriptions/subscription.service.js');
  const sub = await createSubscription(
    tenantId,
    userId,
    { productId: product.id, variantId, quantityPerDelivery: 2, deliverySlot: 'morning' } as never,
    { id: adminId, tenantId, role: 'admin' },
  );
  return { tenantId, adminId, userId, product, variantId, sub };
}

const { recordDeliveryOutcome, correctDelivery, rescheduleDelivery, cancelDelivery, recordPaymentAgainstDelivery, markMissedDeliveries, getCustomerDeliverySummary, confirmUnconfirmedDeliveries } = await import(
  '../../modules/deliveries/delivery.service.js'
);
const { findDeliveryWithItems } = await import('../../modules/deliveries/delivery.repository.js');
const { toDateOnlyString, istToday, addDays } = await import('../../shared/utils/dateUtils.js');

dbOnly('deliveries – subscription workflow', () => {
  it('delivers a subscription delivery, debits balance', async () => {
    const slug = tenantSlug();
    const { tenantId, adminId, userId, sub } = await createSubDeliveryContext(slug);
    const today = toDateOnlyString(istToday());

    expect(await getBalance(userId)).toBe(0);

    const result = await recordDeliveryOutcome(
      tenantId,
      {
        customerId: userId,
        type: 'subscription',
        referenceType: 'subscription',
        referenceId: sub.id,
        deliveryDate: today,
        deliverySlot: 'morning',
        status: 'delivered',
      },
      { id: adminId, tenantId, role: 'admin' },
    );

    expect(result.transactionId).toBeTruthy();
    expect(result.delivery.status).toBe('delivered');
    expect(Number(result.delivery.totalAmount)).toBe(120);
    expect(await getBalance(userId)).toBe(120);
  });

  it('prevents duplicate charges via idempotency key', async () => {
    const slug = tenantSlug();
    const { tenantId, adminId, userId, sub } = await createSubDeliveryContext(slug);
    const today = toDateOnlyString(istToday());
    const key = `idem-${slug}-${today}`;

    const first = await recordDeliveryOutcome(
      tenantId,
      { customerId: userId, type: 'subscription', referenceType: 'subscription', referenceId: sub.id, deliveryDate: today, deliverySlot: 'morning', status: 'delivered', idempotencyKey: key },
      { id: adminId, tenantId, role: 'admin' },
    );
    expect(await getBalance(userId)).toBe(120);

    const second = await recordDeliveryOutcome(
      tenantId,
      { customerId: userId, type: 'subscription', referenceType: 'subscription', referenceId: sub.id, deliveryDate: today, deliverySlot: 'morning', status: 'delivered', idempotencyKey: key },
      { id: adminId, tenantId, role: 'admin' },
    );
    expect(second.transactionId).toBeNull();
    expect(second.delivery.id).toBe(first.delivery.id);
    expect(await getBalance(userId)).toBe(120);
  });

  it('correcting a delivery reverses the old charge and re-charges correctly', async () => {
    const slug = tenantSlug();
    const { tenantId, adminId, userId, sub } = await createSubDeliveryContext(slug);
    const today = toDateOnlyString(istToday());

    const first = await recordDeliveryOutcome(
      tenantId,
      { customerId: userId, type: 'subscription', referenceType: 'subscription', referenceId: sub.id, deliveryDate: today, deliverySlot: 'morning', status: 'delivered' },
      { id: adminId, tenantId, role: 'admin' },
    );
    expect(await getBalance(userId)).toBe(120);

    const corrected = await correctDelivery(
      tenantId,
      first.delivery.id,
      { status: 'partial', actualQuantity: 1, pricePerPacket: 60, reason: 'customer took 1' },
      { id: adminId, tenantId, role: 'admin' },
      Number(first.delivery.version),
    );

    expect(await getBalance(userId)).toBe(60);
    expect(Number(corrected.delivery.totalAmount)).toBe(60);
    expect(Number(corrected.delivery.actualQuantity)).toBe(1);
    expect(corrected.items).toHaveLength(1);
    expect(Number(corrected.items[0]?.deliveredQuantity)).toBe(1);
    expect(Number(corrected.items[0]?.amount)).toBe(60);
    expect(corrected.items[0]?.itemStatus).toBe('partial');
  });

  it('replaces the committed item set and debit when adding and removing items', async () => {
    const { db } = await import('../../shared/db/client.js');
    const { deliveryCorrectionAudits, invoiceSyncOutbox } = await import('../../shared/db/schema/index.js');
    const { eq, sql } = await import('drizzle-orm');
    const { processInvoiceOutboxEvent } = await import('../../shared/jobs/processors/invoiceOutbox.js');
    const { listDeliveryCorrections } = await import('../../modules/deliveries/delivery.service.js');
    const history = (deliveryId: string) => db.select().from(deliveryCorrectionAudits)
      .where(eq(deliveryCorrectionAudits.deliveryId, deliveryId)).orderBy(deliveryCorrectionAudits.newVersion);
    const { tenantId, adminId, userId, sub, product, variantId } = await createSubDeliveryContext(tenantSlug());
    const extra = await setupProduct(tenantId, 25);
    const actor = { id: adminId, tenantId, role: 'admin' as const };
    const original = await recordDeliveryOutcome(tenantId, {
      customerId: userId, type: 'subscription', referenceType: 'subscription', referenceId: sub.id,
      deliveryDate: toDateOnlyString(istToday()), deliverySlot: 'morning', status: 'delivered',
    }, actor);
    const added = await correctDelivery(tenantId, original.delivery.id, { items: [
      { productId: product.id, variantId, quantity: 3 },
      { productId: extra.product.id, variantId: extra.variantId, quantity: 2 },
    ] }, actor, Number(original.delivery.version));
    const committed = await findDeliveryWithItems(tenantId, original.delivery.id);
    expect(Number(committed?.delivery.totalAmount)).toBe(230);
    expect(committed?.items.map(item => Number(item.amount)).sort((a, b) => a - b)).toEqual([50, 180]);
    expect(await getBalance(userId)).toBe(230);

    const replacement = { items: [{ productId: product.id, variantId, quantity: 5 }] };
    await correctDelivery(tenantId, original.delivery.id, replacement, actor, Number(added.delivery.version));
    await expect(correctDelivery(tenantId, original.delivery.id, replacement, actor, Number(added.delivery.version)))
      .rejects.toMatchObject({ status: 409 });
    const final = await findDeliveryWithItems(tenantId, original.delivery.id);
    expect(final?.items.map(item => item.productId)).toEqual([product.id]);
    expect(Number(final?.delivery.totalAmount)).toBe(300);
    expect(await getBalance(userId)).toBe(300);
    const audits = await history(original.delivery.id);
    const events = await db.select().from(invoiceSyncOutbox).where(eq(invoiceSyncOutbox.deliveryId, original.delivery.id));
    expect(audits).toHaveLength(2);
    expect(events).toHaveLength(2);
    expect(audits[0]).toMatchObject({ tenantId, actorId: adminId, previousVersion: original.delivery.version,
      newVersion: added.delivery.version, originalDebitId: original.transactionId, replacementDebitId: added.transactionId });
    expect(audits[0].before.items.map(item => Number(item.quantity))).toEqual([2]);
    expect(audits[1].after.items.map(item => Number(item.quantity))).toEqual([5]);
    for (const entry of audits) expect(events).toContainEqual(expect.objectContaining({
      id: entry.outboxEventId, kind: 'delivery_correction', tenantId,
      originalDebitId: entry.originalDebitId, replacementDebitId: entry.replacementDebitId,
    }));

    await expect(correctDelivery(tenantId, original.delivery.id, { items: [
      { productId: product.id, variantId, quantity: 1000 },
    ] }, actor, Number(final?.delivery.version))).rejects.toMatchObject({ status: 409 });
    expect(await findDeliveryWithItems(tenantId, original.delivery.id)).toEqual(final);
    expect(await getBalance(userId)).toBe(300);
    expect(await history(original.delivery.id)).toEqual(audits);
    expect(await db.select().from(invoiceSyncOutbox).where(eq(invoiceSyncOutbox.deliveryId, original.delivery.id))).toHaveLength(2);
    const auditId = audits[0].id;
    for (const mutation of [
      sql`update ${deliveryCorrectionAudits} set reason = 'attempted rewrite' where id = ${auditId}`,
      sql`delete from ${deliveryCorrectionAudits} where id = ${auditId}`,
      sql`truncate table ${deliveryCorrectionAudits}`,
    ]) {
      // Even if the trigger is missing, the probe must never commit a mutation.
      await expect(db.transaction(async tx => {
        await tx.execute(mutation).catch((error: { cause?: unknown }) => { throw error.cause ?? error; });
        throw new Error('Audit mutation unexpectedly succeeded');
      })).rejects.toThrow('Delivery correction audit records are append-only');
    }
    expect(await history(original.delivery.id)).toEqual(audits);
    const other = await setupTenant(tenantSlug());
    const otherAdmin = { id: other.admin.id, tenantId: other.tenant.id, role: 'admin' as const };
    await expect(listDeliveryCorrections(other.tenant.id, original.delivery.id, otherAdmin))
      .rejects.toMatchObject({ status: 404 });
    expect(await listDeliveryCorrections(tenantId, original.delivery.id, actor)).toHaveLength(2);

    // Force an overlapping claim using an independent transaction with a row lock.
    await db.transaction(async tx => {
      await tx.select({ id: invoiceSyncOutbox.id }).from(invoiceSyncOutbox)
        .where(eq(invoiceSyncOutbox.id, events[0].id)).for('update');
      expect(await processInvoiceOutboxEvent(tenantId)).toBe(true);
      expect(await processInvoiceOutboxEvent(tenantId)).toBe(false);
    });
    expect(await processInvoiceOutboxEvent(tenantId)).toBe(true);
    expect(await processInvoiceOutboxEvent(tenantId)).toBe(false);
    const completed = await db.select().from(invoiceSyncOutbox).where(eq(invoiceSyncOutbox.deliveryId, original.delivery.id));
    expect(completed.every(event => event.completedAt && event.attempts === 1)).toBe(true);
    expect(await getBalance(userId)).toBe(300);
  });

  it('isolates equal delivery keys across tenants and rejects changed same-tenant requests', async () => {
    const contexts = await Promise.all([createSubDeliveryContext(tenantSlug()), createSubDeliveryContext(tenantSlug())]);
    const idempotencyKey = tenantSlug();
    for (const { tenantId, adminId, userId, sub } of contexts) {
      const actor = { id: adminId, tenantId, role: 'admin' as const };
      const request = { customerId: userId, referenceId: sub.id, referenceType: 'subscription' as const,
        type: 'subscription' as const, deliveryDate: toDateOnlyString(istToday()), deliverySlot: 'morning' as const,
        status: 'delivered' as const, idempotencyKey };
      const first = await recordDeliveryOutcome(tenantId, { ...request }, actor);
      expect((await recordDeliveryOutcome(tenantId, { ...request }, actor)).delivery.id).toBe(first.delivery.id);
      await expect(recordDeliveryOutcome(tenantId, { ...request, notes: 'changed' }, actor)).rejects.toMatchObject({ status: 409 });
      expect(await getBalance(userId)).toBe(120);
    }
  });

  it('cancelling a charged delivery reverses the charge', async () => {
    const slug = tenantSlug();
    const { tenantId, adminId, userId, sub } = await createSubDeliveryContext(slug);
    const today = toDateOnlyString(istToday());

    const delivered = await recordDeliveryOutcome(
      tenantId,
      { customerId: userId, type: 'subscription', referenceType: 'subscription', referenceId: sub.id, deliveryDate: today, deliverySlot: 'morning', status: 'delivered' },
      { id: adminId, tenantId, role: 'admin' },
    );
    expect(await getBalance(userId)).toBe(120);

    const cancelled = await cancelDelivery(
      tenantId,
      delivered.delivery.id,
      { reason: 'customer moved', restock: true },
      { id: adminId, tenantId, role: 'admin' },
    );
    expect(cancelled.reversed).toBe(true);
    expect(cancelled.delivery.status).toBe('skipped');
    expect(await getBalance(userId)).toBe(0);
  });
});

dbOnly('deliveries – reschedule, payment, missed, summary', () => {
  it('reschedule creates a pending record and keeps the original', async () => {
    const slug = tenantSlug();
    const { tenantId, adminId, userId, sub } = await createSubDeliveryContext(slug);
    const today = toDateOnlyString(istToday());
    const tomorrow = toDateOnlyString(addDays(new Date(today), 1));

    const first = await recordDeliveryOutcome(
      tenantId,
      { customerId: userId, type: 'subscription', referenceType: 'subscription', referenceId: sub.id, deliveryDate: today, deliverySlot: 'morning', status: 'pending' },
      { id: adminId, tenantId, role: 'admin' },
    );
    expect(first.delivery.status).toBe('pending');

    const rescheduled = await rescheduleDelivery(
      tenantId,
      first.delivery.id,
      { newDeliveryDate: tomorrow, newDeliverySlot: 'evening', reason: 'customer away' },
      { id: adminId, tenantId, role: 'admin' },
    );
    expect(rescheduled.rescheduled).toBe(true);
    expect(rescheduled.delivery.status).toBe('pending');
    expect(rescheduled.delivery.deliveryDate).toBe(tomorrow);
    expect(rescheduled.delivery.rescheduledFromId).toBe(first.delivery.id);
  });

  it('partial payment then full payment marks delivery paid', async () => {
    const slug = tenantSlug();
    const { tenantId, adminId, userId, sub } = await createSubDeliveryContext(slug);
    const today = toDateOnlyString(istToday());

    const delivered = await recordDeliveryOutcome(
      tenantId,
      { customerId: userId, type: 'subscription', referenceType: 'subscription', referenceId: sub.id, deliveryDate: today, deliverySlot: 'morning', status: 'delivered' },
      { id: adminId, tenantId, role: 'admin' },
    );
    expect(await getBalance(userId)).toBe(120);

    const partial = await recordPaymentAgainstDelivery(
      tenantId,
      delivered.delivery.id,
      { amount: 50, paymentMethod: 'cash', description: 'partial' },
      { id: adminId, tenantId, role: 'admin' },
    );
    expect(partial.paymentStatus).toBe('partially_paid');
    expect(partial.outstanding).toBe(70);

    const full = await recordPaymentAgainstDelivery(
      tenantId,
      delivered.delivery.id,
      { amount: 70, paymentMethod: 'upi', paymentRef: 'upi-123', description: 'balance' },
      { id: adminId, tenantId, role: 'admin' },
    );
    expect(full.paymentStatus).toBe('paid');
    expect(full.outstanding).toBe(0);
    expect(await getBalance(userId)).toBe(0);
  });

  it.each([
    { name: 'fully paid, lower total', payments: [120], quantity: 1, allocated: 60 },
    { name: 'partially paid, lower total', payments: [50], quantity: 1, allocated: 50 },
    { name: 'unpaid', payments: [], quantity: 1, allocated: 0 },
    { name: 'multiple payments and excess credit', payments: [40, 50], quantity: 1, allocated: 60 },
    { name: 'higher total', payments: [120], quantity: 3, allocated: 120 },
    { name: 'higher total with existing unapplied payment', payments: [150], quantity: 3, allocated: 120 },
  ])('conserves payments across a correction: $name', async ({ payments, quantity, allocated }) => {
    const { tenantId, adminId, userId, sub } = await createSubDeliveryContext(tenantSlug());
    const actor = { id: adminId, tenantId, role: 'admin' as const };
    const deliveryDate = toDateOnlyString(istToday());
    const original = await recordDeliveryOutcome(tenantId, {
      type: 'subscription', customerId: userId, referenceType: 'subscription', referenceId: sub.id,
      deliverySlot: 'morning', status: 'delivered', deliveryDate,
    }, actor);
    const paymentIds: string[] = [];
    for (const amount of payments) {
      const { transaction } = await recordPaymentAgainstDelivery(tenantId, original.delivery.id, { amount, paymentMethod: 'cash' }, actor);
      paymentIds.push(transaction.id);
    }
    const paid = await findDeliveryWithItems(tenantId, original.delivery.id);
    const totalPaid = payments.reduce((sum, amount) => sum + amount, 0);
    const year = Number(deliveryDate.slice(0, 4));
    const month = Number(deliveryDate.slice(5, 7));
    if (totalPaid === 90) {
      const { generateInvoice } = await import('../../shared/services/invoiceService.js');
      const { invoice } = await generateInvoice(tenantId, userId, month, year, { generatedBy: 'admin', adminId });
      expect(invoice).toMatchObject({ totalCharges: '120.00', totalPayments: '90.00', netAmountDue: '30.00' });
    }
    const correction = { status: quantity > 2 ? 'extra' as const : 'partial' as const, actualQuantity: quantity, reason: 'Fixture correction' };
    const updated = await correctDelivery(tenantId, original.delivery.id, correction, actor, paid!.delivery.version);
    const correctedTotal = quantity * 60;

    const { db } = await import('../../shared/db/client.js');
    const { deliveryCorrectionAudits, invoiceSyncOutbox, transactionSettlements, transactions } = await import('../../shared/db/schema/index.js');
    const { sumActiveByParty } = await import('../../modules/transactions/transaction.repository.js');
    const { findActiveCreditTransactionsForDelivery } = await import('../../modules/deliveries/delivery.repository.js');
    const { eq } = await import('drizzle-orm');
    const settlements = await db.select().from(transactionSettlements).where(eq(transactionSettlements.tenantId, tenantId));
    const reversed = settlements.filter(row => row.settledTxnId === original.transactionId);
    const active = settlements.filter(row => row.status === 'active');
    expect(reversed).toHaveLength(payments.length);
    expect(reversed.every(row => row.status === 'reversed')).toBe(true);
    expect(active.every(row => row.settledTxnId === updated.transactionId && paymentIds.includes(row.settlementTxnId))).toBe(true);
    expect(active.reduce((sum, row) => sum + Number(row.amount), 0)).toBe(allocated);
    const actualPayments = await findActiveCreditTransactionsForDelivery(tenantId, 'delivery', original.delivery.id);
    expect(actualPayments.map(row => row.id).sort()).toEqual([...paymentIds].sort());
    expect(actualPayments.reduce((sum, payment) => sum + Number(payment.amount) - active
      .filter(row => row.settlementTxnId === payment.id).reduce((applied, row) => applied + Number(row.amount), 0), 0)).toBe(totalPaid - allocated);
    expect(updated.delivery.paymentStatus).toBe(allocated === 0 ? 'pending' : allocated === correctedTotal ? 'paid' : 'partially_paid');
    expect(updated.delivery.version).toBe(paid!.delivery.version + 1);
    expect(await getBalance(userId)).toBe(correctedTotal - totalPaid);
    expect(await sumActiveByParty(tenantId, 'customer', userId)).toBe(correctedTotal - totalPaid);

    const ledger = () => db.select().from(transactions).where(eq(transactions.tenantId, tenantId)).orderBy(transactions.id);
    const entries = await ledger();
    const oldDebit = entries.find(row => row.id === original.transactionId);
    expect(oldDebit?.status).toBe('voided');
    expect(entries.find(row => row.id === oldDebit?.voidedByTxnId)).toMatchObject({ entryType: 'credit', amount: '120.00' });
    expect(entries.find(row => row.id === updated.transactionId)).toMatchObject({ entryType: 'debit', correctsTxnId: original.transactionId, amount: correctedTotal.toFixed(2) });
    await expect(correctDelivery(tenantId, original.delivery.id, correction, actor, paid!.delivery.version)).rejects.toMatchObject({ status: 409 });
    expect(await ledger()).toEqual(entries);
    expect(await db.select().from(deliveryCorrectionAudits).where(eq(deliveryCorrectionAudits.deliveryId, original.delivery.id))).toHaveLength(1);
    expect(await db.select().from(invoiceSyncOutbox).where(eq(invoiceSyncOutbox.deliveryId, original.delivery.id))).toHaveLength(1);

    if (totalPaid === 90) {
      const { Client } = await import('pg');
      const { processInvoiceOutboxEvent } = await import('../../shared/jobs/processors/invoiceOutbox.js');
      const { findByPeriod } = await import('../../modules/invoices/invoice.repository.js');
      const { auditAndReconcileBalances } = await import('../../shared/services/balanceAudit.js');
      const [event] = await db.select().from(invoiceSyncOutbox).where(eq(invoiceSyncOutbox.deliveryId, original.delivery.id));
      const claim = new Client({ connectionString: process.env.DATABASE_URL });
      await claim.connect();
      try {
        await claim.query('BEGIN');
        await claim.query('select id from invoice_sync_outbox where id = $1 for update', [event.id]);
        expect(await processInvoiceOutboxEvent(tenantId)).toBe(false);
      } finally {
        // A disconnected claimant rolls back and releases its row lock.
        await claim.end();
      }

      const blocker = new Client({ connectionString: process.env.DATABASE_URL });
      await blocker.connect();
      let worker: Promise<boolean> | undefined;
      const waitStarted = Date.now();
      try {
        await blocker.query('BEGIN');
        const key = JSON.stringify(['invoice-sync', tenantId, userId]);
        await blocker.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
        const pid = (await blocker.query('select pg_backend_pid() as pid')).rows[0].pid;
        worker = processInvoiceOutboxEvent(tenantId);
        let workerWaiting = false;
        while (!workerWaiting && Date.now() - waitStarted < 5_000) {
          const { rows: [waiting] } = await blocker.query(
            'select exists (select 1 from pg_locks where locktype = $2 and not granted and $1 = any(pg_blocking_pids(pid))) as observed',
            [pid, 'advisory'],
          );
          workerWaiting = waiting.observed;
          if (!workerWaiting) await new Promise(resolve => setTimeout(resolve, 25));
        }
        expect(workerWaiting).toBe(true);
        expect(await processInvoiceOutboxEvent(tenantId)).toBe(false);
        // Keep the advisory lock held until the worker's real statement timeout.
        expect(await worker).toBe(true);
      } finally {
        await blocker.end();
        await worker;
      }
      const [retry] = await db.select().from(invoiceSyncOutbox).where(eq(invoiceSyncOutbox.id, event.id));
      expect(retry).toMatchObject({ attempts: 1, completedAt: null, failedAt: null, lastError: 'Invoice refresh failed' });
      expect(retry.availableAt.getTime() - Date.now()).toBeGreaterThan(50_000);
      expect(await processInvoiceOutboxEvent(tenantId)).toBe(false);
      expect(await findByPeriod(tenantId, userId, month, year)).toMatchObject({ netAmountDue: '30.00' });
      await db.update(invoiceSyncOutbox).set({ availableAt: new Date(0) }).where(eq(invoiceSyncOutbox.id, event.id));
      expect(await processInvoiceOutboxEvent(tenantId)).toBe(true);
      const [completed] = await db.select().from(invoiceSyncOutbox).where(eq(invoiceSyncOutbox.id, event.id));
      expect(completed).toMatchObject({ attempts: 2, completedAt: expect.any(Date), failedAt: null, lastError: null });
      expect(await processInvoiceOutboxEvent(tenantId)).toBe(false);
      expect(await findByPeriod(tenantId, userId, month, year)).toMatchObject({
        totalCharges: '60.00', totalPayments: '90.00', netAmountDue: '-30.00',
      });
      expect(await ledger()).toEqual(entries);
      expect((await auditAndReconcileBalances(tenantId, { repair: false })).driftsFound).toEqual([]);
    }
    if (totalPaid === 150) {
      const followUp = await recordPaymentAgainstDelivery(tenantId, original.delivery.id, { amount: 40, paymentMethod: 'cash' }, actor);
      expect(followUp).toMatchObject({ paymentStatus: 'partially_paid', outstanding: 20 });
      expect(await getBalance(userId)).toBe(-10);
    }
  }, 45_000);

  it('rolls back a paid correction at each PostgreSQL failure boundary and can retry once', async () => {
    const { tenantId, adminId, userId, sub, variantId } = await createSubDeliveryContext(tenantSlug());
    const actor = { id: adminId, tenantId, role: 'admin' as const };
    const deliveryDate = toDateOnlyString(istToday());
    const original = await recordDeliveryOutcome(tenantId, {
      type: 'subscription', customerId: userId, referenceType: 'subscription', referenceId: sub.id,
      deliverySlot: 'morning', status: 'delivered', deliveryDate,
    }, actor);
    const deliveryId = original.delivery.id;
    await recordPaymentAgainstDelivery(tenantId, deliveryId, { amount: 100, paymentMethod: 'cash' }, actor);
    const paid = await findDeliveryWithItems(tenantId, deliveryId);
    const correction = { status: 'partial' as const, actualQuantity: 1, reason: 'Rollback fixture' };
    const { db } = await import('../../shared/db/client.js');
    const { sql } = await import('drizzle-orm');
    const { Client } = await import('pg');
    const { drizzle } = await import('drizzle-orm/node-postgres');
    const schema = await import('../../shared/db/schema/index.js');
    // Read from the normal pool, independently of the connection receiving the fault.
    const snapshot = async () => (await db.execute(sql`
      select jsonb_build_object(
        'delivery', (select to_jsonb(d) from deliveries d where d.id = ${deliveryId}),
        'items', (select jsonb_agg(i order by i.id) from delivery_items i where i.delivery_id = ${deliveryId}),
        'ledger', (select jsonb_agg(t order by t.id) from transactions t where t.tenant_id = ${tenantId}),
        'lines', (select jsonb_agg(i order by i.id) from transaction_items i join transactions t on t.id = i.transaction_id where t.tenant_id = ${tenantId}),
        'settlements', (select jsonb_agg(s order by s.id) from transaction_settlements s where s.tenant_id = ${tenantId}),
        'balance', (select account_balance from users where id = ${userId}),
        'stock', (select stock from product_variants where id = ${variantId}),
        'audit', (select jsonb_agg(a order by a.id) from delivery_correction_audits a where a.delivery_id = ${deliveryId}),
        'outbox', (select jsonb_agg(o order by o.id) from invoice_sync_outbox o where o.delivery_id = ${deliveryId})
      ) as state
    `)).rows[0].state;
    const before = await snapshot();

    const boundaries: Array<{ name: string; matches: (text: string, values: unknown[]) => boolean }> = [
      { name: 'original debit reversal', matches: text => /^update "transactions"/i.test(text) && text.includes('"voided_by_txn_id"') },
      { name: 'delivery update', matches: text => /^update "deliveries"/i.test(text) },
      { name: 'replacement debit insertion', matches: (text, values) => /^insert into "transactions"/i.test(text) && values.includes(`Corrected delivery ${deliveryDate}`) },
      { name: 'allocation transfer', matches: text => /^insert into "transaction_settlements"/i.test(text) },
      { name: 'outbox insertion', matches: text => /^insert into "invoice_sync_outbox"/i.test(text) },
      { name: 'audit insertion', matches: text => /^insert into "delivery_correction_audits"/i.test(text) },
    ];
    for (const boundary of boundaries) {
      // The integration guard verified this URL before importing the suite.
      const client = new Client({ connectionString: process.env.DATABASE_URL });
      await client.connect();
      let injected = false;
      client.query = new Proxy(client.query, {
        async apply(method, receiver, args) {
          const result = await Reflect.apply(method, receiver, args);
          const text = typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '';
          if (!injected && boundary.matches(text, args[1] ?? [])) {
            injected = true;
            // Execute a real PostgreSQL error after the selected write succeeds.
            await Reflect.apply(method, receiver, ['select 1 / 0']);
          }
          return result;
        },
      });
      try {
        const faultDb = drizzle(client, { schema });
        const attempt = faultDb.transaction(async tx => {
          await correctDelivery(tenantId, deliveryId, correction, actor, paid!.delivery.version, tx);
          throw new Error('Fixture failed to inject a PostgreSQL error');
        });
        const failure = await attempt.catch(error => error);
        expect(injected, boundary.name).toBe(true);
        expect(failure.cause?.code ?? failure.code, boundary.name).toBe('22012');
      } finally {
        await client.end();
      }
      expect(await snapshot(), boundary.name).toEqual(before);
    }

    const results = await Promise.allSettled([
      correctDelivery(tenantId, deliveryId, correction, actor, paid!.delivery.version),
      correctDelivery(tenantId, deliveryId, correction, actor, paid!.delivery.version),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
    expect(await snapshot()).toMatchObject({ balance: -40, stock: 99, audit: [expect.any(Object)], outbox: [expect.any(Object)] });
  }, 60_000);

  it('mark-missed flags stale pending deliveries', async () => {
    const slug = tenantSlug();
    const { tenantId, adminId, userId, sub } = await createSubDeliveryContext(slug);
    const yesterday = toDateOnlyString(addDays(new Date(), -1));

    await recordDeliveryOutcome(
      tenantId,
      { customerId: userId, type: 'subscription', referenceType: 'subscription', referenceId: sub.id, deliveryDate: yesterday, deliverySlot: 'morning', status: 'pending' },
      { id: adminId, tenantId, role: 'admin' },
    );

    const marked = await markMissedDeliveries(tenantId, yesterday, { id: adminId, tenantId, role: 'admin' });
    expect(marked.length).toBeGreaterThanOrEqual(1);
  });

  it('customer delivery summary aggregates charges and counts', async () => {
    const slug = tenantSlug();
    const { tenantId, adminId, userId, sub } = await createSubDeliveryContext(slug);
    const today = toDateOnlyString(istToday());
    const yesterday = toDateOnlyString(addDays(new Date(today), -1));

    await recordDeliveryOutcome(
      tenantId,
      { customerId: userId, type: 'subscription', referenceType: 'subscription', referenceId: sub.id, deliveryDate: today, deliverySlot: 'morning', status: 'delivered' },
      { id: adminId, tenantId, role: 'admin' },
    );
    await recordDeliveryOutcome(
      tenantId,
      { customerId: userId, type: 'subscription', referenceType: 'subscription', referenceId: sub.id, deliveryDate: yesterday, deliverySlot: 'morning', status: 'missed', reason: 'not attempted' },
      { id: adminId, tenantId, role: 'admin' },
    );

    const summary = await getCustomerDeliverySummary(tenantId, { customerId: userId, fromDate: yesterday, toDate: today }, { id: adminId, tenantId, role: 'admin' });
    expect(summary.deliveredCount).toBe(1);
    expect(summary.missedCount).toBe(1);
    expect(summary.totalCharges).toBe(120);
  });
});

dbOnly('deliveries – per-item outcomes and ledger consistency', () => {
  it('partial per-item delivery debits only actual qty and stores item outcomes', async () => {
    const slug = tenantSlug();
    const { tenantId, adminId, userId, sub, product, variantId } = await createSubDeliveryContext(slug);
    const today = toDateOnlyString(istToday());

    // Two products scheduled: 2L milk @ 60 = 120 scheduled
    const result = await recordDeliveryOutcome(
      tenantId,
      {
        customerId: userId,
        type: 'subscription',
        referenceType: 'subscription',
        referenceId: sub.id,
        deliveryDate: today,
        deliverySlot: 'morning',
        status: 'partial',
        items: [
          {
            productId: product.id,
            variantId,
            productName: 'Milk 1L',
            unit: 'L',
            quantity: 2,
            unitPrice: 60,
            deliveredQuantity: 1,
            itemStatus: 'partial',
          },
        ],
      },
      { id: adminId, tenantId, role: 'admin' },
    );

    expect(result.delivery.status).toBe('partial');
    expect(Number(result.delivery.actualQuantity)).toBe(1);
    expect(Number(result.delivery.totalAmount)).toBe(60);
    expect(result.transactionId).toBeTruthy();
    expect(await getBalance(userId)).toBe(60);

    const item = result.items[0];
    expect(item.itemStatus).toBe('partial');
    expect(Number(item.deliveredQuantity)).toBe(1);
  });

  it('whole delivery failed records reason, no charge, no stock change', async () => {
    const slug = tenantSlug();
    const { tenantId, adminId, userId, sub, product, variantId } = await createSubDeliveryContext(slug);
    const today = toDateOnlyString(istToday());

    const result = await recordDeliveryOutcome(
      tenantId,
      {
        customerId: userId,
        type: 'subscription',
        referenceType: 'subscription',
        referenceId: sub.id,
        deliveryDate: today,
        deliverySlot: 'morning',
        status: 'failed',
        reason: 'customer unavailable',
        items: [
          {
            productId: product.id,
            variantId,
            productName: 'Milk 1L',
            unit: 'L',
            quantity: 2,
            unitPrice: 60,
            deliveredQuantity: 0,
            itemStatus: 'failed',
            failureReason: 'customer unavailable',
          },
        ],
      },
      { id: adminId, tenantId, role: 'admin' },
    );

    expect(result.delivery.status).toBe('failed');
    expect(result.transactionId).toBeNull();
    expect(result.ledgerChanged).toBe(false);
    expect(await getBalance(userId)).toBe(0);
    expect(result.items[0].failureReason).toBe('customer unavailable');
    expect(result.items[0].itemStatus).toBe('failed');
  });

  it('customer-requested skip is skipped, no charge, distinguished from failed', async () => {
    const slug = tenantSlug();
    const { tenantId, adminId, userId, sub, product, variantId } = await createSubDeliveryContext(slug);
    const today = toDateOnlyString(istToday());

    const result = await recordDeliveryOutcome(
      tenantId,
      {
        customerId: userId,
        type: 'subscription',
        referenceType: 'subscription',
        referenceId: sub.id,
        deliveryDate: today,
        deliverySlot: 'morning',
        status: 'skipped',
        reason: 'customer requested skip',
        items: [
          {
            productId: product.id,
            variantId,
            productName: 'Milk 1L',
            unit: 'L',
            quantity: 2,
            unitPrice: 60,
            deliveredQuantity: 0,
            itemStatus: 'skipped',
          },
        ],
      },
      { id: adminId, tenantId, role: 'admin' },
    );

    expect(result.delivery.status).toBe('skipped');
    expect(result.transactionId).toBeNull();
    expect(await getBalance(userId)).toBe(0);
    expect(result.items[0].itemStatus).toBe('skipped');
    expect(result.items[0].failureReason).toBeNull();
  });

  it('duplicate retry via idempotency key does not double-charge', async () => {
    const slug = tenantSlug();
    const { tenantId, adminId, userId, sub } = await createSubDeliveryContext(slug);
    const today = toDateOnlyString(istToday());
    const key = `idem-test-${slug}-${today}`;

    const first = await recordDeliveryOutcome(
      tenantId,
      { customerId: userId, type: 'subscription', referenceType: 'subscription', referenceId: sub.id, deliveryDate: today, deliverySlot: 'morning', status: 'delivered', idempotencyKey: key },
      { id: adminId, tenantId, role: 'admin' },
    );
    expect(await getBalance(userId)).toBe(120);

    const second = await recordDeliveryOutcome(
      tenantId,
      { customerId: userId, type: 'subscription', referenceType: 'subscription', referenceId: sub.id, deliveryDate: today, deliverySlot: 'morning', status: 'delivered', idempotencyKey: key },
      { id: adminId, tenantId, role: 'admin' },
    );
    expect(second.transactionId).toBeNull();
    expect(second.delivery.id).toBe(first.delivery.id);
    expect(await getBalance(userId)).toBe(120);
  });

  it('correcting a delivered delivery reverses old charge and re-charges actual qty', async () => {
    const slug = tenantSlug();
    const { tenantId, adminId, userId, sub, product, variantId } = await createSubDeliveryContext(slug);
    const today = toDateOnlyString(istToday());

    const first = await recordDeliveryOutcome(
      tenantId,
      { customerId: userId, type: 'subscription', referenceType: 'subscription', referenceId: sub.id, deliveryDate: today, deliverySlot: 'morning', status: 'delivered' },
      { id: adminId, tenantId, role: 'admin' },
    );
    expect(await getBalance(userId)).toBe(120);

    const found = await findDeliveryWithItems(tenantId, first.delivery.id);
    const corrected = await correctDelivery(
      tenantId,
      first.delivery.id,
      { status: 'partial', actualQuantity: 1, pricePerPacket: 60, reason: 'customer took 1' },
      { id: adminId, tenantId, role: 'admin' },
      Number(found!.delivery.version),
    );

    expect(await getBalance(userId)).toBe(60);
    expect(Number(corrected.delivery.totalAmount)).toBe(60);
    expect(Number(corrected.delivery.actualQuantity)).toBe(1);
    expect(corrected.delivery.version).toBe(Number(found!.delivery.version) + 1);
  });

  it('concurrent correction with stale version returns 409', async () => {
    const slug = tenantSlug();
    const { tenantId, adminId, userId, sub } = await createSubDeliveryContext(slug);
    const today = toDateOnlyString(istToday());

    const first = await recordDeliveryOutcome(
      tenantId,
      { customerId: userId, type: 'subscription', referenceType: 'subscription', referenceId: sub.id, deliveryDate: today, deliverySlot: 'morning', status: 'delivered' },
      { id: adminId, tenantId, role: 'admin' },
    );

    const found = await findDeliveryWithItems(tenantId, first.delivery.id);
    // Mutate version by making another correction first
    await correctDelivery(
      tenantId,
      first.delivery.id,
      { status: 'partial', actualQuantity: 1, pricePerPacket: 60, reason: 'first correction' },
      { id: adminId, tenantId, role: 'admin' },
      Number(found!.delivery.version),
    );

    // Now try correcting with the stale version
    let error: Error | null = null;
    try {
      await correctDelivery(
        tenantId,
        first.delivery.id,
        { status: 'partial', actualQuantity: 1, pricePerPacket: 60, reason: 'stale' },
        { id: adminId, tenantId, role: 'admin' },
        Number(found!.delivery.version),
      );
    } catch (err) {
      error = err as Error;
    }
    expect(error).not.toBeNull();
    expect((error as AppError).status).toBe(409);
  });

  it('bulk confirmation charges each delivery on its own date and is idempotent', async () => {
    const slug = tenantSlug();
    const { tenantId, adminId, userId, sub, product, variantId } = await createSubDeliveryContext(slug);
    const today = toDateOnlyString(istToday());
    const yesterday = toDateOnlyString(addDays(new Date(today), -1));

    // Create pending deliveries for yesterday and today
    await recordDeliveryOutcome(
      tenantId,
      { customerId: userId, type: 'subscription', referenceType: 'subscription', referenceId: sub.id, deliveryDate: yesterday, deliverySlot: 'morning', status: 'pending' },
      { id: adminId, tenantId, role: 'admin' },
    );
    await recordDeliveryOutcome(
      tenantId,
      { customerId: userId, type: 'subscription', referenceType: 'subscription', referenceId: sub.id, deliveryDate: today, deliverySlot: 'morning', status: 'pending' },
      { id: adminId, tenantId, role: 'admin' },
    );

    // Bulk confirm only yesterday (days=1 covers yesterday only since cursorEnd = today-1)
    const result = await confirmUnconfirmedDeliveries(tenantId, { days: 1 }, { id: adminId, tenantId, role: 'admin' });
    expect(result.confirmed).toBeGreaterThanOrEqual(1);
    expect(await getBalance(userId)).toBe(120);

    // Re-run: no new charges (idempotent via existing delivery records)
    const result2 = await confirmUnconfirmedDeliveries(tenantId, { days: 1 }, { id: adminId, tenantId, role: 'admin' });
    expect(result2.failed).toBe(0);
    expect(await getBalance(userId)).toBe(120);
  });
});

