import type { Context } from 'hono';
import type { AuthUser } from '../../shared/types/index.js';
import { created, ok, paginated } from '../../shared/utils/response.js';
import { invalidateAdminDashboardCache } from '../admin/admin.service.js';
import { assertFinancialAdministrator, assertPaymentCustomer } from './payment.authorization.js';
import { canonicalCustomerReceipt, fingerprintPaymentCommand } from './payment.fingerprint.js';
import { collectionKey, publicReceipt, receiptSnapshot, runKeyedCollection } from './payment.collectionOperation.js';
import type {
  DeletePaymentInput,
  LedgerQuery,
  PassbookQuery,
  PaymentIdParam,
  PaymentUserParam,
  RecordPaymentInput,
  UpdatePaymentInput,
} from './payment.schema.js';
import {
  deletePayment,
  finishCustomerReceipt,
  getCustomerLedger,
  getPassbook,
  prepareCustomerReceipt,
  reconcilePayment,
  recordPayment,
  updatePayment,
} from './payment.service.js';

export const myPassbookController = async (c: Context) => {
  const user = c.get('user') as AuthUser;
  const query = (c.get('query') ?? {}) as PassbookQuery;
  const { rows, meta } = await getPassbook(user.tenantId, user.id, query);
  return paginated(c, rows, meta);
};

export const userPassbookController = async (c: Context) => {
  const user = c.get('user') as AuthUser;
  const params = c.get('params') as PaymentUserParam;
  const query = (c.get('query') ?? {}) as PassbookQuery;
  const { rows, meta } = await getPassbook(user.tenantId, params.userId, query);
  return paginated(c, rows, meta);
};

export const userLedgerController = async (c: Context) => {
  const user = c.get('user') as AuthUser;
  const params = c.get('params') as PaymentUserParam;
  const query = (c.get('query') ?? {}) as LedgerQuery;
  const ledger = await getCustomerLedger(user.tenantId, params.userId, query);
  return ok(c, ledger);
};

export const recordPaymentController = async (c: Context) => {
  const user = c.get('user') as AuthUser;
  const body = c.get('body') as RecordPaymentInput;
  const key = collectionKey(c.req.header('Idempotency-Key'));
  if (key !== undefined) {
    const command = canonicalCustomerReceipt(body);
    const data = await runKeyedCollection({
      tenantId: user.tenantId, actorId: user.id, key, operation: 'customer.record',
      resourceType: 'customer', resourceKey: command.userId, ...fingerprintPaymentCommand(command),
    }, 201, async tx => {
      await assertFinancialAdministrator(user.tenantId, user, tx);
      await assertPaymentCustomer(user.tenantId, command.userId, tx);
      return true;
    }, async tx => {
      const receipt = await prepareCustomerReceipt(user.tenantId, body, user, tx);
      return {
        data: receiptSnapshot(receipt),
        references: { resultTransactionId: receipt.id, resultCustomerId: command.userId },
        effects: async () => {
          await finishCustomerReceipt(user.tenantId, body, receipt);
          await invalidateAdminDashboardCache(user.tenantId);
        },
      };
    });
    return created(c, publicReceipt(data, {
      description: command.description, notes: command.notes, paymentRef: command.paymentRef,
    }));
  }
  const txn = await recordPayment(user.tenantId, body, user);
  void invalidateAdminDashboardCache(user.tenantId).catch(() => undefined);
  return created(c, txn);
};

export const updatePaymentController = async (c: Context) => {
  const user = c.get('user') as AuthUser;
  const params = c.get('params') as PaymentIdParam;
  const body = c.get('body') as UpdatePaymentInput;
  const updated = await updatePayment(params.id, user.tenantId, body, user);
  void invalidateAdminDashboardCache(user.tenantId).catch(() => undefined);
  return ok(c, updated);
};

export const reconcilePaymentController = async (c: Context) => {
  const user = c.get('user') as AuthUser;
  const params = c.get('params') as PaymentIdParam;
  const result = await reconcilePayment(params.id, user.tenantId, user);
  void invalidateAdminDashboardCache(user.tenantId).catch(() => undefined);
  return ok(c, result);
};

export const deletePaymentController = async (c: Context) => {
  const user = c.get('user') as AuthUser;
  const params = c.get('params') as PaymentIdParam;
  const body = c.get('body') as DeletePaymentInput;
  const result = await deletePayment(params.id, user.tenantId, body, user);
  void invalidateAdminDashboardCache(user.tenantId).catch(() => undefined);
  return ok(c, result);
};
