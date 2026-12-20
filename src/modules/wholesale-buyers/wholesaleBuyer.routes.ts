import { Hono } from 'hono';
import { adminOnly } from '../../shared/middleware/adminOnly.js';
import { auth } from '../../shared/middleware/auth.js';
import { tenant } from '../../shared/middleware/tenant.js';
import { validateBody, validateParams, validateQuery } from '../../shared/middleware/validate.js';
import type { HonoEnv } from '../../shared/types/index.js';
import {
  activateBuyerController,
  allocateBuyerAdvanceController,
  createBuyerController,
  deactivateBuyerController,
  getBuyerBalanceController,
  getBuyerController,
  getBuyerLedgerController,
  listBuyersController,
  listBuyerPaymentsController,
  recordBuyerPaymentController,
  updateBuyerController,
} from './wholesaleBuyer.controller.js';
import {
  buyerIdParamSchema,
  createBuyerSchema,
  listBuyersQuerySchema,
  updateBuyerSchema,
} from './wholesaleBuyer.schema.js';
import {
  allocateAdvanceSchema,
  buyerLedgerQuerySchema,
  buyerParamSchema,
  recordBuyerPaymentSchema,
} from './wholesaleBuyerPayment.schema.js';

export const wholesaleBuyerRoutes = new Hono<HonoEnv>();

wholesaleBuyerRoutes.get('/', auth, tenant, adminOnly, validateQuery(listBuyersQuerySchema), listBuyersController);
wholesaleBuyerRoutes.post('/', auth, tenant, adminOnly, validateBody(createBuyerSchema), createBuyerController);
wholesaleBuyerRoutes.get('/:id', auth, tenant, adminOnly, validateParams(buyerIdParamSchema), getBuyerController);
wholesaleBuyerRoutes.patch('/:id', auth, tenant, adminOnly, validateParams(buyerIdParamSchema), validateBody(updateBuyerSchema), updateBuyerController);
wholesaleBuyerRoutes.post('/:id/activate', auth, tenant, adminOnly, validateParams(buyerIdParamSchema), activateBuyerController);
wholesaleBuyerRoutes.post('/:id/deactivate', auth, tenant, adminOnly, validateParams(buyerIdParamSchema), deactivateBuyerController);

wholesaleBuyerRoutes.post('/:buyerId/payments', auth, tenant, adminOnly, validateParams(buyerParamSchema), validateBody(recordBuyerPaymentSchema), recordBuyerPaymentController);
wholesaleBuyerRoutes.get('/:buyerId/payments', auth, tenant, adminOnly, validateParams(buyerParamSchema), validateQuery(buyerLedgerQuerySchema), listBuyerPaymentsController);
wholesaleBuyerRoutes.get('/:buyerId/balance', auth, tenant, adminOnly, validateParams(buyerParamSchema), getBuyerBalanceController);
wholesaleBuyerRoutes.get('/:buyerId/ledger', auth, tenant, adminOnly, validateParams(buyerParamSchema), validateQuery(buyerLedgerQuerySchema), getBuyerLedgerController);
wholesaleBuyerRoutes.post('/:buyerId/allocate-advance', auth, tenant, adminOnly, validateParams(buyerParamSchema), validateBody(allocateAdvanceSchema), allocateBuyerAdvanceController);
