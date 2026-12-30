import { assertFinancialAdministrator, assertFinancialTransaction } from '../payments/payment.authorization.js';
import { withTransaction } from '../../shared/db/transaction.js';
import { invalidateAdminDashboardCache } from '../admin/admin.service.js';
import type { Context } from 'hono';
import { transactionService } from './transaction.service.js';
import { ok } from '../../shared/utils/response.js';

export const TransactionController = {
  async void(c: Context) {
    const user = c.get('user');
    const { id } = c.get('params') as { id: string };
    const body = c.get('body') as { void_reason: string };
    const reversal = await withTransaction(async (tx) => {
      await assertFinancialAdministrator(user.tenantId, user, tx);
      await assertFinancialTransaction(user.tenantId, id, tx);
      return transactionService.voidTransaction(id, user.tenantId, body.void_reason, user.id, tx);
    });
    await invalidateAdminDashboardCache(user.tenantId);
    return ok(c, reversal);
  },

  async edit(c: Context) {
    const user = c.get('user');
    const { id } = c.get('params') as { id: string };
    const body = c.get('body') as Record<string, unknown> & { void_reason: string };
    const { void_reason, ...rest } = body;
    const corrected = await withTransaction(async (tx) => {
      await assertFinancialAdministrator(user.tenantId, user, tx);
      await assertFinancialTransaction(user.tenantId, id, tx);
      return transactionService.editTransaction(id, user.tenantId, rest, void_reason, user.id, tx);
    });
    return ok(c, corrected);
  },

  async remove(c: Context) {
    const user = c.get('user');
    const { id } = c.get('params') as { id: string };
    const body = c.get('body') as { void_reason: string };
    const reversal = await withTransaction(async (tx) => {
      await assertFinancialAdministrator(user.tenantId, user, tx);
      await assertFinancialTransaction(user.tenantId, id, tx);
      return transactionService.deleteTransaction(id, user.tenantId, body.void_reason, user.id, tx);
    });
    return ok(c, reversal);
  },
};
