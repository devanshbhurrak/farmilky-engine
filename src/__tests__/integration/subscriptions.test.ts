import { describe, expect, it, vi } from 'vitest';
import { dbOnly, tenantSlug } from './helpers.js';

// ─── shared helpers ───────────────────────────────────────────────────────────

async function setupTenant(slug: string) {
  const { TenantService } = await import('../../modules/tenants/tenant.service.js');
  return TenantService.register({
    name: 'Sub Dairy',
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

// ─── core delivery flow ───────────────────────────────────────────────────────

dbOnly('subscriptions – delivery and correction', () => {
  it('create → delivery debit increases balance → correction to skipped reverts balance', async () => {
    const { createSubscription, recordDeliveryOutcome, pauseSubscription } =
      await import('../../modules/subscriptions/subscription.service.js');
    const { isSubscriptionDueOnDate } = await import(
      '../../modules/subscriptions/subscription.schedule.js'
    );
    const { toDateOnlyString, istToday } = await import('../../shared/utils/dateUtils.js');

    const slug = tenantSlug();
    const reg = await setupTenant(slug);
    const tenantId = reg.tenant.id;
    const adminId = (reg.admin as { id: string }).id;
    const cust = await setupCustomer(slug, '9123456782');
    const userId = cust.user.id as string;
    const { product, variantId } = await setupProduct(tenantId, 60);

    const sub = await createSubscription(
      tenantId,
      userId,
      { productId: product.id, variantId, quantityPerDelivery: 2, deliverySlot: 'morning' } as never,
      { id: adminId, tenantId, role: 'admin' },
    );

    expect(await getBalance(userId)).toBe(0);

    const today = toDateOnlyString(istToday());

    // Delivered → 2 × 60 = 120 debit
    await recordDeliveryOutcome(
      sub.id,
      tenantId,
      { deliveryDate: today, status: 'delivered' } as never,
      { id: adminId, tenantId, role: 'admin' },
    );
    expect(await getBalance(userId)).toBe(120);

    // Correction to skipped → reversal, balance returns to 0
    await recordDeliveryOutcome(
      sub.id,
      tenantId,
      { deliveryDate: today, status: 'skipped', reason: 'customer absent' } as never,
      { id: adminId, tenantId, role: 'admin' },
    );
    expect(await getBalance(userId)).toBe(0);

    // Pause gates due-ness
    const paused = await pauseSubscription(tenantId, sub.id, 'vacation soon', { id: userId, tenantId, role: 'customer' });
    expect(isSubscriptionDueOnDate(paused as never, new Date())).toBe(false);
  });
});

// ─── pause / resume ───────────────────────────────────────────────────────────

dbOnly('subscriptions – pause and resume', () => {
  it('pause blocks due-ness; resume restores it', async () => {
    const { createSubscription, pauseSubscription, resumeSubscription } =
      await import('../../modules/subscriptions/subscription.service.js');
    const { isSubscriptionDueOnDate } = await import(
      '../../modules/subscriptions/subscription.schedule.js'
    );

    const slug = tenantSlug();
    const reg = await setupTenant(slug);
    const tenantId = reg.tenant.id;
    const adminId = (reg.admin as { id: string }).id;
    const cust = await setupCustomer(slug, '9123000020');
    const userId = cust.user.id as string;
    const { product, variantId } = await setupProduct(tenantId);

    const sub = await createSubscription(
      tenantId,
      userId,
      { productId: product.id, variantId, quantityPerDelivery: 1, deliverySlot: 'morning' } as never,
      { id: adminId, tenantId, role: 'admin' },
    );

    const paused = await pauseSubscription(tenantId, sub.id, 'going on trip', { id: userId, tenantId, role: 'customer' });
    expect((paused as { status: string }).status).toBe('paused');
    expect(isSubscriptionDueOnDate(paused as never, new Date())).toBe(false);

    const resumed = await resumeSubscription(tenantId, sub.id, { id: userId, tenantId, role: 'customer' });
    expect((resumed as { status: string }).status).toBe('active');
    expect(isSubscriptionDueOnDate(resumed as never, (resumed as { nextDeliveryDate: string }).nextDeliveryDate)).toBe(true);
  });
});

// ─── cancel ──────────────────────────────────────────────────────────────────

dbOnly('subscriptions – cancel', () => {
  it('cancel marks subscription cancelled; cancelled sub is never due', async () => {
    const { createSubscription, cancelSubscription } =
      await import('../../modules/subscriptions/subscription.service.js');
    const { isSubscriptionDueOnDate } = await import(
      '../../modules/subscriptions/subscription.schedule.js'
    );

    const slug = tenantSlug();
    const reg = await setupTenant(slug);
    const tenantId = reg.tenant.id;
    const adminId = (reg.admin as { id: string }).id;
    const cust = await setupCustomer(slug, '9123000021');
    const userId = cust.user.id as string;
    const { product, variantId } = await setupProduct(tenantId);

    const sub = await createSubscription(
      tenantId,
      userId,
      { productId: product.id, variantId, quantityPerDelivery: 1, deliverySlot: 'morning' } as never,
      { id: adminId, tenantId, role: 'admin' },
    );

    const cancelled = await cancelSubscription(tenantId, sub.id, { id: userId, tenantId, role: 'customer' });
    expect((cancelled as { status: string }).status).toBe('cancelled');
    expect(isSubscriptionDueOnDate(cancelled as never, new Date())).toBe(false);
  });
});

// ─── vacation window ──────────────────────────────────────────────────────────

dbOnly('subscriptions – vacation window', () => {
  it('dates inside vacation window are not due; dates outside are due', async () => {
    const { createSubscription, setVacation, cancelVacation } =
      await import('../../modules/subscriptions/subscription.service.js');
    const { isSubscriptionDueOnDate } = await import(
      '../../modules/subscriptions/subscription.schedule.js'
    );

    const slug = tenantSlug();
    const reg = await setupTenant(slug);
    const tenantId = reg.tenant.id;
    const adminId = (reg.admin as { id: string }).id;
    const cust = await setupCustomer(slug, '9123000022');
    const userId = cust.user.id as string;
    const { product, variantId } = await setupProduct(tenantId);

    const sub = await createSubscription(
      tenantId,
      userId,
      { productId: product.id, variantId, quantityPerDelivery: 1, deliverySlot: 'morning' } as never,
      { id: adminId, tenantId, role: 'admin' },
    );

    const withVac = await setVacation(
      tenantId,
      sub.id,
      { vacationFrom: '2030-01-10', vacationUntil: '2030-01-20' },
      { id: userId, tenantId, role: 'customer' },
    );

    // Inside window (inclusive boundaries)
    expect(isSubscriptionDueOnDate(withVac as never, new Date(2030, 0, 10))).toBe(false);
    expect(isSubscriptionDueOnDate(withVac as never, new Date(2030, 0, 15))).toBe(false);
    expect(isSubscriptionDueOnDate(withVac as never, new Date(2030, 0, 20))).toBe(false);
    // Day after window ends
    expect(isSubscriptionDueOnDate(withVac as never, new Date(2030, 0, 21))).toBe(true);

    // Clear vacation → all dates due again
    const cleared = await cancelVacation(tenantId, sub.id, { id: userId, tenantId, role: 'customer' });
    expect((cleared as { vacationFrom: unknown }).vacationFrom).toBeNull();
    expect(isSubscriptionDueOnDate(cleared as never, new Date(2030, 0, 15))).toBe(true);
  });

  it('vacation start after vacation end is rejected', async () => {
    const { createSubscription, setVacation } =
      await import('../../modules/subscriptions/subscription.service.js');

    const slug = tenantSlug();
    const reg = await setupTenant(slug);
    const tenantId = reg.tenant.id;
    const adminId = (reg.admin as { id: string }).id;
    const cust = await setupCustomer(slug, '9123000023');
    const userId = cust.user.id as string;
    const { product, variantId } = await setupProduct(tenantId);

    const sub = await createSubscription(
      tenantId,
      userId,
      { productId: product.id, variantId, quantityPerDelivery: 1, deliverySlot: 'morning' } as never,
      { id: adminId, tenantId, role: 'admin' },
    );

    await expect(
      setVacation(tenantId, sub.id, { vacationFrom: '2030-01-20', vacationUntil: '2030-01-10' }, { id: userId, tenantId, role: 'customer' }),
    ).rejects.toThrow();
  });
});

// ─── skip / unskip ────────────────────────────────────────────────────────────

dbOnly('subscriptions – skip and unskip', () => {
  it('skip a future date → not due that day → unskip → due again', async () => {
    const { createSubscription, skipDeliveryDate, unskipDeliveryDate } =
      await import('../../modules/subscriptions/subscription.service.js');
    const { isSubscriptionDueOnDate } = await import(
      '../../modules/subscriptions/subscription.schedule.js'
    );

    const slug = tenantSlug();
    const reg = await setupTenant(slug);
    const tenantId = reg.tenant.id;
    const adminId = (reg.admin as { id: string }).id;
    const cust = await setupCustomer(slug, '9123000024');
    const userId = cust.user.id as string;
    const { product, variantId } = await setupProduct(tenantId);

    const sub = await createSubscription(
      tenantId,
      userId,
      { productId: product.id, variantId, quantityPerDelivery: 1, deliverySlot: 'morning' } as never,
      { id: adminId, tenantId, role: 'admin' },
    );

    const futureDateStr = '2030-03-15';
    const futureDateObj = new Date(2030, 2, 15);

    const skipped = await skipDeliveryDate(tenantId, sub.id, futureDateStr, { id: userId, tenantId, role: 'customer' });
    expect(isSubscriptionDueOnDate(skipped as never, futureDateObj)).toBe(false);

    const unskipped = await unskipDeliveryDate(tenantId, sub.id, futureDateStr, { id: userId, tenantId, role: 'customer' });
    expect(isSubscriptionDueOnDate(unskipped as never, futureDateObj)).toBe(true);
  });

  it('cannot skip a past date', async () => {
    const { createSubscription, skipDeliveryDate } =
      await import('../../modules/subscriptions/subscription.service.js');

    const slug = tenantSlug();
    const reg = await setupTenant(slug);
    const tenantId = reg.tenant.id;
    const adminId = (reg.admin as { id: string }).id;
    const cust = await setupCustomer(slug, '9123000025');
    const userId = cust.user.id as string;
    const { product, variantId } = await setupProduct(tenantId);

    const sub = await createSubscription(
      tenantId,
      userId,
      { productId: product.id, variantId, quantityPerDelivery: 1, deliverySlot: 'morning' } as never,
      { id: adminId, tenantId, role: 'admin' },
    );

    await expect(
      skipDeliveryDate(tenantId, sub.id, '2020-01-01', { id: userId, tenantId, role: 'customer' }),
    ).rejects.toThrow();
  });
});

// ─── delivery slot immutability ───────────────────────────────────────────────

dbOnly('subscriptions – delivery slot is immutable', () => {
  it('attempting to change delivery_slot throws', async () => {
    const { createSubscription, adminUpdateSubscription } =
      await import('../../modules/subscriptions/subscription.service.js');

    const slug = tenantSlug();
    const reg = await setupTenant(slug);
    const tenantId = reg.tenant.id;
    const adminId = (reg.admin as { id: string }).id;
    const cust = await setupCustomer(slug, '9123000026');
    const userId = cust.user.id as string;
    const { product, variantId } = await setupProduct(tenantId);

    const sub = await createSubscription(
      tenantId,
      userId,
      { productId: product.id, variantId, quantityPerDelivery: 1, deliverySlot: 'morning' } as never,
      { id: adminId, tenantId, role: 'admin' },
    );

    await expect(
      adminUpdateSubscription(
        tenantId,
        sub.id,
        { deliverySlot: 'evening' } as never,
        { id: adminId, tenantId, role: 'admin' },
      ),
    ).rejects.toThrow();
  });
});

// ─── customer-specific pricing ────────────────────────────────────────────────

dbOnly('subscriptions – customer-specific pricing', () => {
  it('resolvePrice uses variant price when no customer-specific override exists', async () => {
    const { resolvePrice } = await import('../../modules/products/product.service.js');

    const slug = tenantSlug();
    const reg = await setupTenant(slug);
    const tenantId = reg.tenant.id;
    const cust = await setupCustomer(slug, '9123000027');
    const userId = cust.user.id as string;
    const { product, variantId } = await setupProduct(tenantId, 60);

    // No customer-specific price set → should return the variant price
    const result = await resolvePrice(tenantId, userId, variantId);
    expect(result.price).toBe(60);
    expect(result.isCustom).toBe(false);
  });

  it('resolvePrice uses customer price when an override exists', async () => {
    const { resolvePrice } = await import('../../modules/products/product.service.js');
    const { db } = await import('../../shared/db/client.js');
    const { customerPrices } = await import('../../shared/db/schema/index.js');
    const { toDateOnlyString, istToday } = await import('../../shared/utils/dateUtils.js');

    const slug = tenantSlug();
    const reg = await setupTenant(slug);
    const tenantId = reg.tenant.id;
    const cust = await setupCustomer(slug, '9123000028');
    const userId = cust.user.id as string;
    const { product, variantId } = await setupProduct(tenantId, 60);

    // Insert customer-specific price directly (no service function yet for this)
    const today = toDateOnlyString(istToday());
    await db.insert(customerPrices).values({
      tenantId,
      userId,
      productId: product.id,
      variantId,
      price: '50',
      effectiveFrom: today,
      effectiveUntil: null,
    } as never);

    const result = await resolvePrice(tenantId, userId, variantId);
    expect(result.price).toBe(50);
    expect(result.isCustom).toBe(true);
  });
});

// ─── tenant isolation ─────────────────────────────────────────────────────────

dbOnly('subscriptions – tenant isolation', () => {
  it('subscription in tenant A is not accessible from tenant B', async () => {
    const { createSubscription, getSubscriptionById } =
      await import('../../modules/subscriptions/subscription.service.js');

    const slugA = tenantSlug();
    const slugB = tenantSlug();
    const regA = await setupTenant(slugA);
    const regB = await setupTenant(slugB);
    const tenantAId = regA.tenant.id;
    const tenantBId = regB.tenant.id;
    const adminAId = (regA.admin as { id: string }).id;

    const custA = await setupCustomer(slugA, '9123000028');
    const userAId = custA.user.id as string;
    const { product: prodA, variantId: varAId } = await setupProduct(tenantAId);

    const sub = await createSubscription(
      tenantAId,
      userAId,
      { productId: prodA.id, variantId: varAId, quantityPerDelivery: 1, deliverySlot: 'morning' } as never,
      { id: adminAId, tenantId: tenantAId, role: 'admin' },
    );

    // Tenant B cannot see tenant A's subscription (RLS gates by tenantId)
    await expect(
      getSubscriptionById(tenantBId, sub.id, { id: userAId, tenantId: tenantAId, role: 'customer' }),
    ).rejects.toThrow();
  });
});

// ─── products without variants ────────────────────────────────────────────────

dbOnly('subscriptions – product without variants', () => {
  it('createProduct auto-creates a default variant when none are provided', async () => {
    const { createProduct } = await import('../../modules/products/product.service.js');
    const { findVariantsByProductId } = await import(
      '../../modules/products/product.repository.js'
    );

    const slug = tenantSlug();
    const reg = await setupTenant(slug);
    const tenantId = reg.tenant.id;

    const product = await createProduct(tenantId, {
      name: 'A2 Desi Cow Milk',
      category: 'milk',
      basePrice: 60,
      unit: 'L',
      stock: 0,
    } as never);

    const variants = await findVariantsByProductId(tenantId, product.id);
    expect(variants).toHaveLength(1);
    expect(variants[0].isDefault).toBe(true);
    expect(variants[0].label).toBe('A2 Desi Cow Milk');
    expect(Number(variants[0].price)).toBe(60);
  });

  it('subscription creation works for a product with only an auto-created default variant', async () => {
    const { createSubscription } = await import(
      '../../modules/subscriptions/subscription.service.js'
    );

    const slug = tenantSlug();
    const reg = await setupTenant(slug);
    const tenantId = reg.tenant.id;
    const adminId = (reg.admin as { id: string }).id;
    const cust = await setupCustomer(slug, '9123000099');
    const userId = cust.user.id as string;

    const { createProduct } = await import('../../modules/products/product.service.js');
    const product = await createProduct(tenantId, {
      name: 'A2 Desi Cow Milk',
      category: 'milk',
      basePrice: 60,
      unit: 'L',
    } as never);

    // Create subscription WITHOUT specifying variantId — the scenario that
    // previously threw "No variants available for product".
    const sub = await createSubscription(
      tenantId,
      userId,
      {
        productId: product.id,
        quantityPerDelivery: 1,
        deliverySlot: 'morning',
      } as never,
      { id: adminId, tenantId, role: 'admin' },
    );

    expect(sub.id).toBeDefined();
    expect(sub.variantId).toBeDefined();
    expect(Number(sub.pricePerPacket)).toBe(60);
  });

  it('lazy migration: subscription creation auto-creates variant for legacy product with no variants', async () => {
    const { createProduct } = await import('../../modules/products/product.service.js');
    const { createSubscription } = await import(
      '../../modules/subscriptions/subscription.service.js'
    );
    const { findVariantsByProductId } = await import(
      '../../modules/products/product.repository.js'
    );
    const { db } = await import('../../shared/db/client.js');
    const { productVariants } = await import('../../shared/db/schema/index.js');
    const { and, eq } = await import('drizzle-orm');

    const slug = tenantSlug();
    const reg = await setupTenant(slug);
    const tenantId = reg.tenant.id;
    const adminId = (reg.admin as { id: string }).id;
    const cust = await setupCustomer(slug, '9123000098');
    const userId = cust.user.id as string;

    // Create a product (auto-creates a default variant)
    const product = await createProduct(tenantId, {
      name: 'Legacy Milk',
      category: 'milk',
      basePrice: 50,
      unit: 'L',
    } as never);

    // Simulate legacy data: delete ALL variants so the product has none
    await db.delete(productVariants).where(
      and(eq(productVariants.tenantId, tenantId), eq(productVariants.productId, product.id)),
    );

    const beforeVariants = await findVariantsByProductId(tenantId, product.id);
    expect(beforeVariants).toHaveLength(0);

    // Subscription creation should auto-create a default variant (lazy migration)
    const sub = await createSubscription(
      tenantId,
      userId,
      {
        productId: product.id,
        quantityPerDelivery: 1,
        deliverySlot: 'morning',
      } as never,
      { id: adminId, tenantId, role: 'admin' },
    );

    expect(sub.id).toBeDefined();
    expect(sub.variantId).toBeDefined();

    const afterVariants = await findVariantsByProductId(tenantId, product.id);
    expect(afterVariants).toHaveLength(1);
    expect(afterVariants[0].isDefault).toBe(true);
  });
});

describe('subscriptions (no db)', () => {
  it('placeholder passes without DATABASE_URL', () => {
    expect(true).toBe(true);
  });
});

dbOnly('subscription HTTP ownership and role authorization', () => {
  it('protects lifecycle operations and preserves authorized customer, admin and scheduled workflows', async () => {
    const { Hono } = await import('hono');
    const { default: jwt } = await import('jsonwebtoken');
    const { eq, sql } = await import('drizzle-orm');
    const { db } = await import('../../shared/db/client.js');
    const { areas, users } = await import('../../shared/db/schema/index.js');
    const { env } = await import('../../shared/config/env.js');
    const { onError } = await import('../../shared/middleware/errorHandler.js');
    const { subscriptionRoutes } = await import('../../modules/subscriptions/subscription.routes.js');
    const { findSubscriptionById, updateSubscriptionRow } = await import('../../modules/subscriptions/subscription.repository.js');
    const { dailyDeliveryProcessor } = await import('../../shared/jobs/processors/dailyDelivery.js');
    const { addDays, istToday, toDateOnlyString } = await import('../../shared/utils/dateUtils.js');
    const whatsapp = await import('../../modules/whatsapp/whatsapp.service.js');
    // Keep integration fixtures local to the isolated database and avoid enqueuing
    // actual WhatsApp messages while exercising authorization.
    const notification = vi.spyOn(whatsapp, 'enqueueWhatsAppNotification').mockResolvedValue({ queued: false });
    try {
      const slug = tenantSlug();
      const reg = await setupTenant(slug);
      const tenantId = reg.tenant.id;
      const owner = await setupCustomer(slug, '9123000050');
      const other = await setupCustomer(slug, '9123000051');
      const foreignSlug = tenantSlug();
      const foreign = await setupTenant(foreignSlug);
      const foreignCustomer = await setupCustomer(foreignSlug, '9123000052');
      const [foreignArea] = await db.insert(areas).values({
        tenantId: foreign.tenant.id, name: 'Foreign area',
      }).returning({ id: areas.id });
      const { product, variantId } = await setupProduct(tenantId);
      const operatorTokens: string[] = [];
      for (const [index, role] of (['agent', 'delivery_partner', 'delivery', 'supplier'] as const).entries()) {
        const [operator] = await db.insert(users).values({
          tenantId, role, name: role, phone: '912300006' + index, passwordHash: 'fixture-only',
        }).returning({ id: users.id });
        operatorTokens.push(jwt.sign({ userId: operator.id, tenantId, role }, env.jwtAccessSecret));
      }
      const [disabled] = await db.insert(users).values({
        tenantId, role: 'customer', name: 'Disabled', phone: '9123000070',
        passwordHash: 'fixture-only', isActive: false,
      }).returning({ id: users.id });
      const disabledToken = jwt.sign({ userId: disabled.id, tenantId, role: 'customer' }, env.jwtAccessSecret);
      const app = new Hono();
      app.route('/api/subscriptions', subscriptionRoutes);
      app.onError(onError);
      const request = (path: string, method: string, token?: string, body?: unknown) =>
        app.request('/api/subscriptions' + (path === '/' ? '' : path), {
          method,
          headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });

      const createInput = { productId: product.id, variantId, quantityPerDelivery: 1, deliverySlot: 'morning' };
      const created = await request('/', 'POST', owner.accessToken, createInput);
      expect(created.status).toBe(201);
      const { data: sub } = await created.json() as { data: { id: string; userId: string } };
      expect(sub.userId).toBe(owner.user.id);
      expect(await findSubscriptionById(tenantId, sub.id)).toBeDefined();

      const date = toDateOnlyString(addDays(istToday(), 2));
      const until = toDateOnlyString(addDays(istToday(), 4));
      const actions = [
        { method: 'PUT', suffix: '/pause', body: {} },
        { method: 'PUT', suffix: '/resume', body: {} },
        { method: 'PUT', suffix: '/cancel', body: {} },
        { method: 'PUT', suffix: '/skip', body: { date } },
        { method: 'PUT', suffix: '/unskip', body: { date } },
        { method: 'PUT', suffix: '/vacation', body: { vacationFrom: date, vacationUntil: until } },
        { method: 'DELETE', suffix: '/vacation', body: undefined },
        { method: 'PUT', suffix: '', body: { quantityPerDelivery: 2 } },
        { method: 'GET', suffix: '', body: undefined },
      ];
      // Capture every affected table, including children and account balances,
      // in a single snapshot so each denial is checked independently.
      const snapshot = async () => db.execute(sql`
        SELECT jsonb_build_object(
          'subscriptions', (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM subscriptions s WHERE s.tenant_id = ${tenantId}),
          'slots', (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM subscription_slots s WHERE s.tenant_id = ${tenantId}),
          'changes', (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM subscription_changes s WHERE s.tenant_id = ${tenantId}),
          'history', (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM subscription_deliveries s WHERE s.tenant_id = ${tenantId}),
          'deliveries', (SELECT jsonb_agg(to_jsonb(d) ORDER BY d.id) FROM deliveries d WHERE d.tenant_id = ${tenantId}),
          'items', (SELECT jsonb_agg(to_jsonb(i) ORDER BY i.id) FROM delivery_items i JOIN deliveries d ON d.id = i.delivery_id WHERE d.tenant_id = ${tenantId}),
          'transactions', (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM transactions t WHERE t.tenant_id = ${tenantId}),
          'transactionItems', (SELECT jsonb_agg(to_jsonb(i) ORDER BY i.id) FROM transaction_items i JOIN transactions t ON t.id = i.transaction_id WHERE t.tenant_id = ${tenantId}),
          'balances', (SELECT jsonb_agg(jsonb_build_array(u.id, u.account_balance) ORDER BY u.id) FROM users u WHERE u.tenant_id = ${tenantId}),
          'notifications', (SELECT jsonb_agg(to_jsonb(n) ORDER BY n.id) FROM whatsapp_notifications n WHERE n.tenant_id = ${tenantId})
        ) AS state
      `);
      const baseline = (await snapshot()).rows[0].state as { subscriptions: Array<{ id: string }> };
      expect(baseline.subscriptions).toEqual(expect.arrayContaining([expect.objectContaining({ id: sub.id })]));
      // Allow the initial successful subscription's asynchronous notification
      // lookup to finish before checking the denial baseline.
      await vi.waitFor(() => expect(notification).toHaveBeenCalled());
      const notificationCount = notification.mock.calls.length;
      const denied = [
        { token: undefined, status: 401 },
        { token: other.accessToken, status: 403 },
        { token: foreignCustomer.accessToken, status: 404 },
        { token: foreign.accessToken, status: 404 },
        { token: disabledToken, status: 403 },
        ...operatorTokens.map((token) => ({ token, status: 403 })),
      ];
      for (const action of actions) {
        for (const { token, status } of denied) {
          const response = await request('/' + sub.id + action.suffix, action.method, token, action.body);
          expect(response.status, action.method + ' ' + action.suffix).toBe(status);
          expect((await snapshot()).rows[0].state).toEqual(baseline);
          expect(notification.mock.calls.length).toBe(notificationCount);
        }
      }

      for (const token of [disabledToken, ...operatorTokens]) {
        expect((await request('/', 'GET', token)).status).toBe(403);
        expect((await request('/', 'POST', token, createInput)).status).toBe(403);
        expect((await snapshot()).rows[0].state).toEqual(baseline);
      }
      expect((await request('/admin/create', 'POST', reg.accessToken, {
        ...createInput, userId: foreignCustomer.user.id,
      })).status).toBe(404);
      expect((await request('/', 'POST', owner.accessToken, { ...createInput, areaId: foreignArea.id })).status).toBe(404);
      expect((await request('/admin/' + sub.id, 'PUT', reg.accessToken, { areaId: foreignArea.id })).status).toBe(404);
      expect((await request('/admin/bulk-pause', 'PUT', reg.accessToken, {
        subscriptionIds: [sub.id, foreignArea.id],
      })).status).toBe(404);
      expect((await snapshot()).rows[0].state).toEqual(baseline);

      await db.update(users).set({ isActive: false }).where(eq(users.id, owner.user.id));
      for (const action of actions) {
        expect((await request('/' + sub.id + action.suffix, action.method, owner.accessToken, action.body)).status).toBe(403);
        expect((await snapshot()).rows[0].state).toEqual(baseline);
        expect(notification.mock.calls.length).toBe(notificationCount);
      }
      await db.update(users).set({ isActive: true }).where(eq(users.id, owner.user.id));

      expect((await request('/' + sub.id + '/resume', 'PUT', owner.accessToken)).status).toBe(400);
      expect((await request('/' + sub.id + '/pause', 'PUT', owner.accessToken, {})).status).toBe(200);
      expect((await request('/' + sub.id + '/pause', 'PUT', owner.accessToken, {})).status).toBe(400);
      expect((await request('/' + sub.id + '/resume', 'PUT', reg.accessToken)).status).toBe(200);
      expect((await request('/' + sub.id + '/skip', 'PUT', owner.accessToken, { date })).status).toBe(200);
      expect((await request('/' + sub.id + '/unskip', 'PUT', owner.accessToken, { date })).status).toBe(200);
      expect((await request('/' + sub.id + '/vacation', 'PUT', owner.accessToken, {
        vacationFrom: date, vacationUntil: until,
      })).status).toBe(200);
      expect((await request('/' + sub.id + '/vacation', 'DELETE', owner.accessToken)).status).toBe(200);
      expect((await request('/' + sub.id, 'PUT', owner.accessToken, { quantityPerDelivery: 2 })).status).toBe(200);
      expect((await request('/' + sub.id, 'GET', owner.accessToken)).status).toBe(200);
      expect((await request('/admin/' + sub.id, 'GET', reg.accessToken)).status).toBe(200);
      expect((await request('/admin/bulk-pause', 'PUT', reg.accessToken, { subscriptionIds: [sub.id] })).status).toBe(200);
      expect((await request('/admin/bulk-resume', 'PUT', reg.accessToken, { subscriptionIds: [sub.id] })).status).toBe(200);
      expect((await request('/admin/' + sub.id + '/schedule-change', 'PUT', reg.accessToken, {
        effectiveDate: date, scheduledQty: 3,
      })).status).toBe(200);
      expect((await request('/admin/' + sub.id + '/schedule-change', 'DELETE', reg.accessToken)).status).toBe(200);
      expect((await request('/admin/create', 'POST', reg.accessToken, {
        ...createInput, userId: other.user.id,
      })).status).toBe(201);
      expect((await request('/admin/' + sub.id + '/status', 'PUT', reg.accessToken, { status: 'paused' })).status).toBe(200);
      expect((await request('/admin/' + sub.id + '/status', 'PUT', reg.accessToken, { status: 'active' })).status).toBe(200);

      // The trusted daily processor uses tenant-scoped repository operations.
      // Running it for only this fixture tenant continues to work without a customer actor.
      expect((await request('/admin/' + sub.id + '/schedule-change', 'PUT', reg.accessToken, {
        effectiveDate: date, scheduledQty: 3,
      })).status).toBe(200);
      await updateSubscriptionRow(tenantId, sub.id, { scheduledChangeDate: toDateOnlyString(istToday()) });
      await dailyDeliveryProcessor({ tenantId });
      const scheduled = await findSubscriptionById(tenantId, sub.id);
      expect(scheduled).toMatchObject({ status: 'active', scheduledChangeDate: null });
      expect(Number(scheduled?.quantityPerDelivery)).toBe(3);
      expect((await request('/' + sub.id + '/cancel', 'PUT', owner.accessToken)).status).toBe(200);
      expect((await request('/' + sub.id + '/cancel', 'PUT', owner.accessToken)).status).toBe(400);
      await vi.waitFor(() => expect(notification).toHaveBeenCalledTimes(notificationCount + 5));
    } finally {
      notification.mockRestore();
    }
  }, 180_000);
});
