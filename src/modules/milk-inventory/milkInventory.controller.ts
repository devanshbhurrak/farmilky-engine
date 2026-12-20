import type { Context } from 'hono';
import type { HonoEnv } from '../../shared/types/index.js';
import {
  addDailyStock,
  adjustStock,
  carryForward,
  createOpeningStock,
  getBatchById,
  getStockSummary,
  importConfirmedCollection,
  listBatches,
  listMovements,
  mixMilk,
  recordWastage,
} from './milkInventory.service.js';

export async function summaryController(c: Context<HonoEnv>) {
  const { tenantId } = c.get('user')!;
  const query = c.req.valid('query' as never) as any;
  const result = await getStockSummary(tenantId, query);
  return c.json({ success: true, data: result });
}

export async function listBatchesController(c: Context<HonoEnv>) {
  const { tenantId } = c.get('user')!;
  const query = c.req.valid('query' as never) as any;
  const result = await listBatches(tenantId, query);
  return c.json({ success: true, ...result });
}

export async function getBatchController(c: Context<HonoEnv>) {
  const { tenantId } = c.get('user')!;
  const { id } = c.req.valid('param' as never) as { id: string };
  const result = await getBatchById(tenantId, id);
  return c.json({ success: true, data: result });
}

export async function listMovementsController(c: Context<HonoEnv>) {
  const { tenantId } = c.get('user')!;
  const query = c.req.valid('query' as never) as any;
  const result = await listMovements(tenantId, query);
  return c.json({ success: true, ...result });
}

export async function openingStockController(c: Context<HonoEnv>) {
  const { tenantId } = c.get('user')!;
  const userId = c.get('user')!.id;
  const body = c.req.valid('json' as never) as any;
  const result = await createOpeningStock(tenantId, userId, body);
  return c.json({ success: true, data: result }, 201);
}

export async function addStockController(c: Context<HonoEnv>) {
  const { tenantId } = c.get('user')!;
  const userId = c.get('user')!.id;
  const body = c.req.valid('json' as never) as any;
  const result = await addDailyStock(tenantId, userId, body);
  return c.json({ success: true, data: result }, 201);
}

export async function importCollectionController(c: Context<HonoEnv>) {
  const { tenantId } = c.get('user')!;
  const userId = c.get('user')!.id;
  const body = c.req.valid('json' as never) as any;
  const result = await importConfirmedCollection(tenantId, userId, body);
  return c.json({ success: true, data: result }, 201);
}

export async function mixMilkController(c: Context<HonoEnv>) {
  const { tenantId } = c.get('user')!;
  const userId = c.get('user')!.id;
  const body = c.req.valid('json' as never) as any;
  const result = await mixMilk(tenantId, userId, body);
  return c.json({ success: true, data: result }, 201);
}

export async function carryForwardController(c: Context<HonoEnv>) {
  const { tenantId } = c.get('user')!;
  const userId = c.get('user')!.id;
  const body = c.req.valid('json' as never) as any;
  const result = await carryForward(tenantId, userId, body);
  return c.json({ success: true, data: result }, 201);
}

export async function wastageController(c: Context<HonoEnv>) {
  const { tenantId } = c.get('user')!;
  const userId = c.get('user')!.id;
  const body = c.req.valid('json' as never) as any;
  const result = await recordWastage(tenantId, userId, body);
  return c.json({ success: true, data: result });
}

export async function adjustStockController(c: Context<HonoEnv>) {
  const { tenantId } = c.get('user')!;
  const userId = c.get('user')!.id;
  const body = c.req.valid('json' as never) as any;
  const result = await adjustStock(tenantId, userId, body);
  return c.json({ success: true, data: result });
}
