import { Hono } from 'hono';
import { adminOnly } from '../../shared/middleware/adminOnly.js';
import { auth } from '../../shared/middleware/auth.js';
import { tenant } from '../../shared/middleware/tenant.js';
import { validateBody, validateParams, validateQuery } from '../../shared/middleware/validate.js';
import type { HonoEnv } from '../../shared/types/index.js';
import {
  addStockController,
  adjustStockController,
  carryForwardController,
  getBatchController,
  importCollectionController,
  listBatchesController,
  listMovementsController,
  mixMilkController,
  openingStockController,
  summaryController,
  wastageController,
} from './milkInventory.controller.js';
import {
  addStockSchema,
  adjustStockSchema,
  batchesQuerySchema,
  batchIdParamSchema,
  carryForwardSchema,
  importCollectionSchema,
  mixMilkSchema,
  movementsQuerySchema,
  openingStockSchema,
  summaryQuerySchema,
  wastageSchema,
} from './milkInventory.schema.js';

export const milkInventoryRoutes = new Hono<HonoEnv>();

milkInventoryRoutes.get('/summary', auth, tenant, adminOnly, validateQuery(summaryQuerySchema), summaryController);
milkInventoryRoutes.get('/batches', auth, tenant, adminOnly, validateQuery(batchesQuerySchema), listBatchesController);
milkInventoryRoutes.get('/batches/:id', auth, tenant, adminOnly, validateParams(batchIdParamSchema), getBatchController);
milkInventoryRoutes.get('/movements', auth, tenant, adminOnly, validateQuery(movementsQuerySchema), listMovementsController);

milkInventoryRoutes.post('/opening-stock', auth, tenant, adminOnly, validateBody(openingStockSchema), openingStockController);
milkInventoryRoutes.post('/add', auth, tenant, adminOnly, validateBody(addStockSchema), addStockController);
milkInventoryRoutes.post('/import-collection', auth, tenant, adminOnly, validateBody(importCollectionSchema), importCollectionController);
milkInventoryRoutes.post('/mix', auth, tenant, adminOnly, validateBody(mixMilkSchema), mixMilkController);
milkInventoryRoutes.post('/carry-forward', auth, tenant, adminOnly, validateBody(carryForwardSchema), carryForwardController);
milkInventoryRoutes.post('/wastage', auth, tenant, adminOnly, validateBody(wastageSchema), wastageController);
milkInventoryRoutes.post('/adjust', auth, tenant, adminOnly, validateBody(adjustStockSchema), adjustStockController);
