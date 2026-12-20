import type { Context } from 'hono';
import type { HonoEnv } from '../../shared/types/index.js';
import {
  calculateSalePrice,
  createSale,
  dispatchSale,
  finalizeSale,
  getSaleById,
  listSales,
  recordTestResult,
  reviewTestResult,
  updateDraftSale,
} from './wholesaleSale.service.js';

export async function createSaleController(c: Context<HonoEnv>) {
  const { tenantId, id: userId } = c.get('user')!;
  const body = c.req.valid('json' as never) as any;
  const result = await createSale(tenantId, userId, body);
  return c.json({ success: true, data: result }, 201);
}

export async function listSalesController(c: Context<HonoEnv>) {
  const { tenantId } = c.get('user')!;
  const query = c.req.valid('query' as never) as any;
  const result = await listSales(tenantId, query);
  return c.json({ success: true, ...result });
}

export async function getSaleController(c: Context<HonoEnv>) {
  const { tenantId } = c.get('user')!;
  const { id } = c.req.valid('param' as never) as { id: string };
  const result = await getSaleById(tenantId, id);
  return c.json({ success: true, data: result });
}

export async function updateDraftSaleController(c: Context<HonoEnv>) {
  const { tenantId, id: userId } = c.get('user')!;
  const { id } = c.req.valid('param' as never) as { id: string };
  const body = c.req.valid('json' as never) as any;
  const result = await updateDraftSale(tenantId, userId, id, body);
  return c.json({ success: true, data: result });
}

export async function dispatchSaleController(c: Context<HonoEnv>) {
  const { tenantId, id: userId } = c.get('user')!;
  const { id } = c.req.valid('param' as never) as { id: string };
  const body = c.req.valid('json' as never) as { allocations: Array<{ batchId: string; qtyLiters: number }> };
  const result = await dispatchSale(tenantId, userId, id, body.allocations);
  return c.json({ success: true, data: result });
}

export async function recordTestController(c: Context<HonoEnv>) {
  const { tenantId, id: userId } = c.get('user')!;
  const { id } = c.req.valid('param' as never) as { id: string };
  const body = c.req.valid('json' as never) as any;
  const result = await recordTestResult(tenantId, userId, id, body);
  return c.json({ success: true, data: result }, 201);
}

export async function reviewTestController(c: Context<HonoEnv>) {
  const { tenantId, id: userId } = c.get('user')!;
  const { id, testId } = c.req.valid('param' as never) as { id: string; testId: string };
  const body = c.req.valid('json' as never) as any;
  const result = await reviewTestResult(tenantId, userId, id, testId, body);
  return c.json({ success: true, data: result });
}

export async function calculatePriceController(c: Context<HonoEnv>) {
  const { tenantId, id: userId } = c.get('user')!;
  const { id } = c.req.valid('param' as never) as { id: string };
  const result = await calculateSalePrice(tenantId, userId, id);
  return c.json({ success: true, data: result });
}

export async function finalizeSaleController(c: Context<HonoEnv>) {
  const { tenantId, id: userId } = c.get('user')!;
  const { id } = c.req.valid('param' as never) as { id: string };
  const result = await finalizeSale(tenantId, userId, id);
  return c.json({ success: true, data: result });
}
