import { Hono } from 'hono';
import { adminOnly } from '../../shared/middleware/adminOnly.js';
import { auth } from '../../shared/middleware/auth.js';
import { tenant } from '../../shared/middleware/tenant.js';
import { validateBody, validateParams, validateQuery } from '../../shared/middleware/validate.js';
import type { HonoEnv } from '../../shared/types/index.js';
import {
  calculatePriceController,
  createSaleController,
  dispatchSaleController,
  finalizeSaleController,
  getSaleController,
  listSalesController,
  recordTestController,
  reviewTestController,
  updateDraftSaleController,
} from './wholesaleSale.controller.js';
import {
  createSaleSchema,
  dispatchSaleSchema,
  listSalesQuerySchema,
  recordTestSchema,
  reviewTestSchema,
  saleIdParamSchema,
  testIdParamSchema,
  updateDraftSaleSchema,
} from './wholesaleSale.schema.js';

export const wholesaleSaleRoutes = new Hono<HonoEnv>();

wholesaleSaleRoutes.post('/', auth, tenant, adminOnly, validateBody(createSaleSchema), createSaleController);
wholesaleSaleRoutes.get('/', auth, tenant, adminOnly, validateQuery(listSalesQuerySchema), listSalesController);
wholesaleSaleRoutes.get('/:id', auth, tenant, adminOnly, validateParams(saleIdParamSchema), getSaleController);
wholesaleSaleRoutes.patch('/:id', auth, tenant, adminOnly, validateParams(saleIdParamSchema), validateBody(updateDraftSaleSchema), updateDraftSaleController);
wholesaleSaleRoutes.post('/:id/dispatch', auth, tenant, adminOnly, validateParams(saleIdParamSchema), validateBody(dispatchSaleSchema), dispatchSaleController);
wholesaleSaleRoutes.post('/:id/tests', auth, tenant, adminOnly, validateParams(saleIdParamSchema), validateBody(recordTestSchema), recordTestController);
wholesaleSaleRoutes.post('/:id/tests/:testId/review', auth, tenant, adminOnly, validateParams(testIdParamSchema), validateBody(reviewTestSchema), reviewTestController);
wholesaleSaleRoutes.post('/:id/calculate', auth, tenant, adminOnly, validateParams(saleIdParamSchema), calculatePriceController);
wholesaleSaleRoutes.post('/:id/finalize', auth, tenant, adminOnly, validateParams(saleIdParamSchema), finalizeSaleController);
