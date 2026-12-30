import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import jwt from 'jsonwebtoken';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { dbOnly } from './helpers.js';

const effects = vi.hoisted(() => ({
  clock: undefined as Date | undefined,
  invoice: vi.fn(),
  notification: vi.fn(),
  cache: vi.fn(),
}));
vi.mock('../../shared/utils/dateUtils.js', async importOriginal => {
  const real = await importOriginal<typeof import('../../shared/utils/dateUtils.js')>();
  return { ...real, istToday: () => effects.clock ?? real.istToday() };
});
vi.mock('../../shared/services/invoiceService.js', async importOriginal => {
  const real = await importOriginal<typeof import('../../shared/services/invoiceService.js')>();
  return { ...real, syncInvoiceStatusAfterPayment: async (...args: Parameters<typeof real.syncInvoiceStatusAfterPayment>) => {
    await effects.invoice(...args);
    return real.syncInvoiceStatusAfterPayment(...args);
  } };
});
vi.mock('../../modules/whatsapp/whatsapp.service.js', async importOriginal => {
  const real = await importOriginal<typeof import('../../modules/whatsapp/whatsapp.service.js')>();
  return { ...real, enqueueWhatsAppNotification: async (...args: Parameters<typeof real.enqueueWhatsAppNotification>) => {
    effects.notification(...args);
    return real.enqueueWhatsAppNotification(...args);
  } };
});
vi.mock('../../modules/admin/admin.service.js', async importOriginal => {
  const real = await importOriginal<typeof import('../../modules/admin/admin.service.js')>();
  return { ...real, invalidateAdminDashboardCache: async (...args: Parameters<typeof real.invalidateAdminDashboardCache>) => {
    effects.cache(...args);
    return real.invalidateAdminDashboardCache(...args);
  } };
});

const load = async () => ({
  ...(await import('../../shared/db/schema/index.js')),
  ...(await import('../../shared/db/client.js')),
  ...(await import('../../shared/db/transaction.js')),
  ...(await import('../../shared/config/env.js')),
  ...(await import('../../modules/transactions/transaction.service.js')),
  ...(await import('../../modules/payments/payment.routes.js')),
  ...(await import('../../modules/deliveries/delivery.routes.js')),
  ...(await import('../../shared/middleware/errorHandler.js')),
  ...(await import('../../modules/payments/payment.operation.js')),
});

dbOnly('keyed customer and delivery collection routes', () => {
  let m: Awaited<ReturnType<typeof load>>;
  const app = new Hono();
  beforeAll(async () => {
    m = await load();
    app.route('/api/payments', m.paymentRoutes);
    app.route('/api/deliveries', m.deliveryRoutes);
    app.onError(m.onError);
    await m.db.execute(sql`create function f05_g3_pause_operation() returns trigger language plpgsql as $$
      begin
        if new.key like 'gate3-barrier-%' then
          perform pg_advisory_xact_lock(hashtextextended('gate3-test:' || new.key, 0));
        end if;
        return new;
      end $$`);
    await m.db.execute(sql`create trigger f05_g3_pause_operation before insert on payment_operations
      for each row execute function f05_g3_pause_operation()`);
  });
  afterAll(async () => {
    await m.db.execute(sql`drop trigger if exists f05_g3_pause_operation on payment_operations`);
    await m.db.execute(sql`drop function if exists f05_g3_pause_operation()`);
  });

  async function fixture() {
    const [tenant] = await m.db.insert(m.tenants).values({ name: 'F05 collection', slug: randomUUID() }).returning();
    const tenantId = tenant.id;
    async function actor(role: 'admin' | 'delivery_partner' | 'customer', phone: string) {
      const [account] = await m.db.insert(m.users).values({ tenantId, name: role, role, phone, passwordHash: 'fixture-only' }).returning();
      return { id: account.id, token: jwt.sign({ userId: account.id, role, tenantId }, m.env.jwtAccessSecret) };
    }
    const admin = await actor('admin', '9123456780');
    const secondAdmin = await actor('admin', '9123456781');
    const agent = await actor('delivery_partner', '9123456782');
    const customer = await actor('customer', '9123456783');
    const other = await actor('customer', '9123456784');
    const [area] = await m.db.insert(m.areas).values({ tenantId, name: 'F05 area', assignedAgentId: agent.id }).returning();
    await m.db.update(m.users).set({ assignedAreaId: area.id }).where(eq(m.users.id, customer.id));
    const [first, second, pending, unassigned] = await m.db.insert(m.deliveries).values([
      { tenantId, customerId: customer.id, type: 'instant', status: 'delivered', deliveryDate: '2026-11-01', totalAmount: '100' },
      { tenantId, customerId: customer.id, type: 'instant', status: 'delivered', deliveryDate: '2026-11-02', totalAmount: '100' },
      { tenantId, customerId: customer.id, type: 'instant', status: 'pending', deliveryDate: '2026-11-03' },
      { tenantId, customerId: other.id, type: 'instant', status: 'delivered', deliveryDate: '2026-11-01', totalAmount: '100' },
    ]).returning();
    for (const delivery of [first, second, unassigned]) {
      await m.transactionService.createTransaction({
        tenantId, entryType: 'debit', txnType: 'delivery', partyType: 'customer',
        partyId: delivery.customerId, referenceType: 'delivery', referenceId: delivery.id,
        amount: 100, effectiveDate: delivery.deliveryDate, description: 'Fixture charge', createdById: admin.id,
      });
    }
    return { tenantId, admin, secondAdmin, agent, customer, other, first, second, pending, unassigned, area };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;

  function request(path: string, token: string, key: string | undefined, body: object) {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    if (key !== undefined) headers['Idempotency-Key'] = key;
    return app.request(path, { method: 'POST', headers, body: JSON.stringify(body) });
  }
  const record = (f: Fixture, key: string | undefined, patch = {}, token = f.admin.token) =>
    request('/api/payments/admin/record', token, key, { userId: f.customer.id, amount: 10, ...patch });
  const collect = (f: Fixture, key: string | undefined, patch = {}, deliveryId = f.first.id, token = f.agent.token) =>
    request(`/api/deliveries/admin/${deliveryId}/payment`, token, key, { amount: 10, paymentMethod: 'cash', ...patch });

  async function snapshot(tenantId: string) {
    const tables = ['transactions', 'transaction_settlements', 'deliveries', 'payment_operations',
      'invoices', 'delivery_correction_audits', 'invoice_sync_outbox', 'whatsapp_notifications'];
    const { rows } = await m.db.execute(sql`select
      ${sql.join(tables.map(table => sql`(select coalesce(jsonb_agg(to_jsonb(t) order by t.id), '[]')
        from ${sql.identifier(table)} t where t.tenant_id = ${tenantId}) as ${sql.identifier(table)}`), sql`, `)},
      (select jsonb_agg(jsonb_build_array(id, account_balance) order by id) from users where tenant_id = ${tenantId}) as balances,
      (select coalesce(jsonb_agg(to_jsonb(c) order by c.id), '[]') from transaction_counters c
        where split_part(c.id, ':', 1) = ${tenantId}) as counters,
      (select coalesce(jsonb_agg(to_jsonb(i) order by i.id), '[]') from transaction_items i
        join transactions t on t.id = i.transaction_id where t.tenant_id = ${tenantId}) as items`);
    return rows[0]!;
  }

  async function unchanged(f: Fixture, action: () => Response | Promise<Response>, status: number, code?: string) {
    const before = await snapshot(f.tenantId);
    const response = await action();
    expect(response.status, await response.clone().text()).toBe(status);
    if (code) expect(await response.json()).toMatchObject({ code });
    expect(await snapshot(f.tenantId)).toEqual(before);
  }

  async function json(response: Response, status: number) {
    expect(response.status, await response.clone().text()).toBe(status);
    return response.json() as Promise<{ data: Record<string, any> }>;
  }

  it('records one FIFO receipt, replays the exact response across a date boundary, and preserves the public receipt fields', async () => {
    const f = await fixture();
    const key = randomUUID();
    const command = { transactionId: 'Reference-1', notes: 'Private note' };
    try {
      effects.clock = new Date('2026-11-07T12:00:00Z');
      const first = await json(await record(f, key, command), 201);
      expect(first.data).toMatchObject({ receivedDate: '2026-11-07', paymentRef: 'Reference-1', notes: 'Private note' });
      const stored = await snapshot(f.tenantId);
      expect(JSON.stringify(stored.payment_operations)).not.toMatch(/Reference-1|Private note/);
      const receiptSettlements = (stored.transaction_settlements as { settlement_txn_id: string; amount: number }[])
        .filter(row => row.settlement_txn_id === first.data.id);
      expect(receiptSettlements).toEqual([expect.objectContaining({ amount: 10 })]);
      effects.clock = new Date('2026-11-08T12:00:00Z');
      expect(await json(await record(f, key, { paymentRef: 'Reference-1', notes: 'Private note' }), 201)).toEqual(first);
      expect(await snapshot(f.tenantId)).toEqual(stored);
      await unchanged(f, () => record(f, key, { ...command, receivedDate: '2026-11-07' }), 409, 'IDEMPOTENCY_KEY_CONFLICT');
      const unkeyed = await json(await record(f, undefined, command), 201);
      expect(Object.keys(first.data).sort()).toEqual(Object.keys(unkeyed.data).sort());
      expect(unkeyed.data.id).not.toBe(first.data.id);
    } finally {
      effects.clock = undefined;
    }
  });

  it('enforces customer, actor, tenant, operation, and amount identity without financial writes on denial', async () => {
    const f = await fixture();
    const foreign = await fixture();
    const key = randomUUID();
    await json(await record(f, key), 201);
    await unchanged(f, () => record(f, key, { amount: 11 }), 409, 'IDEMPOTENCY_KEY_CONFLICT');
    await unchanged(f, () => record(f, key, { userId: f.other.id }), 409, 'IDEMPOTENCY_KEY_CONFLICT');
    await unchanged(f, () => collect(f, key, {}, f.first.id, f.admin.token), 409, 'IDEMPOTENCY_KEY_CONFLICT');
    await unchanged(f, () => record(f, key, {}, f.secondAdmin.token), 403);
    await unchanged(f, () => record(f, key, { userId: foreign.customer.id }), 404);
    await unchanged(f, () => record(f, 'invalid key'), 400, 'INVALID_IDEMPOTENCY_KEY');
    await unchanged(f, () => record(f, key, {}, f.agent.token), 403);
    await unchanged(f, () => record(f, key, { userId: f.other.id }, f.agent.token), 403);
    await m.db.insert(m.rolePermissions).values({ tenantId: f.tenantId, role: 'delivery_partner', permissions: [] });
    await unchanged(f, () => record(f, key, {}, f.agent.token), 403);
    await m.db.update(m.users).set({ isActive: false }).where(eq(m.users.id, f.customer.id));
    await unchanged(f, () => record(f, key), 404);
    await m.db.update(m.users).set({ isActive: true }).where(eq(m.users.id, f.customer.id));
    await m.db.update(m.users).set({ isActive: false }).where(eq(m.users.id, f.admin.id));
    await unchanged(f, () => record(f, key), 403);
    await json(await record(foreign, key), 201);
  });

  it('replays standalone collection without new settlements or status changes and preserves partial, paid, and advance behavior', async () => {
    const f = await fixture();
    const key = randomUUID();
    const response = await json(await collect(f, key), 200);
    expect(response.data).toMatchObject({ paymentStatus: 'partially_paid', outstanding: 90 });
    expect(response.data.transaction.description).toBe('Payment for delivery 2026-11-01');
    const saved = await snapshot(f.tenantId);
    expect(await json(await collect(f, key), 200)).toEqual(response);
    expect(await snapshot(f.tenantId)).toEqual(saved);
    const unkeyed = await json(await collect(f, undefined, { amount: 90 }), 200);
    expect(unkeyed.data).toMatchObject({ paymentStatus: 'paid', outstanding: 0 });
    expect(Object.keys(response.data.transaction).sort()).toEqual(Object.keys(unkeyed.data.transaction).sort());
    expect((await json(await collect(f, randomUUID(), {}, f.pending.id), 200)).data)
      .toMatchObject({ paymentStatus: 'partially_paid', outstanding: 0 });
  });

  it.each(['customer', 'delivery'] as const)('bypasses an existing unkeyed cache entry for a new keyed %s action', async kind => {
    const f = await fixture();
    const send = (key?: string) => kind === 'customer' ? record(f, key) : collect(f, key);
    const status = kind === 'customer' ? 201 : 200;
    const unkeyed = await json(await send(), status);
    const key = randomUUID();
    const keyed = await json(await send(key), status);
    const receipt = (data: Record<string, any>) => kind === 'customer' ? data.id : data.transaction.id;
    expect(receipt(keyed.data)).not.toBe(receipt(unkeyed.data));
    expect(await json(await send(key), status)).toEqual(keyed);
    await unchanged(f, () => send('invalid key'), 400, 'INVALID_IDEMPOTENCY_KEY');
  });

  it('rejects delivery identity conflicts and reauthorizes assignment and current permission before replay', async () => {
    const f = await fixture();
    const foreign = await fixture();
    const key = randomUUID();
    await json(await collect(f, key, {}, f.first.id, f.admin.token), 200);
    await unchanged(f, () => record(f, key), 409, 'IDEMPOTENCY_KEY_CONFLICT');
    await unchanged(f, () => collect(f, key, { amount: 11 }, f.first.id, f.admin.token), 409, 'IDEMPOTENCY_KEY_CONFLICT');
    await unchanged(f, () => collect(f, key, {}, f.second.id, f.admin.token), 409, 'IDEMPOTENCY_KEY_CONFLICT');
    await m.db.update(m.deliveries).set({ customerId: f.other.id }).where(eq(m.deliveries.id, f.first.id));
    await unchanged(f, () => collect(f, key, {}, f.first.id, f.admin.token), 409, 'IDEMPOTENCY_KEY_CONFLICT');
    await m.db.update(m.deliveries).set({ customerId: f.customer.id }).where(eq(m.deliveries.id, f.first.id));
    await unchanged(f, () => collect(f, randomUUID(), {}, foreign.first.id), 404);
    await unchanged(f, () => collect(f, randomUUID(), {}, f.unassigned.id), 403);
    const assignedKey = randomUUID();
    await json(await collect(f, assignedKey), 200);
    await m.db.update(m.areas).set({ assignedAgentId: null }).where(eq(m.areas.id, f.area.id));
    await unchanged(f, () => collect(f, assignedKey), 403);
    await m.db.update(m.areas).set({ assignedAgentId: f.agent.id }).where(eq(m.areas.id, f.area.id));
    await m.db.insert(m.rolePermissions).values({ tenantId: f.tenantId, role: 'delivery_partner', permissions: ['delivery.fulfill'] });
    await unchanged(f, () => collect(f, assignedKey), 403);
  });

  async function blockingPid(blocker: number) {
    let waiter: number | undefined;
    await expect.poll(async () => {
      const { rows } = await m.db.execute<{ pid: number }>(sql`select pid from pg_stat_activity
        where wait_event = 'advisory' AND ${blocker} = any(pg_blocking_pids(pid))`);
      waiter = rows[0]?.pid;
      return waiter;
    }, { timeout: 1500, interval: 20 }).toBeTypeOf('number');
    return waiter!;
  }

  function releaseSignal() {
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    return { wait, release };
  }

  async function hold(key: string, tenantId?: string) {
    const signal = releaseSignal();
    let ready!: (pid: number) => void;
    let failed!: (error: unknown) => void;
    const acquired = new Promise<number>((resolve, reject) => { ready = resolve; failed = reject; });
    const held = m.withTransaction(async tx => {
      if (tenantId) await m.lockPaymentOperation(tx, tenantId, key);
      else await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'gate3-test:' + key}, 0))`);
      const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      ready(rows[0]!.pid);
      await signal.wait;
    });
    void held.catch(failed);
    return { pid: await acquired, release: async () => { signal.release(); await held; } };
  }

  it.each(['customer', 'delivery'] as const)('serializes competing %s requests at the actual operation-lock boundary', async kind => {
    const f = await fixture();
    const key = 'gate3-barrier-' + randomUUID();
    const send = (patch = {}) => kind === 'customer' ? record(f, key, patch) : collect(f, key, patch);
    const status = kind === 'customer' ? 201 : 200;
    const barrier = await hold(key);
    const before = await snapshot(f.tenantId);
    effects.invoice.mockClear();
    effects.notification.mockClear();
    effects.cache.mockClear();
    effects.invoice.mockImplementation(async () => {
      const rows = await m.db.select().from(m.paymentOperations).where(eq(m.paymentOperations.key, key));
      expect(rows).toHaveLength(1);
    });
    const first = send();
    let matching: ReturnType<typeof send> | undefined;
    let changed: ReturnType<typeof send> | undefined;
    try {
      const owner = await blockingPid(barrier.pid);
      matching = send();
      await blockingPid(owner);
      changed = send({ amount: 11 });
      await expect.poll(async () => {
        const { rows } = await m.db.execute<{ count: number }>(sql`select count(*)::int as count from pg_stat_activity
          where wait_event = 'advisory' and cardinality(pg_blocking_pids(pid)) > 0`);
        return rows[0]?.count;
      }, { timeout: 1200, interval: 20 }).toBeGreaterThanOrEqual(3);
      expect(await snapshot(f.tenantId)).toEqual(before);
      expect(effects.invoice).not.toHaveBeenCalled();
      expect(effects.notification).not.toHaveBeenCalled();
      expect(effects.cache).not.toHaveBeenCalled();
      await barrier.release();
      const original = await json(await first, status);
      expect(await json(await matching, status)).toEqual(original);
      const conflict = await changed;
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT' });
      const after = await snapshot(f.tenantId);
      expect(after.payment_operations).toHaveLength(1);
      expect(after.transactions).toHaveLength((before.transactions as unknown[]).length + 1);
      expect(after.transaction_settlements).toHaveLength(1);
      expect(effects.invoice).toHaveBeenCalledTimes(1);
      await expect(effects.invoice.mock.results[0]?.value).resolves.toBeUndefined();
      expect(effects.notification).toHaveBeenCalledTimes(kind === 'customer' ? 1 : 0);
      expect(effects.cache).toHaveBeenCalledTimes(kind === 'customer' ? 1 : 0);
      if (kind === 'delivery') {
        const changedDelivery = (after.deliveries as { id: string; version: number }[]).find(row => row.id === f.first.id);
        expect(changedDelivery?.version).toBe(f.first.version + 1);
      }
      expect(after.balances).toContainEqual([f.customer.id, 190]);
    } finally {
      await barrier.release();
      await Promise.allSettled([first, matching, changed]);
      effects.invoice.mockReset();
    }
  });

  it.each(['customer', 'delivery'] as const)('rolls back a cancelled %s write, then resolves response loss without another mutation', async kind => {
    const f = await fixture();
    const key = 'gate3-barrier-' + randomUUID();
    const send = () => kind === 'customer' ? record(f, key) : collect(f, key);
    const status = kind === 'customer' ? 201 : 200;
    const barrier = await hold(key);
    const before = await snapshot(f.tenantId);
    effects.invoice.mockClear();
    effects.notification.mockClear();
    const first = send();
    try {
      const owner = await blockingPid(barrier.pid);
      const { rows } = await m.db.execute<{ cancelled: boolean }>(sql`select pg_cancel_backend(${owner}) as cancelled`);
      expect(rows[0]?.cancelled).toBe(true);
      expect((await first).status).toBe(500);
      expect(await snapshot(f.tenantId)).toEqual(before);
      expect(effects.invoice).not.toHaveBeenCalled();
      expect(effects.notification).not.toHaveBeenCalled();
    } finally {
      await barrier.release();
      await Promise.allSettled([first]);
    }
    // Discard the successful response before parsing or storing its contents.
    expect((await send()).status).toBe(status);
    const committed = await snapshot(f.tenantId);
    expect(committed.payment_operations).toHaveLength(1);
    expect(committed.transactions).toHaveLength((before.transactions as unknown[]).length + 1);
    await json(await send(), status);
    expect(await snapshot(f.tenantId)).toEqual(committed);
    expect(effects.invoice).toHaveBeenCalledTimes(1);
  });

  it.each(['customer', 'delivery'] as const)('times out and rejects authority revoked while a %s request waits', async kind => {
    const f = await fixture();
    const key = randomUUID();
    const send = () => kind === 'customer' ? record(f, key) : collect(f, key);
    const priorTimeout = process.env.PAYMENT_OPERATION_LOCK_TIMEOUT_MS;
    process.env.PAYMENT_OPERATION_LOCK_TIMEOUT_MS = '90';
    const initial = await hold(key, f.tenantId);
    try {
      await unchanged(f, send, 409, 'IDEMPOTENCY_IN_PROGRESS');
    } finally {
      await initial.release();
      if (priorTimeout === undefined) delete process.env.PAYMENT_OPERATION_LOCK_TIMEOUT_MS;
      else process.env.PAYMENT_OPERATION_LOCK_TIMEOUT_MS = priorTimeout;
    }
    const barrier = await hold(key, f.tenantId);
    const waiting = send();
    try {
      await blockingPid(barrier.pid);
      if (kind === 'customer') {
        await m.db.update(m.users).set({ isActive: false }).where(eq(m.users.id, f.admin.id));
      } else {
        await m.db.update(m.areas).set({ assignedAgentId: null }).where(eq(m.areas.id, f.area.id));
      }
      const before = await snapshot(f.tenantId);
      await barrier.release();
      expect((await waiting).status).toBe(403);
      expect(await snapshot(f.tenantId)).toEqual(before);
    } finally {
      await barrier.release();
      await Promise.allSettled([waiting]);
    }
  });
});
