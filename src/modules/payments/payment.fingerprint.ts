import { createHash } from 'node:crypto';
import type { PaymentJson } from '../../shared/db/schema/paymentOperations.js';

export type PaymentCommand = PaymentJson | readonly PaymentCommand[] | {
  readonly [key: string]: PaymentCommand | undefined;
};
export const PAYMENT_FINGERPRINT_VERSION = 1;

function serialize(value: PaymentCommand): string {
  if (Array.isArray(value)) return '[' + value.map(serialize).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    const fields = value as Record<string, PaymentCommand | undefined>;
    return '{' + Object.keys(fields).sort().flatMap(key => {
      const field = fields[key];
      return field === undefined ? [] : [JSON.stringify(key) + ':' + serialize(field)];
    }).join(',') + '}';
  }
  if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('Expected a finite command value');
  return JSON.stringify(value);
}

export function fingerprintPaymentCommand(command: PaymentCommand, version = PAYMENT_FINGERPRINT_VERSION) {
  if (!Number.isSafeInteger(version) || version < 1) throw new RangeError('Invalid fingerprint version');
  return {
    fingerprintVersion: version,
    fingerprint: createHash('sha256').update(serialize([version, command])).digest('hex'),
  };
}

// Call with validated receipt inputs. Source rules match payment.service.ts.
export function canonicalCustomerReceipt(input: {
  userId: string; amount: number; paymentMethod?: string; paymentRef?: string;
  transactionId?: string; receivedDate?: string; date?: string; description?: string; notes?: string;
}) {
  return {
    userId: input.userId.toLowerCase(),
    amount: input.amount.toFixed(2),
    paymentMethod: input.paymentMethod ?? 'cash',
    paymentRef: input.paymentRef ?? input.transactionId ?? null,
    receivedDate: input.receivedDate ?? input.date ?? { default: 'ist-today' },
    description: input.description ?? 'Payment received',
    notes: input.notes ?? null,
  };
}
