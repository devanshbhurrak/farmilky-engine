import { unkeyedCollectionReplay } from './payment.collectionOperation.js';
import { Hono } from 'hono';
import { createMiddleware } from 'hono/factory';
import { financialAdministrator, assertPaymentCustomer } from './payment.authorization.js';
import { requireCustomerPayment } from './payment.service.js';
import { adminOnly } from '../../shared/middleware/adminOnly.js';
import { auth } from '../../shared/middleware/auth.js';
import { idempotency } from '../../shared/middleware/idempotency.js';
import { tenant } from '../../shared/middleware/tenant.js';
import { validateBody, validateParams, validateQuery } from '../../shared/middleware/validate.js';
import type { HonoEnv } from '../../shared/types/index.js';
import {
  deletePaymentController,
  myPassbookController,
  reconcilePaymentController,
  recordPaymentController,
  updatePaymentController,
  userLedgerController,
  userPassbookController,
} from './payment.controller.js';
import {
  deletePaymentSchema,
  ledgerQuerySchema,
  passbookQuerySchema,
  paymentIdParamSchema,
  paymentUserParamSchema,
  recordPaymentSchema,
  updatePaymentSchema,
} from './payment.schema.js';

const authorizeCustomer = createMiddleware<HonoEnv>(async (c, next) => {
  const { userId } = c.get('body') as { userId: string };
  await assertPaymentCustomer(c.get('user').tenantId, userId);
  await next();
});

const authorizePayment = createMiddleware<HonoEnv>(async (c, next) => {
  const { id } = c.get('params') as { id: string };
  await requireCustomerPayment(id, c.get('user').tenantId);
  await next();
});

export const paymentRoutes = new Hono<HonoEnv>();

paymentRoutes.get('/my-passbook', auth, tenant, validateQuery(passbookQuerySchema), myPassbookController);
// Full month ledger (entries + totals) in a single request. Registered before
// '/:userId' so the static suffix cannot be shadowed.
paymentRoutes.get(
  '/:userId/ledger',
  auth,
  tenant,
  adminOnly,
  validateParams(paymentUserParamSchema),
  validateQuery(ledgerQuerySchema),
  userLedgerController,
);
// '/:userId' is registered AFTER '/my-passbook' so the static route is not shadowed.
paymentRoutes.get(
  '/:userId',
  auth,
  tenant,
  adminOnly,
  validateParams(paymentUserParamSchema),
  validateQuery(passbookQuerySchema),
  userPassbookController,
);
paymentRoutes.post(
  '/admin/record',
  auth,
  tenant,
  financialAdministrator,
  validateBody(recordPaymentSchema),
  authorizeCustomer,
  unkeyedCollectionReplay,
  recordPaymentController,
);
paymentRoutes.put(
  '/admin/:id',
  auth,
  tenant,
  financialAdministrator,
  validateParams(paymentIdParamSchema),
  validateBody(updatePaymentSchema),
  authorizePayment,
  idempotency,
  updatePaymentController,
);
paymentRoutes.delete(
  '/admin/:id',
  auth,
  tenant,
  financialAdministrator,
  validateParams(paymentIdParamSchema),
  validateBody(deletePaymentSchema),
  deletePaymentController,
);
// Manual confirmation of UPI/bank-transfer payments (admin only).
paymentRoutes.patch(
  '/:id/reconcile',
  auth,
  tenant,
  financialAdministrator,
  validateParams(paymentIdParamSchema),
  reconcilePaymentController,
);
