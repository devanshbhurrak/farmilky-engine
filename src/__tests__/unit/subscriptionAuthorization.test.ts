import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import jwt from 'jsonwebtoken';
import type { AuthUser, HonoEnv } from '../../shared/types/index.js';
import { AppError } from '../../shared/middleware/errorHandler.js';
import { subscriptionRoutes } from '../../modules/subscriptions/subscription.routes.js';
import {
  adminCreateSubscription, adminUpdateSubscriptionStatus, bulkPauseSubscriptions,
  cancelScheduledChange, cancelSubscription, cancelVacation, createSubscription,
  getSubscriptionById, pauseSubscription, resumeSubscription, scheduleSubscriptionChange,
  setVacation, skipDeliveryDate, unskipDeliveryDate, updateSubscriptionSchedule,
} from '../../modules/subscriptions/subscription.service.js';

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  select: vi.fn(),
  transaction: vi.fn(),
  findUser: vi.fn(),
  findSubscription: vi.fn(),
  listSlots: vi.fn(),
  findProduct: vi.fn(),
  findVariant: vi.fn(),
  resolvePrice: vi.fn(),
  updateSubscription: vi.fn(),
  insertSubscription: vi.fn(),
  insertSlots: vi.fn(),
  updateSlot: vi.fn(),
  insertChange: vi.fn(),
  insertDelivery: vi.fn(),
  deleteDelivery: vi.fn(),
  enqueueNotification: vi.fn(),
  createTransaction: vi.fn(),
  voidTransaction: vi.fn(),
  holidays: vi.fn(),
}));

vi.mock('../../shared/db/client.js', () => ({
  db: { execute: mocks.execute, select: mocks.select, transaction: mocks.transaction },
}));
vi.mock('../../modules/users/user.repository.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  findUserById: mocks.findUser,
}));
vi.mock('../../modules/subscriptions/subscription.repository.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  findSubscriptionById: mocks.findSubscription,
  listSubscriptionSlots: mocks.listSlots,
  listSubscriptionChanges: vi.fn(async () => []),
  listDeliveriesBySubscription: vi.fn(async () => []),
  listSubscriptionsByUser: vi.fn(async () => []),
  listSubscriptionsByIds: vi.fn(async () => [{ id }]),
  updateSubscriptionRow: mocks.updateSubscription,
  insertSubscription: mocks.insertSubscription,
  insertSubscriptionSlots: mocks.insertSlots,
  updateSubscriptionSlotQty: mocks.updateSlot,
  insertSubscriptionChange: mocks.insertChange,
  insertDelivery: mocks.insertDelivery,
  deleteDeliveryRow: mocks.deleteDelivery,
}));
vi.mock('../../modules/holidays/holiday.service.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getHolidayDateSet: mocks.holidays,
}));
vi.mock('../../modules/tenants/tenant.settings.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getTenantSettings: vi.fn(async () => ({ vacationMaxDays: 90 })),
}));
vi.mock('../../modules/products/product.repository.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  findProductById: mocks.findProduct,
  findVariantById: mocks.findVariant,
}));
vi.mock('../../modules/products/product.service.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolvePrice: mocks.resolvePrice,
}));
vi.mock('../../modules/transactions/transaction.repository.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  sumActiveByParty: vi.fn(async () => 0),
}));
vi.mock('../../modules/whatsapp/whatsapp.service.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  enqueueWhatsAppNotification: mocks.enqueueNotification,
}));
vi.mock('../../modules/transactions/transaction.service.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  transactionService: {
    createTransaction: mocks.createTransaction,
    voidTransaction: mocks.voidTransaction,
  },
}));

const tenantId = '10000000-0000-4000-8000-000000000001';
const otherTenantId = '10000000-0000-4000-8000-000000000002';
const id = '20000000-0000-4000-8000-000000000001';
const owner: AuthUser = { id: '30000000-0000-4000-8000-000000000001', tenantId, role: 'customer' };
const outsider: AuthUser = { ...owner, id: '30000000-0000-4000-8000-000000000002' };
const admin: AuthUser = { ...owner, id: '30000000-0000-4000-8000-000000000003', role: 'admin' };
const otherTenant = { ...outsider, tenantId: otherTenantId };
const operatorRoles = ['agent', 'delivery_partner', 'delivery', 'supplier'];
const futureDate = '2099-01-01';
const vacation = { vacationFrom: futureDate, vacationUntil: '2099-01-05' };
const createInput = { productId: id, variantId: id, quantityPerDelivery: 1, deliverySlot: 'morning' as const };
const secret = 'local-unit-test-subscription-authorization';

const actions = [
  { suffix: '/pause', body: {}, invoke: (user: AuthUser) => pauseSubscription(tenantId, id, undefined, user) },
  { suffix: '/resume', body: {}, invoke: (user: AuthUser) => resumeSubscription(tenantId, id, user) },
  { suffix: '/cancel', body: {}, invoke: (user: AuthUser) => cancelSubscription(tenantId, id, user) },
  { suffix: '/skip', body: { date: futureDate }, invoke: (user: AuthUser) => skipDeliveryDate(tenantId, id, futureDate, user) },
  { suffix: '/unskip', body: { date: futureDate }, invoke: (user: AuthUser) => unskipDeliveryDate(tenantId, id, futureDate, user) },
  { suffix: '/vacation', body: vacation, invoke: (user: AuthUser) => setVacation(tenantId, id, vacation, user) },
  { suffix: '/vacation', method: 'DELETE', invoke: (user: AuthUser) => cancelVacation(tenantId, id, user) },
  { suffix: '', body: { quantityPerDelivery: 2 }, invoke: (user: AuthUser) => updateSubscriptionSchedule(tenantId, id, user, { quantityPerDelivery: 2 }) },
];

const app = new Hono<HonoEnv>();
app.route('/api/subscriptions', subscriptionRoutes);
app.onError((err, c) => {
  if (err instanceof AppError) return c.json({ message: err.message }, err.status as 400);
  throw err;
});

function request(path: string, method: string, user?: AuthUser, body?: unknown) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (user) headers.Authorization = 'Bearer ' + jwt.sign({
    userId: user.id, tenantId: user.tenantId, role: user.role,
  }, secret);
  return app.request('/api/subscriptions' + (path === '/' ? '' : path), {
    method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function expectNoSideEffects() {
  for (const write of [
    mocks.updateSubscription, mocks.insertSubscription, mocks.insertSlots, mocks.updateSlot,
    mocks.insertChange, mocks.insertDelivery, mocks.deleteDelivery, mocks.enqueueNotification,
    mocks.createTransaction, mocks.voidTransaction, mocks.select,
  ]) expect(write).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('JWT_ACCESS_SECRET', secret);
  mocks.transaction.mockImplementation(async (run) => run({}));
  mocks.findUser.mockImplementation(async (userId: string, scope: string) => {
    const account = [owner, outsider, admin, otherTenant].find((user) => user.id === userId && user.tenantId === scope);
    return account ? { ...account, isActive: true } : undefined;
  });
  mocks.findSubscription.mockImplementation(async (scope: string, subscriptionId: string) =>
    scope === tenantId && subscriptionId === id ? {
      id, tenantId, userId: owner.id, status: 'active', nextDeliveryDate: futureDate,
      productId: id, variantId: id, deliverySlot: 'morning', deliverySchedule: 'daily',
      skippedDates: [], quantityPerDelivery: '1', pricePerPacket: '60',
    } : undefined);
  mocks.updateSubscription.mockImplementation(async (_tenant, _id, patch) => ({
    id, userId: owner.id, status: 'active', nextDeliveryDate: futureDate, ...patch,
  }));
  mocks.holidays.mockResolvedValue(new Set());
  mocks.listSlots.mockResolvedValue([{ deliverySlot: 'morning', quantityPerDelivery: '1' }]);
  mocks.findProduct.mockResolvedValue({ id, name: 'Milk', unit: 'L' });
  mocks.findVariant.mockResolvedValue({ id, productId: id, label: '1 L', quantity: '1', unit: 'L' });
  mocks.resolvePrice.mockResolvedValue({ price: 60, isCustom: false });
  mocks.insertSubscription.mockImplementation(async (_tenant, input) => ({ id, ...input }));
  mocks.insertSlots.mockResolvedValue([]);
  mocks.select.mockReturnValue({ from: () => ({ where: () => ({ limit: async () => [] }) }) });
});

afterEach(() => vi.unstubAllEnvs());

describe('subscription domain authorization', () => {
  it.each(actions)('denies non-owner and operational roles before writes ($suffix)', async ({ invoke }) => {
    for (const user of [outsider, otherTenant, ...operatorRoles.map((role) => ({ ...owner, role }))]) {
      await expect(invoke(user)).rejects.toMatchObject({ status: 403 });
      expectNoSideEffects();
    }
    await expect(invoke(undefined as never)).rejects.toMatchObject({ status: 403 });
    expectNoSideEffects();
    mocks.findUser.mockResolvedValueOnce({ ...owner, isActive: false });
    await expect(invoke(owner)).rejects.toMatchObject({ status: 403 });
    expectNoSideEffects();
  });

  it('rejects a stale administrator claim and cross-tenant detail access', async () => {
    mocks.findUser.mockResolvedValueOnce({ ...admin, role: 'customer', isActive: true });
    await expect(pauseSubscription(tenantId, id, undefined, admin)).rejects.toMatchObject({ status: 403 });
    await expect(getSubscriptionById(otherTenantId, id, otherTenant)).rejects.toMatchObject({ status: 404 });
    expectNoSideEffects();
  });

  it.each([owner, admin])('permits an active $role to pause, with audit identity', async (requester) => {
    await expect(pauseSubscription(tenantId, id, undefined, requester)).resolves.toMatchObject({ status: 'paused' });
    expect(mocks.updateSubscription).toHaveBeenCalledWith(tenantId, id, expect.objectContaining({ status: 'paused' }), expect.anything());
    expect(mocks.insertChange).toHaveBeenCalledWith(tenantId, expect.objectContaining({ changedById: requester.id }), expect.anything());
  });

  it.each(actions)('permits the owner and admin for eligible state ($suffix)', async (action) => {
    for (const requester of [owner, admin]) {
      if (action.suffix === '/resume') {
        const subscription = await mocks.findSubscription(tenantId, id);
        mocks.findSubscription.mockResolvedValueOnce({ ...subscription, status: 'paused' });
      }
      await expect(action.invoke(requester)).resolves.toBeDefined();
      expect(mocks.updateSubscription).toHaveBeenCalled();
    }
  });

  it('preserves invalid-state errors and denies customer admin operations', async () => {
    await expect(resumeSubscription(tenantId, id, owner)).rejects.toMatchObject({ status: 400 });
    await expect(adminUpdateSubscriptionStatus(tenantId, id, 'paused', owner)).rejects.toMatchObject({ status: 403 });
    await expect(bulkPauseSubscriptions(tenantId, [id], owner)).rejects.toMatchObject({ status: 403 });
    await expect(scheduleSubscriptionChange(tenantId, id, { effectiveDate: futureDate, scheduledQty: 2 }, owner)).rejects.toMatchObject({ status: 403 });
    await expect(cancelScheduledChange(tenantId, id, owner)).rejects.toMatchObject({ status: 403 });
    await expect(adminCreateSubscription(tenantId, { ...createInput, userId: owner.id } as never, owner)).rejects.toMatchObject({ status: 403 });
    await expect(createSubscription(tenantId, outsider.id, createInput as never, owner)).rejects.toMatchObject({ status: 403 });
    await expect(createSubscription(tenantId, owner.id, { ...createInput, customPrice: 1 } as never, owner)).rejects.toMatchObject({ status: 403 });
    expectNoSideEffects();
  });

  it('checks all bulk subscription references before the first mutation', async () => {
    await expect(bulkPauseSubscriptions(tenantId, [id, otherTenantId], admin)).rejects.toMatchObject({ status: 404 });
    expectNoSideEffects();
  });
});

describe('subscription HTTP authorization', () => {
  it.each(actions)('denies unauthenticated, foreign owner and all operational roles ($suffix)', async (action) => {
    const method = 'method' in action ? action.method! : 'PUT';
    expect((await request('/' + id + action.suffix, method, undefined, action.body)).status).toBe(401);
    for (const user of [outsider, ...operatorRoles.map((role) => ({ ...owner, role }))]) {
      expect((await request('/' + id + action.suffix, method, user, action.body)).status).toBe(403);
      expectNoSideEffects();
    }
    expect((await request('/' + id + action.suffix, method, otherTenant, action.body)).status).toBe(404);
    mocks.findUser.mockResolvedValueOnce({ ...owner, isActive: false });
    expect((await request('/' + id + action.suffix, method, owner, action.body)).status).toBe(403);
    expectNoSideEffects();
  });

  it('restricts customer creation, listing and detail and preserves admin pause', async () => {
    for (const role of operatorRoles) {
      const user = { ...owner, role };
      expect((await request('/', 'POST', user, createInput)).status).toBe(403);
      expect((await request('/', 'GET', user)).status).toBe(403);
      expect((await request('/' + id, 'GET', user)).status).toBe(403);
    }
    expect((await request('/' + id, 'GET', outsider)).status).toBe(403);
    expect((await request('/' + id, 'GET', otherTenant)).status).toBe(404);
    expectNoSideEffects();
    expect((await request('/', 'POST', owner, createInput)).status).toBe(201);
    expect(mocks.insertSubscription).toHaveBeenCalledWith(tenantId, expect.objectContaining({
      userId: owner.id, createdById: owner.id, pricePerPacket: '60.00',
    }), expect.anything());
    expect((await request('/admin/create', 'POST', admin, { ...createInput, userId: outsider.id })).status).toBe(201);
    expect(mocks.insertSubscription).toHaveBeenCalledWith(tenantId, expect.objectContaining({
      userId: outsider.id, createdById: admin.id,
    }), expect.anything());
    expect((await request('/', 'GET', owner)).status).toBe(200);
    expect((await request('/' + id, 'GET', owner)).status).toBe(200);
    expect((await request('/' + id + '/pause', 'PUT', admin, {})).status).toBe(200);
  });
});
