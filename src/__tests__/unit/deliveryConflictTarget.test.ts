import { drizzle } from 'drizzle-orm/node-postgres';
import type { Client } from 'pg';
import { expect, it, vi } from 'vitest';
import { insertDeliveryIfAbsent } from '../../modules/deliveries/delivery.repository.js';
import type { DBOrTx } from '../../shared/types/index.js';

it('generates a scheduling INSERT using the tenant/key conflict target', async () => {
  const query = vi.fn(async (_statement: { text: string }, _params: unknown[]) => ({ rows: [] }));
  const fakeClient = { query } as unknown as Client;
  await expect(insertDeliveryIfAbsent({
    tenantId: '00000000-0000-4000-8000-000000000001', customerId: '00000000-0000-4000-8000-000000000002',
    type: 'subscription', deliveryDate: '2026-01-01', idempotencyKey: 'scheduled-key',
  }, drizzle(fakeClient) as unknown as DBOrTx)).resolves.toBeNull();
  expect(query).toHaveBeenCalledTimes(1);
  const [statement, params] = query.mock.calls[0];
  expect(statement.text).toMatch(/on conflict\s*\("tenant_id","idempotency_key"\) do nothing/i);
  expect(params).toContain('scheduled-key');
});
