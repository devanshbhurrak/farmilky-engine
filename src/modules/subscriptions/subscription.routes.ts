import { operationalReplay, DELIVERY_CAPABILITIES } from '../deliveries/delivery.authorization.js';
import { Hono } from 'hono';
import { createMiddleware } from 'hono/factory';
import { adminOnly } from '../../shared/middleware/adminOnly.js';
import { auth } from '../../shared/middleware/auth.js';
import { deliveryOrAdmin } from '../../shared/middleware/deliveryOrAdmin.js';
import { idempotency } from '../../shared/middleware/idempotency.js';
import { tenant } from '../../shared/middleware/tenant.js';
import { validateBody, validateParams, validateQuery } from '../../shared/middleware/validate.js';
import type { HonoEnv } from '../../shared/types/index.js';
import {
  activeForUserController,
  adminCreateSubscriptionController,
  adminListSubscriptionsController,
  adminUpdateStatusController,
  adminUpdateSubscriptionController,
  bulkPauseController,
  bulkResumeController,
  cancelScheduleChangeController,
  cancelSubscriptionController,
  cancelVacationController,
  createSubscriptionController,
  deleteDeliveryEntryController,
  deliveryBoardController,
  getSubscriptionController,
  getSubscriptionHistoryController,
  listMySubscriptionsController,
  markDeliveredController,
  pauseSubscriptionController,
  agentDeliveryOutcomeController,
  recordDeliveryOutcomeController,
  resumeSubscriptionController,
  scheduleChangeController,
  setVacationController,
  skipSubscriptionController,
  todaySupplyController,
  unskipSubscriptionController,
  updateSubscriptionController,
} from './subscription.controller.js';
import {
  adminCreateSubscriptionSchema,
  adminSubscriptionListQuerySchema,
  adminUpdateSubscriptionSchema,
  agentDeliveryOutcomeSchema,
  bulkIdsSchema,
  createSubscriptionSchema,
  deliveryBoardQuerySchema,
  deliveryEntryParamSchema,
  historyQuerySchema,
  pauseSubscriptionSchema,
  recordDeliveryOutcomeSchema,
  scheduleChangeSchema,
  skipSubscriptionSchema,
  statusUpdateSchema,
  subscriptionIdParamSchema,
  subscriptionUserParamSchema,
  updateSubscriptionSchema,
  vacationSubscriptionSchema,
} from './subscription.schema.js';

import { assertSubscriptionRequester } from './subscription.service.js';

const customerOrAdmin = createMiddleware<HonoEnv>(async (c, next) => {
  const user = c.get('user');
  if (user.role !== 'customer' && user.role !== 'admin') {
    return c.json({ success: false, message: 'Forbidden' }, 403);
  }
  await next();
});

// Run before idempotency replay and administrative reads that bypass the
// customer-facing domain services. Mutations also check inside their transaction.
const activeSubscriptionRequester = createMiddleware<HonoEnv>(async (c, next) => {
  const user = c.get('user');
  await assertSubscriptionRequester(user.tenantId, user);
  await next();
});

export const subscriptionRoutes = new Hono<HonoEnv>();

// Static /admin/* routes must be defined BEFORE /:id routes so that
// e.g. "bulk-pause" is never captured as an :id param.
subscriptionRoutes.post(
  '/admin/create',
  auth,
  tenant,
  adminOnly,
  activeSubscriptionRequester,
  idempotency,
  validateBody(adminCreateSubscriptionSchema),
  adminCreateSubscriptionController,
);
subscriptionRoutes.get(
  '/admin/all',
  auth,
  tenant,
  adminOnly,
  activeSubscriptionRequester,
  validateQuery(adminSubscriptionListQuerySchema),
  adminListSubscriptionsController,
);
subscriptionRoutes.get(
  '/admin/today-supply',
  auth,
  tenant,
  adminOnly,
  activeSubscriptionRequester,
  validateQuery(deliveryBoardQuerySchema),
  todaySupplyController,
);
subscriptionRoutes.get(
  '/admin/delivery-board',
  auth,
  tenant,
  deliveryOrAdmin,
  validateQuery(deliveryBoardQuerySchema),
  deliveryBoardController,
);
subscriptionRoutes.get(
  '/admin/:id',
  auth,
  tenant,
  adminOnly,
  validateParams(subscriptionIdParamSchema),
  getSubscriptionController,
);
subscriptionRoutes.get(
  '/admin/:id/history',
  auth,
  tenant,
  adminOnly,
  validateParams(subscriptionIdParamSchema),
  validateQuery(historyQuerySchema),
  getSubscriptionHistoryController,
);
subscriptionRoutes.get(
  '/admin/user/:userId/active',
  auth,
  tenant,
  adminOnly,
  activeSubscriptionRequester,
  validateParams(subscriptionUserParamSchema),
  activeForUserController,
);
subscriptionRoutes.put(
  '/admin/bulk-pause',
  auth,
  tenant,
  adminOnly,
  validateBody(bulkIdsSchema),
  bulkPauseController,
);
subscriptionRoutes.put(
  '/admin/bulk-resume',
  auth,
  tenant,
  adminOnly,
  validateBody(bulkIdsSchema),
  bulkResumeController,
);
subscriptionRoutes.put(
  '/admin/:id',
  auth,
  tenant,
  adminOnly,
  validateParams(subscriptionIdParamSchema),
  validateBody(adminUpdateSubscriptionSchema),
  adminUpdateSubscriptionController,
);
subscriptionRoutes.put(
  '/admin/:id/status',
  auth,
  tenant,
  adminOnly,
  validateParams(subscriptionIdParamSchema),
  validateBody(statusUpdateSchema),
  adminUpdateStatusController,
);
subscriptionRoutes.put(
  '/admin/:id/schedule-change',
  auth,
  tenant,
  adminOnly,
  validateParams(subscriptionIdParamSchema),
  validateBody(scheduleChangeSchema),
  scheduleChangeController,
);
subscriptionRoutes.delete(
  '/admin/:id/schedule-change',
  auth,
  tenant,
  adminOnly,
  validateParams(subscriptionIdParamSchema),
  cancelScheduleChangeController,
);
subscriptionRoutes.post(
  '/admin/:id/delivery-outcome',
  auth,
  tenant,
  deliveryOrAdmin,
  validateParams(subscriptionIdParamSchema),
  validateBody(recordDeliveryOutcomeSchema),
  operationalReplay(DELIVERY_CAPABILITIES.fulfill),
  recordDeliveryOutcomeController,
);
subscriptionRoutes.delete(
  '/admin/:id/delivery/:entryId',
  auth,
  tenant,
  adminOnly,
  validateParams(deliveryEntryParamSchema),
  deleteDeliveryEntryController,
);

// Customer subscription routes
subscriptionRoutes.post(
  '/',
  auth,
  tenant,
  customerOrAdmin,
  activeSubscriptionRequester,
  idempotency,
  validateBody(createSubscriptionSchema),
  createSubscriptionController,
);
subscriptionRoutes.get('/', auth, tenant, customerOrAdmin, listMySubscriptionsController);
subscriptionRoutes.get(
  '/:id',
  auth,
  tenant,
  customerOrAdmin,
  validateParams(subscriptionIdParamSchema),
  getSubscriptionController,
);
subscriptionRoutes.put(
  '/:id',
  auth,
  tenant,
  customerOrAdmin,
  validateParams(subscriptionIdParamSchema),
  validateBody(updateSubscriptionSchema),
  updateSubscriptionController,
);
subscriptionRoutes.put(
  '/:id/pause',
  auth,
  tenant,
  customerOrAdmin,
  validateParams(subscriptionIdParamSchema),
  validateBody(pauseSubscriptionSchema),
  pauseSubscriptionController,
);
subscriptionRoutes.put(
  '/:id/resume',
  auth,
  tenant,
  customerOrAdmin,
  validateParams(subscriptionIdParamSchema),
  resumeSubscriptionController,
);
subscriptionRoutes.put(
  '/:id/cancel',
  auth,
  tenant,
  customerOrAdmin,
  validateParams(subscriptionIdParamSchema),
  cancelSubscriptionController,
);
subscriptionRoutes.put(
  '/:id/skip',
  auth,
  tenant,
  customerOrAdmin,
  validateParams(subscriptionIdParamSchema),
  validateBody(skipSubscriptionSchema),
  skipSubscriptionController,
);
subscriptionRoutes.put(
  '/:id/unskip',
  auth,
  tenant,
  customerOrAdmin,
  validateParams(subscriptionIdParamSchema),
  validateBody(skipSubscriptionSchema),
  unskipSubscriptionController,
);
subscriptionRoutes.put(
  '/:id/vacation',
  auth,
  tenant,
  customerOrAdmin,
  validateParams(subscriptionIdParamSchema),
  validateBody(vacationSubscriptionSchema),
  setVacationController,
);
subscriptionRoutes.delete(
  '/:id/vacation',
  auth,
  tenant,
  customerOrAdmin,
  validateParams(subscriptionIdParamSchema),
  cancelVacationController,
);
// Operational delivery outcome routes
subscriptionRoutes.post(
  '/:id/delivery-outcome',
  auth,
  tenant,
  deliveryOrAdmin,
  validateParams(subscriptionIdParamSchema),
  validateBody(agentDeliveryOutcomeSchema),
  agentDeliveryOutcomeController,
);
subscriptionRoutes.post(
  '/:id/mark-delivered',
  auth,
  tenant,
  deliveryOrAdmin,
  validateParams(subscriptionIdParamSchema),
  markDeliveredController,
);
