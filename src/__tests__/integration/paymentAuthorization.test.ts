import { expect, it } from 'vitest';
import { dbOnly, tenantSlug } from './helpers.js';

dbOnly('delivery payment authorization', () => {
  it('requires an active assigned role with collection permission and records allowed payments', async () => {
    const { Hono } = await import('hono');
    const { default: jwt } = await import('jsonwebtoken');
    const { and, eq } = await import('drizzle-orm');
    const { db } = await import('../../shared/db/client.js');
    const { areas, deliveries, rolePermissions, transactions, users, tenants, transactionSettlements, deliveryCorrectionAudits, invoiceSyncOutbox } = await import('../../shared/db/schema/index.js');
    const { env } = await import('../../shared/config/env.js');
    const { onError } = await import('../../shared/middleware/errorHandler.js');
    const { TenantService } = await import('../../modules/tenants/tenant.service.js');
    const { AuthService } = await import('../../modules/users/user.service.js');
    const { createProduct } = await import('../../modules/products/product.service.js');
    const { createSubscription } = await import('../../modules/subscriptions/subscription.service.js');
    const { recordDeliveryOutcome } = await import('../../modules/deliveries/delivery.service.js');
    const { deliveryRoutes } = await import('../../modules/deliveries/delivery.routes.js');
    const { PERMISSIONS, DEFAULT_ROLE_PERMISSIONS } = await import('../../shared/constants/permissions.js');
    const { toDateOnlyString, istToday } = await import('../../shared/utils/dateUtils.js');

    const slug = tenantSlug();
    const reg = await TenantService.register({
      name: 'Payment Auth Dairy',
      slug,
      adminName: 'Admin',
      adminEmail: `admin-${slug}@test.local`,
      adminPhone: '9876543210',
      adminPassword: 'password123',
    });
    const tenantId = reg.tenant.id;
    const adminId = (reg.admin as { id: string }).id;
    const admin = { id: adminId, tenantId, role: 'admin' };
    const otherTenant = await TenantService.register({
      name: 'Payment Auth Other',
      slug: tenantSlug(),
      adminName: 'Other Admin',
      adminEmail: `other-${slug}@test.local`,
      adminPhone: '9876543210',
      adminPassword: 'password123',
    });
    const phone = (suffix: number) => `9${Date.now()}${suffix}`;
    const makeOperator = async (role: 'agent' | 'delivery_partner' | 'delivery' | 'supplier' | 'admin', suffix: number) => {
      const [user] = await db.insert(users).values({
        tenantId, name: role, role, phone: phone(suffix), passwordHash: 'fixture-only', isActive: true,
      }).returning();
      return {
        id: user.id, role, tenantId,
        token: jwt.sign({ userId: user.id, role, tenantId }, env.jwtAccessSecret),
      };
    };
    const agent = await makeOperator('agent', 1);
    const partner = await makeOperator('delivery_partner', 2);
    const supplier = await makeOperator('supplier', 3);
    const staleAdmin = await makeOperator('admin', 4);
    await db.update(users).set({ role: 'agent' }).where(eq(users.id, staleAdmin.id));
    const [agentArea] = await db.insert(areas).values({ tenantId, name: 'Agent Area', assignedAgentId: agent.id }).returning();
    const [partnerArea] = await db.insert(areas).values({ tenantId, name: 'Partner Area', assignedAgentId: partner.id }).returning();
    const makeCustomer = async (name: string, suffix: number, areaId: string) => {
      const customer = await AuthService.register({
        name, phone: phone(suffix), password: 'password123', tenantSlug: slug,
      } as never);
      await db.update(users).set({ assignedAreaId: areaId }).where(eq(users.id, customer.user.id));
      return customer;
    };
    const customer = await makeCustomer('Assigned Customer', 5, agentArea.id);
    const partnerCustomer = await makeCustomer('Partner Customer', 6, partnerArea.id);
    const product = await createProduct(tenantId, {
      name: 'Milk', category: 'milk', variants: [{ label: '1L', quantity: 1, unit: 'L', price: 60, stock: 100 }],
    } as never);
    const variantId = (product.variants as Array<{ id: string }>)[0].id;
    const subscriptionInput = { productId: product.id, variantId, quantityPerDelivery: 1, deliverySlot: 'morning' as const };
    const sub = await createSubscription(tenantId, customer.user.id, { ...subscriptionInput, areaId: agentArea.id } as never, admin);
    const partnerSub = await createSubscription(tenantId, partnerCustomer.user.id, { ...subscriptionInput, areaId: partnerArea.id } as never, admin);
    const today = toDateOnlyString(istToday());
    const outcomeInput = (customerId: string, referenceId: string): Parameters<typeof recordDeliveryOutcome>[1] => ({
      customerId, referenceId, referenceType: 'subscription', type: 'subscription',
      deliveryDate: today, deliverySlot: 'morning', status: 'delivered',
    });
    const outcome = await recordDeliveryOutcome(tenantId, outcomeInput(customer.user.id, sub.id), admin);
    const partnerOutcome = await recordDeliveryOutcome(tenantId, outcomeInput(partnerCustomer.user.id, partnerSub.id), admin);
    const delivery = outcome.delivery;
    const partnerDelivery = partnerOutcome.delivery;
    const { paymentRoutes } = await import('../../modules/payments/payment.routes.js');
    const { transactionRoutes } = await import('../../modules/transactions/transaction.routes.js');
    const app = new Hono();
    app.route('/api/payments', paymentRoutes);
    app.route('/api/transactions', transactionRoutes);
    app.route('/api/deliveries', deliveryRoutes);
    app.onError(onError);
    const pay = (token: string | undefined, deliveryId = delivery.id, amount = 10) => app.request(
      `/api/deliveries/admin/${deliveryId}/payment`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ amount, paymentMethod: 'cash' }),
      },
    );
    const snapshot = async () => ({
      deliveries: await db.select().from(deliveries).where(eq(deliveries.tenantId, tenantId)).orderBy(deliveries.id),
      transactions: await db.select().from(transactions).where(eq(transactions.tenantId, tenantId)).orderBy(transactions.id),
      balances: await db.select({ id: users.id, balance: users.accountBalance })
        .from(users).where(eq(users.tenantId, tenantId)).orderBy(users.id),
      settlements: await db.select().from(transactionSettlements)
        .where(eq(transactionSettlements.tenantId, tenantId)).orderBy(transactionSettlements.id),
      audits: await db.select().from(deliveryCorrectionAudits)
        .where(eq(deliveryCorrectionAudits.tenantId, tenantId)).orderBy(deliveryCorrectionAudits.id),
      outbox: await db.select().from(invoiceSyncOutbox).where(eq(invoiceSyncOutbox.tenantId, tenantId)).orderBy(invoiceSyncOutbox.id),
    });
    const send = (path: string, token: string, body: object, method = 'POST') => app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    const rejectWithoutWrites = async (request: () => Promise<Response> | Response, status: number) => {
      const before = await snapshot();
      const response = await request();
      expect(response.status, await response.clone().text()).toBe(status);
      expect(await snapshot()).toEqual(before);
    };
    const reject = async (token: string | undefined, status = 403, deliveryId = delivery.id) => {
      const before = await snapshot();
      const response = await pay(token, deliveryId);
      expect(response.status, await response.clone().text()).toBe(status);
      expect(await snapshot()).toEqual(before);
    };

    await reject(undefined, 401);
    await reject(customer.accessToken, 403);
    await reject(supplier.token, 403);
    await reject(partner.token, 403);
    await reject(staleAdmin.token, 403);
    await reject(otherTenant.accessToken, 404);

    const record = (token: string, userId = customer.user.id) =>
      send('/api/payments/admin/record', token, { userId, amount: 5, paymentMethod: 'cash' });
    await db.insert(rolePermissions).values({ tenantId, role: 'delivery_partner', permissions: [PERMISSIONS.DELIVERY_FULFILL] });
    await rejectWithoutWrites(() => record(partner.token, partnerCustomer.user.id), 403);
    await rejectWithoutWrites(() => pay(partner.token, partnerDelivery.id), 403);
    await db.delete(rolePermissions)
      .where(and(eq(rolePermissions.tenantId, tenantId), eq(rolePermissions.role, 'delivery_partner')));
    await rejectWithoutWrites(() => record(partner.token, customer.user.id), 403);
    await rejectWithoutWrites(() => record(staleAdmin.token), 403);
    await rejectWithoutWrites(() => record(reg.accessToken, supplier.id), 404);
    await rejectWithoutWrites(() => record(otherTenant.accessToken), 404);
    await db.update(tenants).set({ isActive: false }).where(eq(tenants.id, tenantId));
    await rejectWithoutWrites(() => record(reg.accessToken), 403);
    await rejectWithoutWrites(() => pay(agent.token), 403);
    await db.update(tenants).set({ isActive: true }).where(eq(tenants.id, tenantId));

    const embedded = () => send('/api/deliveries/admin/outcome', agent.token, {
      ...outcomeInput(customer.user.id, sub.id),
      paymentReceived: { amount: 10, paymentMethod: 'cash' },
    });


    await db.insert(rolePermissions).values({ tenantId, role: 'agent', permissions: [PERMISSIONS.DELIVERY_BOARD_VIEW] });
    await reject(agent.token, 403);
    await db.update(rolePermissions)
      .set({ permissions: [PERMISSIONS.DELIVERY_FULFILL] })
      .where(and(eq(rolePermissions.tenantId, tenantId), eq(rolePermissions.role, 'agent')));
    await rejectWithoutWrites(embedded, 403);
    await db.update(rolePermissions)
      .set({ permissions: [PERMISSIONS.COLLECTION_RECORD] })
      .where(and(eq(rolePermissions.tenantId, tenantId), eq(rolePermissions.role, 'agent')));
    await rejectWithoutWrites(embedded, 403);
    await db.update(users).set({ isActive: false }).where(eq(users.id, agent.id));
    await reject(agent.token, 403);
    await db.update(users).set({ isActive: true }).where(eq(users.id, agent.id));

    const agentPay = await pay(agent.token, delivery.id, 10);
    expect(agentPay.status, await agentPay.clone().text()).toBe(200);
    const agentData = await agentPay.json() as { data: { transaction: { createdById: string }; paymentStatus: string; outstanding: number } };
    expect(agentData.data.transaction.createdById).toBe(agent.id);
    expect(agentData.data.paymentStatus).toBe('partially_paid');
    expect(agentData.data.outstanding).toBe(50);
    const beforeReplay = await snapshot();
    const cached = await pay(agent.token);
    expect(cached.status, await cached.clone().text()).toBe(200);
    expect(await cached.json()).toEqual({ success: true, data: agentData.data });
    expect(await snapshot()).toEqual(beforeReplay);

    // Identical HTTP payloads are eligible for the short response replay.
    await db.update(rolePermissions).set({ permissions: [PERMISSIONS.DELIVERY_FULFILL] })
      .where(and(eq(rolePermissions.tenantId, tenantId), eq(rolePermissions.role, 'agent')));
    await rejectWithoutWrites(() => pay(agent.token), 403);
    await db.update(rolePermissions).set({ permissions: [PERMISSIONS.COLLECTION_RECORD] })
      .where(and(eq(rolePermissions.tenantId, tenantId), eq(rolePermissions.role, 'agent')));
    await db.update(areas).set({ assignedAgentId: partner.id }).where(eq(areas.id, agentArea.id));
    await rejectWithoutWrites(() => pay(agent.token), 403);
    await db.update(areas).set({ assignedAgentId: agent.id }).where(eq(areas.id, agentArea.id));

    const nextDay = toDateOnlyString(new Date(Date.parse(today) + 86_400_000));
    const [pending] = await db.insert(deliveries).values({
      tenantId, customerId: customer.user.id, type: 'subscription', referenceType: 'subscription',
      referenceId: sub.id, deliveryDate: nextDay, deliverySlot: 'morning',
    }).returning();
    const advance = await pay(agent.token, pending.id, 5);
    expect(advance.status, await advance.clone().text()).toBe(200);
    await db.update(rolePermissions).set({ permissions: [
      PERMISSIONS.COLLECTION_RECORD, PERMISSIONS.DELIVERY_FULFILL, PERMISSIONS.DELIVERY_INSTANT,
    ] }).where(and(eq(rolePermissions.tenantId, tenantId), eq(rolePermissions.role, 'agent')));
    await rejectWithoutWrites(() => send('/api/deliveries/admin/outcome', agent.token, {
      ...outcomeInput(customer.user.id, sub.id), deliveryDate: nextDay,
      paymentReceived: { amount: 10, paymentMethod: 'cash' },
    }), 403);

    const instantInput = {
      customerId: customer.user.id,
      deliveryDate: today,
      items: [{ productId: product.id, variantId, productName: product.name, quantity: 1, unitPrice: 60 }],
      idempotencyKey: `a03-instant-${slug}`,
      paymentReceived: { amount: 10, paymentMethod: 'cash' },
    };
    const instant = await send('/api/deliveries/admin/instant', agent.token, instantInput);
    expect(instant.status, await instant.clone().text()).toBe(201);
    await db.update(rolePermissions).set({ permissions: [PERMISSIONS.DELIVERY_INSTANT] })
      .where(and(eq(rolePermissions.tenantId, tenantId), eq(rolePermissions.role, 'agent')));
    await rejectWithoutWrites(() => send('/api/deliveries/admin/instant', agent.token, instantInput), 403);


    const partnerPay = await pay(partner.token, partnerDelivery.id, 20);
    expect(partnerPay.status, await partnerPay.clone().text()).toBe(200);
    const partnerData = await partnerPay.json() as { data: { transaction: { createdById: string }; paymentStatus: string; outstanding: number } };
    expect(partnerData.data.transaction.createdById).toBe(partner.id);
    expect(partnerData.data.paymentStatus).toBe('partially_paid');
    expect(partnerData.data.outstanding).toBe(40);

    const adminPay = await pay(reg.accessToken, delivery.id, 50);
    expect(adminPay.status, await adminPay.clone().text()).toBe(200);
    const adminData = await adminPay.json() as { data: { paymentStatus: string; outstanding: number } };
    expect(adminData.data.paymentStatus).toBe('paid');
    expect(adminData.data.outstanding).toBe(0);

    const currentAdmin = await makeOperator('admin', 7);
    const recorded = await record(currentAdmin.token, partnerCustomer.user.id);
    expect(recorded.status, await recorded.clone().text()).toBe(201);
    const { data: receipt } = await recorded.json() as { data: { id: string; createdById: string } };
    expect(receipt.createdById).toBe(currentAdmin.id);
    const edit = (token: string) => send(`/api/transactions/${receipt.id}`, token, { amount: 6 }, 'PUT');
    await rejectWithoutWrites(() => edit(partner.token), 403);
    await rejectWithoutWrites(() => edit(otherTenant.accessToken), 404);
    const corrected = await edit(currentAdmin.token);
    expect(corrected.status, await corrected.clone().text()).toBe(200);
    await db.update(users).set({ role: 'agent' }).where(eq(users.id, currentAdmin.id));
    await rejectWithoutWrites(() => record(currentAdmin.token, partnerCustomer.user.id), 403);
    await rejectWithoutWrites(() => edit(currentAdmin.token), 403);


    await db.delete(rolePermissions)
      .where(and(eq(rolePermissions.tenantId, tenantId), eq(rolePermissions.role, 'agent')));
    await db.insert(rolePermissions).values({ tenantId, role: 'agent', permissions: DEFAULT_ROLE_PERMISSIONS.agent });
    expect((await db.select().from(rolePermissions)
      .where(and(eq(rolePermissions.tenantId, tenantId), eq(rolePermissions.role, 'agent'))))[0]!.permissions)
      .toContain(PERMISSIONS.COLLECTION_RECORD);
  }, 120_000);
});
