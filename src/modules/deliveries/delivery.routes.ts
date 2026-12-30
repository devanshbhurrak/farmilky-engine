import { createMiddleware } from 'hono/factory';
import { authorizeDeliveryCollection } from '../payments/payment.authorization.js';
import { operationalReplay, DELIVERY_CAPABILITIES } from './delivery.authorization.js';
import { listDeliveryCorrections } from './delivery.service.js';
import { ok } from '../../shared/utils/response.js';
import { Hono } from 'hono';
import { adminOnly } from '../../shared/middleware/adminOnly.js';
import { auth } from '../../shared/middleware/auth.js';
import { deliveryOrAdmin } from '../../shared/middleware/deliveryOrAdmin.js';
import { unkeyedCollectionReplay } from '../payments/payment.collectionOperation.js';
import { tenant } from '../../shared/middleware/tenant.js';
import { validateBody, validateParams, validateQuery } from '../../shared/middleware/validate.js';
import type { HonoEnv } from '../../shared/types/index.js';
import {
  cancelDeliveryController,
  confirmUnconfirmedDeliveriesController,
  correctDeliveryController,
  customerDeliverySummaryController,
  getDeliveryController,
  listDeliveriesController,
  markMissedDeliveriesController,
  recordDeliveryOutcomeController,
  recordInstantDeliveryController,
  recordPaymentController,
  rescheduleDeliveryController,
  unconfirmedDeliveriesController,
  getSessionStateController,
} from './delivery.controller.js';
import {
  cancelDeliverySchema,
  confirmUnconfirmedDeliveriesSchema,
  correctDeliveryBodySchema,
  deliveryIdParamSchema,
  deliveryQuerySchema,
  markMissedSchema,
  recordDeliveryOutcomeSchema,
  recordInstantDeliverySchema,
  recordPaymentBodySchema,
  rescheduleDeliverySchema,
  sessionStateQuerySchema,
  unconfirmedDeliveriesQuerySchema,
} from './delivery.schema.js';

const authorizeCollection = createMiddleware<HonoEnv>(async (c, next) => {
  const actor = c.get('user');
  const { id } = c.get('params') as { id: string };
  await authorizeDeliveryCollection(actor.tenantId, id, actor);
  await next();
});

export const deliveryRoutes = new Hono<HonoEnv>();

deliveryRoutes.get('/admin/:id/corrections', auth, tenant, adminOnly, validateParams(deliveryIdParamSchema), async c => {
  const { id } = c.get('params') as { id: string };
  const actor = c.get('user');
  return ok(c, await listDeliveryCorrections(actor.tenantId, id, actor));
});

// Admin / delivery-staff outcome recording for subscriptions, orders and
// instant/rush deliveries. Idempotent to prevent duplicate charges on retry.
deliveryRoutes.post(
  '/admin/outcome',
  auth,
  tenant,
  deliveryOrAdmin,
  validateBody(recordDeliveryOutcomeSchema),
  operationalReplay('outcome'),
  recordDeliveryOutcomeController,
);

// Instant / walk-in delivery for an existing or newly created minimal customer.
deliveryRoutes.post(
  '/admin/instant',
  auth,
  tenant,
  deliveryOrAdmin,
  validateBody(recordInstantDeliverySchema),
  operationalReplay(DELIVERY_CAPABILITIES.instant),
  recordInstantDeliveryController,
);

// Previous-days scheduled deliveries with no recorded outcome, and bulk
// confirmation of those rows.
deliveryRoutes.get(
  '/admin/unconfirmed',
  auth,
  tenant,
  deliveryOrAdmin,
  validateQuery(unconfirmedDeliveriesQuerySchema),
  unconfirmedDeliveriesController,
);

deliveryRoutes.post(
  '/admin/unconfirmed/confirm',
  auth,
  tenant,
  deliveryOrAdmin,
  validateBody(confirmUnconfirmedDeliveriesSchema),
  confirmUnconfirmedDeliveriesController,
);

// Correction of a historical delivery record (optimistic-locked).
deliveryRoutes.patch(
  '/admin/:id/correct',
  auth,
  tenant,
  deliveryOrAdmin,
  validateParams(deliveryIdParamSchema),
  validateBody(correctDeliveryBodySchema),
  correctDeliveryController,
);

deliveryRoutes.post(
  '/admin/:id/reschedule',
  auth,
  tenant,
  deliveryOrAdmin,
  validateParams(deliveryIdParamSchema),
  validateBody(rescheduleDeliverySchema),
  operationalReplay(DELIVERY_CAPABILITIES.reschedule),
  rescheduleDeliveryController,
);

deliveryRoutes.post(
  '/admin/:id/cancel',
  auth,
  tenant,
  deliveryOrAdmin,
  validateParams(deliveryIdParamSchema),
  validateBody(cancelDeliverySchema),
  cancelDeliveryController,
);

// Payment against a specific delivery (full / partial / advance).
deliveryRoutes.post(
  '/admin/:id/payment',
  auth,
  tenant,
  deliveryOrAdmin,
  validateParams(deliveryIdParamSchema),
  validateBody(recordPaymentBodySchema),
  authorizeCollection,
  unkeyedCollectionReplay,
  recordPaymentController,
);

deliveryRoutes.get(
  '/admin/session-state',
  auth,
  tenant,
  deliveryOrAdmin,
  validateQuery(sessionStateQuerySchema),
  getSessionStateController,
);

deliveryRoutes.get(
  '/admin/summary',
  auth,
  tenant,
  deliveryOrAdmin,
  validateQuery(deliveryQuerySchema),
  customerDeliverySummaryController,
);

deliveryRoutes.get(
  '/admin/:id',
  auth,
  tenant,
  deliveryOrAdmin,
  validateParams(deliveryIdParamSchema),
  getDeliveryController,
);

deliveryRoutes.get(
  '/admin',
  auth,
  tenant,
  deliveryOrAdmin,
  validateQuery(deliveryQuerySchema),
  listDeliveriesController,
);

// End-of-day: mark stale pending deliveries as missed.
deliveryRoutes.post(
  '/admin/mark-missed',
  auth,
  tenant,
  adminOnly,
  validateBody(markMissedSchema),
  markMissedDeliveriesController,
);
