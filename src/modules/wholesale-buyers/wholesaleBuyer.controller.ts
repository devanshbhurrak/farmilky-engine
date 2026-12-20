import type { Context } from 'hono';
import { AppError } from '../../shared/middleware/errorHandler.js';
import type { HonoEnv } from '../../shared/types/index.js';

function requireIdempotencyKey(c: Context<HonoEnv>): string {
  const key = c.req.header('Idempotency-Key')?.trim();
  if (!key || key.length > 128) {
    throw new AppError('Idempotency-Key header is required (1-128 chars)', 400, 'INVALID_IDEMPOTENCY_KEY');
  }
  return key;
}
import {
  createBuyer,
  getBuyerById,
  listBuyers,
  setBuyerActiveStatus,
  updateBuyer,
} from './wholesaleBuyer.service.js';
import {
  allocateBuyerAdvance,
  getBuyerBalance,
  listBuyerLedger,
  recordBuyerPayment,
} from './wholesaleBuyerPayment.service.js';

export async function listBuyersController(c: Context<HonoEnv>) {
  const { tenantId } = c.get('user')!;
  const query = c.req.valid('query' as never) as any;
  const result = await listBuyers(tenantId, query);
  return c.json({ success: true, ...result });
}

export async function getBuyerController(c: Context<HonoEnv>) {
  const { tenantId } = c.get('user')!;
  const { id } = c.req.valid('param' as never) as { id: string };
  const result = await getBuyerById(tenantId, id);
  return c.json({ success: true, data: result });
}

export async function createBuyerController(c: Context<HonoEnv>) {
  const { tenantId } = c.get('user')!;
  const userId = c.get('user')!.id;
  const body = c.req.valid('json' as never) as any;
  const result = await createBuyer(tenantId, userId, body);
  return c.json({ success: true, data: result }, 201);
}

export async function updateBuyerController(c: Context<HonoEnv>) {
  const { tenantId } = c.get('user')!;
  const userId = c.get('user')!.id;
  const { id } = c.req.valid('param' as never) as { id: string };
  const body = c.req.valid('json' as never) as any;
  const result = await updateBuyer(tenantId, userId, id, body);
  return c.json({ success: true, data: result });
}

export async function activateBuyerController(c: Context<HonoEnv>) {
  const { tenantId } = c.get('user')!;
  const userId = c.get('user')!.id;
  const { id } = c.req.valid('param' as never) as { id: string };
  const result = await setBuyerActiveStatus(tenantId, userId, id, true);
  return c.json({ success: true, data: result });
}

export async function deactivateBuyerController(c: Context<HonoEnv>) {
  const { tenantId } = c.get('user')!;
  const userId = c.get('user')!.id;
  const { id } = c.req.valid('param' as never) as { id: string };
  const result = await setBuyerActiveStatus(tenantId, userId, id, false);
  return c.json({ success: true, data: result });
}

export async function recordBuyerPaymentController(c: Context<HonoEnv>) {
  const { tenantId, id: userId } = c.get('user')!;
  const { buyerId } = c.req.valid('param' as never) as { buyerId: string };
  const body = c.req.valid('json' as never) as any;
  const idempotencyKey = requireIdempotencyKey(c);
  const result = await recordBuyerPayment(tenantId, userId, buyerId, body, idempotencyKey);
  return c.json({ success: true, data: result }, 201);
}

export async function allocateBuyerAdvanceController(c: Context<HonoEnv>) {
  const { tenantId, id: userId } = c.get('user')!;
  const { buyerId } = c.req.valid('param' as never) as { buyerId: string };
  const body = c.req.valid('json' as never) as any;
  const idempotencyKey = requireIdempotencyKey(c);
  const result = await allocateBuyerAdvance(tenantId, buyerId, body, userId, idempotencyKey);
  return c.json({ success: true, data: result }, 201);
}

export async function getBuyerBalanceController(c: Context<HonoEnv>) {
  const { tenantId } = c.get('user')!;
  const { buyerId } = c.req.valid('param' as never) as { buyerId: string };
  const result = await getBuyerBalance(tenantId, buyerId);
  return c.json({ success: true, data: result });
}

export async function listBuyerPaymentsController(c: Context<HonoEnv>) {
  const { tenantId } = c.get('user')!;
  const { buyerId } = c.req.valid('param' as never) as { buyerId: string };
  const query = c.req.valid('query' as never) as any;
  const result = await listBuyerLedger(tenantId, buyerId, { ...query, txnType: 'payment' });
  return c.json({ success: true, ...result });
}

export async function getBuyerLedgerController(c: Context<HonoEnv>) {
  const { tenantId } = c.get('user')!;
  const { buyerId } = c.req.valid('param' as never) as { buyerId: string };
  const query = c.req.valid('query' as never) as any;
  const result = await listBuyerLedger(tenantId, buyerId, query);
  return c.json({ success: true, ...result });
}
