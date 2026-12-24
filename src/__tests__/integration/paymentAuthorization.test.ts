import { expect, it } from 'vitest';
import { dbOnly, tenantSlug } from './helpers.js';

dbOnly('delivery payment authorization', () => {
  it('requires an active assigned role with collection permission and records allowed payments', async () => {
    const { Hono } = await import('hono');
    const { default: jwt } = await import('jsonwebtoken');
    const { and, eq } = await import('drizzle-orm');
    const { db } = await import('../../shared/db/client.js');
    const { areas, deliveries, rolePermissions, transactions, users } = await import('../../shared/db/schema/index.js');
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
    const outcomeInput = (customerId: string, referenceId: string) => ({
      customerId, referenceId, referenceType: 'subscription', type: 'subscription',
      deliveryDate: today, deliverySlot: 'morning', status: 'delivered',
    });
    const outcome = await recordDeliveryOutcome(tenantId, outcomeInput(customer.user.id, sub.id), admin);
    const partnerOutcome = await recordDeliveryOutcome(tenantId, outcomeInput(partnerCustomer.user.id, partnerSub.id), admin);
    const delivery = outcome.delivery;
    const partnerDelivery = partnerOutcome.delivery;
    const app = new Hono();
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
      delivery: (await db.select().from(deliveries).where(eq(deliveries.id, delivery.id)))[0],
      transactions: await db.select().from(transactions)
        .where(and(eq(transactions.tenantId, tenantId), eq(transactions.referenceId, delivery.id))),
      partnerDelivery: (await db.select().from(deliveries).where(eq(deliveries.id, partnerDelivery.id)))[0],
    });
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

    await db.insert(rolePermissions).values({ tenantId, role: 'agent', permissions: [PERMISSIONS.DELIVERY_BOARD_VIEW] });
    await reject(agent.token, 403);
    await db.update(rolePermissions)
      .set({ permissions: [PERMISSIONS.COLLECTION_RECORD] })
      .where(and(eq(rolePermissions.tenantId, tenantId), eq(rolePermissions.role, 'agent')));
    await db.update(users).set({ isActive: false }).where(eq(users.id, agent.id));
    await reject(agent.token, 403);
    await db.update(users).set({ isActive: true }).where(eq(users.id, agent.id));

    const agentPay = await pay(agent.token, delivery.id, 10);
    expect(agentPay.status, await agentPay.clone().text()).toBe(200);
    const agentData = await agentPay.json() as { data: { transaction: { createdById: string }; paymentStatus: string; outstanding: number } };
    expect(agentData.data.transaction.createdById).toBe(agent.id);
    expect(agentData.data.paymentStatus).toBe('partially_paid');
    expect(agentData.data.outstanding).toBe(50);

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

    await db.delete(rolePermissions)
      .where(and(eq(rolePermissions.tenantId, tenantId), eq(rolePermissions.role, 'agent')));
    await db.insert(rolePermissions).values({ tenantId, role: 'agent', permissions: DEFAULT_ROLE_PERMISSIONS.agent });
    expect((await db.select().from(rolePermissions)
      .where(and(eq(rolePermissions.tenantId, tenantId), eq(rolePermissions.role, 'agent'))))[0]!.permissions)
      .toContain(PERMISSIONS.COLLECTION_RECORD);
  }, 120_000);
});
