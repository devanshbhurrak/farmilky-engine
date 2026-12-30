import { expect, it } from 'vitest';
import { dbOnly, tenantSlug } from './helpers.js';

dbOnly('operational delivery authorization', () => {
  it('enforces current roles, permissions and assignment across operational routes', async () => {
    const { Hono } = await import('hono');
    const { Client } = await import('pg');
    const { default: jwt } = await import('jsonwebtoken');
    const { and, eq, sql } = await import('drizzle-orm');
    const { db } = await import('../../shared/db/client.js');
    const { areas, tenants, users, orders, deliveryManifests, manifestEntries, deliveries, subscriptionDeliveries, orderDeliveryAttempts } = await import('../../shared/db/schema/index.js');
    const { env } = await import('../../shared/config/env.js');
    const { onError } = await import('../../shared/middleware/errorHandler.js');
    const { TenantService } = await import('../../modules/tenants/tenant.service.js');
    const { AuthService } = await import('../../modules/users/user.service.js');
    const { createProduct } = await import('../../modules/products/product.service.js');
    const { createSubscription } = await import('../../modules/subscriptions/subscription.service.js');
    const { createAdminOrder } = await import('../../modules/orders/order.service.js');
    const { deliveryRoutes } = await import('../../modules/deliveries/delivery.routes.js');
    const { manifestRoutes } = await import('../../modules/manifests/manifest.routes.js');
    const { subscriptionRoutes } = await import('../../modules/subscriptions/subscription.routes.js');
    const { orderRoutes } = await import('../../modules/orders/order.routes.js');
    const { permissionRoutes } = await import('../../modules/permissions/permission.routes.js');
    const { recordDeliveryOutcome } = await import('../../modules/deliveries/delivery.service.js');
    const { PERMISSIONS, DEFAULT_ROLE_PERMISSIONS } = await import('../../shared/constants/permissions.js');
    const { toDateOnlyString, istToday, addDays } = await import('../../shared/utils/dateUtils.js');
    const slug = tenantSlug();
    const reg = await TenantService.register({
      name: 'A02 Dairy', slug, adminName: 'Admin', adminEmail: `admin-${slug}@test.local`,
      adminPhone: '9876543210', adminPassword: 'password123',
    });
    const tenantId = reg.tenant.id;
    const admin = { id: reg.admin.id, role: 'admin', tenantId };
    const otherTenant = await TenantService.register({
      name: 'A02 Other Dairy', slug: tenantSlug(), adminName: 'Other Admin',
      adminEmail: `other-${slug}@test.local`, adminPhone: '9876543210', adminPassword: 'password123',
    });
    const [customer, otherCustomer] = await Promise.all([
      AuthService.register({ name: 'Assigned customer', phone: '9123000201', password: 'password123', tenantSlug: slug }),
      AuthService.register({ name: 'Other customer', phone: '9123000202', password: 'password123', tenantSlug: slug }),
    ]);
    const makeOperator = async (role: 'agent' | 'delivery_partner' | 'delivery' | 'supplier', index: number) => {
      const [user] = await db.insert(users).values({
        tenantId, name: role, role, phone: '912300021' + index, passwordHash: 'fixture-only', isActive: true,
      }).returning();
      return { id: user.id, role, tenantId, token: jwt.sign({ userId: user.id, role, tenantId }, env.jwtAccessSecret) };
    };
    const agent = await makeOperator('agent', 1);
    const partner = await makeOperator('delivery_partner', 2);
    const personnel = await makeOperator('delivery', 3);
    const supplier = await makeOperator('supplier', 4);
    const [area] = await db.insert(areas).values({ tenantId, name: 'Assigned', assignedAgentId: agent.id }).returning();
    const [otherArea] = await db.insert(areas).values({ tenantId, name: 'Other', assignedAgentId: partner.id }).returning();
    await db.update(users).set({ assignedAreaId: area.id }).where(eq(users.id, customer.user.id));
    await db.update(users).set({ assignedAreaId: otherArea.id }).where(eq(users.id, otherCustomer.user.id));
    const product = await createProduct(tenantId, {
      name: 'Milk', category: 'milk', variants: [{ label: '1L', quantity: 1, unit: 'L', price: 60, stock: 100 }],
    } as never);
    const variantId = (product.variants as Array<{ id: string }>)[0].id;
    const input = { productId: product.id, variantId, quantityPerDelivery: 1, deliverySlot: 'morning' as const };
    const sub = await createSubscription(tenantId, customer.user.id, { ...input, areaId: area.id } as never, admin);
    const otherSub = await createSubscription(tenantId, otherCustomer.user.id, { ...input, areaId: otherArea.id } as never, admin);
    const today = toDateOnlyString(istToday());
    const yesterday = toDateOnlyString(addDays(today, -1));
    const { order } = await createAdminOrder(tenantId, admin.id, {
      userId: customer.user.id, items: [{ productId: product.id, variantId, quantity: 1 }],
      deliveryDate: today, deliverySlot: 'morning', paymentMethod: 'COD', billingMode: 'pay_at_delivery',
    });
    await db.update(orders).set({ assignedAgentId: agent.id, areaId: area.id }).where(eq(orders.id, order.id));
    const app = new Hono();
    app.route('/api/deliveries', deliveryRoutes);
    app.route('/api/manifests', manifestRoutes);
    app.route('/api/subscriptions', subscriptionRoutes);
    app.route('/api/orders', orderRoutes);
    app.route('/api/permissions', permissionRoutes);
    app.onError(onError);
    const call = (path: string, method: string, token?: string, body?: unknown) => app.request('/api' + path, {
      method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const setRole = async (role: 'agent' | 'delivery' | 'delivery_partner', permissions: string[]) => {
      const response = await call('/permissions/roles/' + role, 'PUT', reg.accessToken, { permissions });
      expect(response.status, await response.clone().text()).toBe(200);
    };
    const unified = (customerId: string, referenceId: string, date = today) => ({
      customerId, referenceId, referenceType: 'subscription', type: 'subscription',
      status: 'delivered', deliveryDate: date, deliverySlot: 'morning', scheduledQuantity: 1,
    });
    const snapshot = async () => (await db.execute(sql`
      select jsonb_build_object(
        'subscriptions', (select jsonb_agg(to_jsonb(s) order by s.id) from subscriptions s where s.tenant_id = ${tenantId}),
        'legacy', (select jsonb_agg(to_jsonb(s) order by s.id) from subscription_deliveries s where s.tenant_id = ${tenantId}),
        'deliveries', (select jsonb_agg(to_jsonb(d) order by d.id) from deliveries d where d.tenant_id = ${tenantId}),
        'items', (select jsonb_agg(to_jsonb(i) order by i.id) from delivery_items i join deliveries d on d.id=i.delivery_id where d.tenant_id=${tenantId}),
        'orders', (select jsonb_agg(to_jsonb(o) order by o.id) from orders o where o.tenant_id = ${tenantId}),
        'orderItems', (select jsonb_agg(to_jsonb(i) order by i.id) from order_items i join orders o on o.id=i.order_id where o.tenant_id=${tenantId}),
        'permissions', (select jsonb_agg(to_jsonb(p) order by p.id) from role_permissions p where p.tenant_id=${tenantId}),
        'attempts', (select jsonb_agg(to_jsonb(a) order by a.id) from order_delivery_attempts a join orders o on o.id=a.order_id where o.tenant_id=${tenantId}),
        'manifests', (select jsonb_agg(to_jsonb(m) order by m.id) from delivery_manifests m where m.tenant_id=${tenantId}),
        'entries', (select jsonb_agg(to_jsonb(e) order by e.id) from manifest_entries e where e.tenant_id=${tenantId}),
        'products', (select jsonb_agg(to_jsonb(p) order by p.id) from products p where p.tenant_id=${tenantId}),
        'variants', (select jsonb_agg(to_jsonb(v) order by v.id) from product_variants v where v.tenant_id=${tenantId}),
        'transactions', (select jsonb_agg(to_jsonb(t) order by t.id) from transactions t where t.tenant_id=${tenantId}),
        'transactionItems', (select jsonb_agg(to_jsonb(i) order by i.id) from transaction_items i join transactions t on t.id=i.transaction_id where t.tenant_id=${tenantId}),
        'settlements', (select jsonb_agg(to_jsonb(s) order by s.id) from transaction_settlements s where s.tenant_id=${tenantId}),
        'slots', (select jsonb_agg(to_jsonb(s) order by s.id) from subscription_slots s where s.tenant_id=${tenantId}),
        'balances', (select jsonb_agg(jsonb_build_array(u.id,u.account_balance) order by u.id) from users u where u.tenant_id=${tenantId}),
        'audit', (select jsonb_agg(to_jsonb(c) order by c.id) from subscription_changes c where c.tenant_id=${tenantId}),
        'notifications', (select jsonb_agg(to_jsonb(n) order by n.id) from whatsapp_notifications n where n.tenant_id=${tenantId})
      ) as state
    `)).rows[0].state;
    const reject = async (path: string, method: string, token: string | undefined, body: unknown, status = 403) => {
      const before = await snapshot();
      const res = await call(path, method, token, body);
      expect(res.status, path + ': ' + await res.clone().text()).toBe(status);
      expect(await snapshot()).toEqual(before);
    };
    const actions = [
      ['/subscriptions/' + sub.id + '/delivery-outcome', 'POST', { status: 'delivered', deliveryDate: today, slot: 'morning' }],
      ['/subscriptions/' + sub.id + '/mark-delivered', 'POST', undefined],
      ['/subscriptions/admin/' + sub.id + '/delivery-outcome', 'POST', { status: 'delivered', deliveryDate: today, slot: 'morning' }],
      ['/orders/admin/' + order.id + '/delivery-outcome', 'POST', { status: 'delivered' }],
      ['/orders/admin/' + order.id + '/status', 'PUT', { status: 'delivered' }],
      ['/deliveries/admin/outcome', 'POST', unified(customer.user.id, sub.id)],
    ] as const;
    for (const [path, method, body] of actions) {
      for (const token of [customer.accessToken, supplier.token, partner.token, personnel.token]) {
        await reject(path, method, token, body);
      }
      await reject(path, method, undefined, body, 401);
    }
    await reject('/deliveries/admin/outcome', 'POST', otherTenant.accessToken, unified(customer.user.id, sub.id), 404);
    await reject('/orders/admin/' + order.id + '/delivery-outcome', 'POST', otherTenant.accessToken, { status: 'delivered' }, 404);
    await reject('/deliveries/admin/outcome', 'POST', agent.token, unified(customer.user.id, otherSub.id));
    await reject('/deliveries/admin/outcome', 'POST', agent.token, unified(otherCustomer.user.id, otherSub.id));
    await reject('/deliveries/admin/instant', 'POST', agent.token, {
      customerId: customer.user.id, deliveryDate: today, items: [{ productId: product.id, variantId, productName: 'Milk', quantity: 1, unitPrice: 60 }],
    });
    await reject('/deliveries/admin/unconfirmed/confirm', 'POST', agent.token, {});
    await reject('/deliveries/admin/mark-missed', 'POST', agent.token, { beforeDate: today });
    for (const token of [customer.accessToken, supplier.token]) {
      await reject('/deliveries/admin', 'GET', token, undefined);
      await reject('/deliveries/admin/session-state', 'GET', token, undefined);
      await reject('/subscriptions/admin/delivery-board', 'GET', token, undefined);
    }
    const initialBoard = await call('/subscriptions/admin/delivery-board?date=' + today, 'GET', agent.token);
    expect(initialBoard.status, await initialBoard.clone().text()).toBe(200);
    expect(await initialBoard.text()).not.toContain(otherSub.id);
    await setRole('agent', [PERMISSIONS.DELIVERY_BOARD_VIEW, PERMISSIONS.MANIFEST_UPDATE]);
    await reject('/deliveries/admin/outcome', 'POST', agent.token, unified(customer.user.id, sub.id));
    await setRole('agent', [PERMISSIONS.DELIVERY_BOARD_VIEW, PERMISSIONS.DELIVERY_FULFILL]);
    const permissionDate = toDateOnlyString(addDays(today, -5));
    const [permissionManifest] = await db.insert(deliveryManifests).values({
      tenantId, areaId: area.id, agentId: agent.id, manifestDate: permissionDate, deliverySlot: 'morning', status: 'active',
    }).returning();
    const [permissionEntry] = await db.insert(manifestEntries).values({
      tenantId, manifestId: permissionManifest.id, entryType: 'subscription', referenceId: sub.id,
      subscriptionId: sub.id, customerId: customer.user.id, customerName: 'Assigned customer',
      productLabel: 'Milk', quantity: '1', unit: 'L',
    }).returning();
    await reject('/manifests/' + permissionManifest.id + '/entries/' + permissionEntry.id, 'PUT', agent.token,
      { status: 'delivered' });
    await setRole('agent', [PERMISSIONS.DELIVERY_BOARD_VIEW]);
    await reject('/deliveries/admin/outcome', 'POST', agent.token, unified(customer.user.id, sub.id));
    await reject('/manifests/' + permissionManifest.id + '/entries/' + permissionEntry.id, 'PUT', agent.token,
      { status: 'failed', failureReason: 'not attempted' });
    await setRole('agent', [PERMISSIONS.DELIVERY_BOARD_VIEW, PERMISSIONS.DELIVERY_FULFILL, PERMISSIONS.MANIFEST_UPDATE]);
    const manifestCompletion = await call('/manifests/' + permissionManifest.id + '/entries/' + permissionEntry.id,
      'PUT', agent.token, { status: 'failed', failureReason: 'not attempted' });
    expect(manifestCompletion.status, await manifestCompletion.clone().text()).toBe(200);
    const [completedEntry] = await db.select().from(manifestEntries).where(eq(manifestEntries.id, permissionEntry.id));
    expect(completedEntry.status).toBe('failed');
    await setRole('agent', DEFAULT_ROLE_PERMISSIONS.agent);
    const generated = await db.select().from(deliveries).where(and(eq(deliveries.tenantId, tenantId), eq(deliveries.deliveryDate, today)));
    expect(generated.map(row => row.referenceId)).toEqual([sub.id]);
    const partnerResult = await call('/subscriptions/' + otherSub.id + '/mark-delivered', 'POST', partner.token);
    expect(partnerResult.status, await partnerResult.clone().text()).toBe(201);
    const beforeConcurrent = await snapshot();
    const beforeStock = await db.execute(sql`select stock from product_variants where id = ${variantId}`);
    const beforeBalance = await db.execute(sql`select account_balance from users where id = ${customer.user.id}`);
    // Hold the reference lock until both independent HTTP transactions are
    // observed waiting behind this PostgreSQL backend. Row locks can queue
    // the second request behind the first waiter rather than the lock holder.
    const barrier = new Client({ connectionString: process.env.DATABASE_URL });
    await barrier.connect();
    let requests: Promise<Response>[] = [];
    try {
      await barrier.query('BEGIN');
      await barrier.query('select id from subscriptions where id = $1 for update', [sub.id]);
      const blockerPid = Number((await barrier.query('select pg_backend_pid() as pid')).rows[0].pid);
      requests = [
        Promise.resolve(call('/deliveries/admin/outcome', 'POST', agent.token, { ...unified(customer.user.id, sub.id), notes: 'request a' })),
        Promise.resolve(call('/deliveries/admin/outcome', 'POST', agent.token, { ...unified(customer.user.id, sub.id), notes: 'request b' })),
      ];
      const deadline = Date.now() + 15_000;
      let blocked = 0;
      while (Date.now() < deadline && blocked < 2) {
        const observed = await barrier.query(
          `with recursive wait_edges as (
             select pid, unnest(pg_blocking_pids(pid)) as blocker
             from pg_stat_activity
             where datname = current_database() and wait_event_type = 'Lock'
           ), waiters(pid) as (
             select pid from wait_edges where blocker = $1
             union
             select edge.pid from wait_edges edge join waiters on edge.blocker = waiters.pid
           )
           select count(*)::int as waiting from waiters`,
          [blockerPid],
        );
        blocked = Number(observed.rows[0].waiting);
        if (blocked < 2) await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(blocked, 'two requests must wait on the same locked reference').toBe(2);
    } finally {
      await barrier.query('ROLLBACK');
      await barrier.end();
    }
    const parallel = await Promise.all(requests);
    expect(parallel.map(r => r.status).sort(), (await Promise.all(parallel.map(r => r.clone().text()))).join(' | ')).toEqual([201, 409]);
    expect((await parallel.find(r => r.status === 409)!.json() as { code: string }).code).toBe('DELIVERY_ALREADY_COMPLETED');
    const delivered = await parallel.find(r => r.status === 201)!.json() as { data: { delivery: { id: string; version: number } } };
    const id = delivered.data.delivery.id;
    const winnerNotes = parallel[0].status === 201 ? 'request a' : 'request b';
    const afterConcurrent = await snapshot();
    expect((await call('/deliveries/admin/outcome', 'POST', agent.token, { ...unified(customer.user.id, sub.id), notes: winnerNotes })).status).toBe(201);
    expect(await snapshot()).toEqual(afterConcurrent);
    const matching = await db.select().from(deliveries).where(and(eq(deliveries.tenantId, tenantId), eq(deliveries.referenceId, sub.id), eq(deliveries.deliveryDate, today)));
    expect(matching).toHaveLength(1);
    expect(matching[0].status).toBe('delivered');
    expect(matching[0].notes).toBe(winnerNotes);
    const chargeRows = await db.execute(sql`select t.id, t.amount, count(i.id)::int as items from transactions t
      left join transaction_items i on i.transaction_id = t.id
      where t.tenant_id = ${tenantId} and t.reference_type = 'delivery' and t.reference_id = ${id}
        and t.entry_type = 'debit' and t.status = 'active'
      group by t.id`);
    expect(chargeRows.rows).toHaveLength(1);
    expect(Number(chargeRows.rows[0].amount)).toBe(60);
    expect(Number(chargeRows.rows[0].items)).toBe(1);
    const deliveryItemRows = await db.execute(sql`select count(*)::int as items from delivery_items where delivery_id = ${id}`);
    expect(Number(deliveryItemRows.rows[0].items)).toBe(1);
    const afterStock = await db.execute(sql`select stock from product_variants where id = ${variantId}`);
    expect(Number(afterStock.rows[0].stock)).toBe(Number(beforeStock.rows[0].stock) - 1);
    const afterBalance = await db.execute(sql`select account_balance from users where id = ${customer.user.id}`);
    expect(Number(afterBalance.rows[0].account_balance)).toBe(Number(beforeBalance.rows[0].account_balance) + 60);
    expect((afterConcurrent as { settlements?: unknown }).settlements).toEqual((beforeConcurrent as { settlements?: unknown }).settlements);
    await reject('/subscriptions/' + sub.id + '/mark-delivered', 'POST', agent.token, undefined, 409);
    await reject('/deliveries/admin/outcome', 'POST', partner.token, unified(otherCustomer.user.id, otherSub.id), 409);
    for (const [path, method, body] of [
      ['/deliveries/admin/' + id + '/correct', 'PATCH', { status: 'failed', expectedVersion: delivered.data.delivery.version }],
      ['/deliveries/admin/' + id + '/cancel', 'POST', { reason: 'cancel' }],
      ['/deliveries/admin/' + id + '/reschedule', 'POST', { reason: 'reschedule', newDeliveryDate: today }],
    ] as const) await reject(path, method, agent.token, body);
    expect((await call('/deliveries/admin/' + id, 'GET', agent.token)).status).toBe(200);
    await reject('/deliveries/admin/' + id, 'GET', partner.token, undefined);
    const list = await call('/deliveries/admin', 'GET', partner.token);
    expect(list.status).toBe(200);
    expect(await list.text()).not.toContain(id);
    const board = await call('/subscriptions/admin/delivery-board?date=' + today, 'GET', partner.token);
    expect(board.status, await board.clone().text()).toBe(200);
    expect(await board.text()).not.toContain(sub.id);
    await db.update(areas).set({ assignedAgentId: personnel.id }).where(eq(areas.id, area.id));
    // A previously cached response can no longer be replayed by the former assignee.
    await reject('/deliveries/admin/outcome', 'POST', agent.token, { ...unified(customer.user.id, sub.id), notes: winnerNotes });
    await setRole('delivery', [PERMISSIONS.DELIVERY_BOARD_VIEW]);
    await reject('/deliveries/admin/outcome', 'POST', personnel.token, unified(customer.user.id, sub.id, yesterday));
    await setRole('delivery', DEFAULT_ROLE_PERMISSIONS.delivery);
    const personnelResult = await call('/deliveries/admin/outcome', 'POST', personnel.token, unified(customer.user.id, sub.id, yesterday));
    expect(personnelResult.status, await personnelResult.clone().text()).toBe(201);
    await db.update(users).set({ isActive: false }).where(eq(users.id, personnel.id));
    await reject('/deliveries/admin/outcome', 'POST', personnel.token, unified(customer.user.id, sub.id, yesterday));
    // Explicit order assignment remains authoritative after the area assignment changes.
    const orderResult = await call('/orders/admin/' + order.id + '/delivery-outcome', 'POST', agent.token, { status: 'delivered' });
    expect(orderResult.status, await orderResult.clone().text()).toBe(200);
    await reject('/orders/admin/' + order.id + '/delivery-outcome', 'POST', agent.token, { status: 'failed' }, 409);
    const completedOrderOutcome = {
      customerId: customer.user.id, type: 'order', referenceType: 'order', referenceId: order.id,
      deliveryDate: today, deliverySlot: 'morning', status: 'failed', reason: 'incorrect alternate outcome',
    };
    await reject('/deliveries/admin/outcome', 'POST', agent.token, completedOrderOutcome, 409);
    await reject('/deliveries/admin/outcome', 'POST', partner.token, completedOrderOutcome);
    // A manifest assignment authorizes only the entry and date it actually covers.
    const past = toDateOnlyString(addDays(today, -3));
    const [manifest] = await db.insert(deliveryManifests).values({
      tenantId, areaId: area.id, agentId: partner.id, manifestDate: past, deliverySlot: 'morning', status: 'active',
    }).returning();
    await db.insert(manifestEntries).values({
      tenantId, manifestId: manifest.id, entryType: 'subscription', referenceId: sub.id,
      subscriptionId: sub.id, customerId: customer.user.id, customerName: 'Assigned customer',
      productLabel: 'Milk', quantity: '1', unit: 'L',
    });
    const manifestOutcome = await call('/subscriptions/admin/' + sub.id + '/delivery-outcome', 'POST', partner.token, {
      deliveryDate: past, slot: 'morning', status: 'failed', reason: 'not attempted',
    });
    expect(manifestOutcome.status, await manifestOutcome.clone().text()).toBe(201);
    await reject('/subscriptions/admin/' + sub.id + '/delivery-outcome', 'POST', partner.token, {
      deliveryDate: toDateOnlyString(addDays(today, -4)), slot: 'morning', status: 'failed', reason: 'not attempted',
    });
    // Explicit capability grants retain sensitive operations for assigned staff.
    const configured = [...DEFAULT_ROLE_PERMISSIONS.delivery_partner, PERMISSIONS.DELIVERY_INSTANT,
      PERMISSIONS.DELIVERY_CORRECT, PERMISSIONS.DELIVERY_CANCEL, PERMISSIONS.DELIVERY_RESCHEDULE, PERMISSIONS.DELIVERY_CONFIRM];
    expect((await call('/permissions/roles/delivery_partner', 'PUT', reg.accessToken, { permissions: configured })).status).toBe(200);
    const instantBody = { customerId: otherCustomer.user.id, deliveryDate: today,
      items: [{ productId: product.id, variantId, productName: 'Milk', quantity: 1, unitPrice: 60 }] };
    const instant = await call('/deliveries/admin/instant', 'POST', partner.token, instantBody);
    expect(instant.status, await instant.clone().text()).toBe(201);
    await reject('/deliveries/admin/instant', 'POST', partner.token, { ...instantBody, customerId: customer.user.id });
    const scopedBoard = await call('/subscriptions/admin/delivery-board?date=' + today, 'GET', partner.token);
    expect(scopedBoard.status, await scopedBoard.clone().text()).toBe(200);
    const scopedBoardData = await scopedBoard.json() as { data: { summary: { deliveredLiters: number } } };
    expect(scopedBoardData.data.summary.deliveredLiters).toBe(2);
    const pendingDate = toDateOnlyString(addDays(today, -2));
    const assignedPending = await recordDeliveryOutcome(tenantId, { ...unified(otherCustomer.user.id, otherSub.id, pendingDate), type: 'subscription', referenceType: 'subscription', deliverySlot: 'morning', status: 'pending' }, admin);
    const unassignedPending = await recordDeliveryOutcome(tenantId, { ...unified(customer.user.id, sub.id, pendingDate), type: 'subscription', referenceType: 'subscription', deliverySlot: 'morning', status: 'pending' }, admin);
    const pendingCorrection = await call(`/deliveries/admin/${assignedPending.delivery.id}/correct`, 'PATCH', reg.accessToken, {
      expectedVersion: assignedPending.delivery.version, status: 'failed', reason: 'must use fulfillment first',
    });
    expect(pendingCorrection.status).toBe(409);
    expect(await pendingCorrection.text()).toContain('Record a delivery outcome before correcting it');
    const [afterPendingCorrection] = await db.select().from(deliveries).where(eq(deliveries.id, assignedPending.delivery.id));
    expect(afterPendingCorrection).toMatchObject({ status: 'pending', version: assignedPending.delivery.version });
    const unconfirmed = await call('/deliveries/admin/unconfirmed', 'GET', partner.token);
    expect(unconfirmed.status).toBe(200);
    expect(await unconfirmed.clone().text()).toContain(assignedPending.delivery.id);
    expect(await unconfirmed.text()).not.toContain(unassignedPending.delivery.id);
    await setRole('delivery_partner', configured.filter(permission => permission !== PERMISSIONS.DELIVERY_FULFILL));
    await reject('/deliveries/admin/unconfirmed/confirm', 'POST', partner.token, { days: 2 });
    await setRole('delivery_partner', configured.filter(permission => permission !== PERMISSIONS.DELIVERY_CONFIRM));
    await reject('/deliveries/admin/unconfirmed/confirm', 'POST', partner.token, { days: 2 });
    await setRole('delivery_partner', configured);
    const confirmation = await call('/deliveries/admin/unconfirmed/confirm', 'POST', partner.token, { days: 2 });
    expect(confirmation.status, await confirmation.clone().text()).toBe(200);
    const [stillPending] = await db.select().from(deliveries).where(eq(deliveries.id, unassignedPending.delivery.id));
    const [nowConfirmed] = await db.select().from(deliveries).where(eq(deliveries.id, assignedPending.delivery.id));
    expect(stillPending.status).toBe('pending');
    expect(nowConfirmed.status).toBe('delivered');
    await reject('/deliveries/admin/' + unassignedPending.delivery.id + '/cancel', 'POST', partner.token, { reason: 'outside assignment' });
    await reject('/deliveries/admin/' + unassignedPending.delivery.id + '/reschedule', 'POST', partner.token, { reason: 'outside assignment', newDeliveryDate: today });
    await reject('/deliveries/admin/' + id + '/correct', 'PATCH', partner.token, { expectedVersion: delivered.data.delivery.version, status: 'failed' });
    // A revoked administrator token cannot regrant its own delivery permission.
    await db.update(users).set({ role: 'agent' }).where(eq(users.id, admin.id));
    await reject('/permissions/roles/agent', 'PUT', reg.accessToken, { permissions: configured });
    await reject('/permissions/roles', 'GET', reg.accessToken, undefined);
    await reject('/deliveries/admin/' + id, 'GET', reg.accessToken, undefined);
    await db.update(users).set({ role: 'admin' }).where(eq(users.id, admin.id));
    const adminDetail = await call('/deliveries/admin/' + id, 'GET', reg.accessToken);
    expect(adminDetail.status).toBe(200);
    const correction = await call('/deliveries/admin/' + id + '/correct', 'PATCH', reg.accessToken, {
      expectedVersion: delivered.data.delivery.version, status: 'failed', reason: 'admin override',
    });
    expect(correction.status, await correction.clone().text()).toBe(200);
    const walkIn = await call('/deliveries/admin/instant', 'POST', partner.token, {
      ...instantBody, customerId: undefined, newCustomer: { name: 'Walk-in', phone: '9123000220' },
    });
    expect(walkIn.status, await walkIn.clone().text()).toBe(201);
    const { data: walkInData } = await walkIn.json() as { data: { customerId: string } };
    const [walkInCustomer] = await db.select().from(users).where(eq(users.id, walkInData.customerId));
    expect(walkInCustomer.assignedAreaId).toBe(otherArea.id);
    await reject('/deliveries/admin/instant', 'POST', partner.token, {
      ...instantBody, customerId: undefined, newCustomer: { name: 'Outside', assignedAreaId: area.id },
    });
    // End-of-day failure processing retains its explicit internal path.
    const newSub = await createSubscription(tenantId, walkInCustomer.id, { ...input, areaId: otherArea.id } as never, admin);
    const { order: pendingOrder } = await createAdminOrder(tenantId, admin.id, {
      userId: walkInCustomer.id, items: [{ productId: product.id, variantId, quantity: 1 }],
      deliveryDate: today, deliverySlot: 'morning', paymentMethod: 'COD', billingMode: 'pay_at_delivery',
    });
    const [todayManifest] = await db.insert(deliveryManifests).values({
      tenantId, areaId: otherArea.id, agentId: partner.id, manifestDate: today, deliverySlot: 'morning', status: 'active',
    }).returning();
    await db.insert(manifestEntries).values([
      { tenantId, manifestId: todayManifest.id, entryType: 'subscription', referenceId: newSub.id,
        subscriptionId: newSub.id, customerId: walkInCustomer.id, customerName: 'Walk-in', productLabel: 'Milk', quantity: '1', unit: 'L' },
      { tenantId, manifestId: todayManifest.id, entryType: 'order', referenceId: pendingOrder.id,
        orderId: pendingOrder.id, customerId: walkInCustomer.id, customerName: 'Walk-in', productLabel: 'Milk', quantity: '1', unit: 'L' },
    ]);
    const { endOfDayProcessor } = await import('../../shared/jobs/processors/endOfDay.js');
    await endOfDayProcessor({ tenantId });
    const [legacyFailure] = await db.select().from(subscriptionDeliveries).where(eq(subscriptionDeliveries.subscriptionId, newSub.id));
    const [orderFailure] = await db.select().from(orderDeliveryAttempts).where(eq(orderDeliveryAttempts.orderId, pendingOrder.id));
    expect(legacyFailure).toMatchObject({ status: 'failed', handledById: null });
    expect(orderFailure).toMatchObject({ status: 'failed', handledById: null });
    const completed = await db.select().from(manifestEntries).where(eq(manifestEntries.manifestId, todayManifest.id));
    expect(completed.map(entry => entry.status)).toEqual(['failed', 'failed']);
    await db.update(tenants).set({ isActive: false }).where(eq(tenants.id, tenantId));
    await reject('/deliveries/admin/' + id, 'GET', reg.accessToken, undefined);
    await reject('/permissions/roles', 'GET', reg.accessToken, undefined);
    await reject('/permissions/roles/agent', 'PUT', reg.accessToken, { permissions: configured });
  }, 180_000);
});
