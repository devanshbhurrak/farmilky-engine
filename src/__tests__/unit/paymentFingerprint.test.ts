import { expect, it } from 'vitest';
import { canonicalCustomerReceipt, fingerprintPaymentCommand } from '../../modules/payments/payment.fingerprint.js';

it('canonicalizes nested object order and preserves array order', () => {
  const first = fingerprintPaymentCommand({ z: [{ b: 2, a: 1 }], a: 0 });
  expect(fingerprintPaymentCommand({ a: 0, z: [{ a: 1, b: 2 }] })).toEqual(first);
  expect(fingerprintPaymentCommand([1, 2])).not.toEqual(fingerprintPaymentCommand([2, 1]));
});

it('preserves edit omissions and distinguishes explicit null', () => {
  expect(fingerprintPaymentCommand({ notes: undefined })).toEqual(fingerprintPaymentCommand({}));
  expect(fingerprintPaymentCommand({ notes: null })).not.toEqual(fingerprintPaymentCommand({}));
});

it('normalizes receipt aliases, cash defaults, and ledger precision', () => {
  const input = { userId: 'ABCD', amount: 10.001 };
  const aliased = canonicalCustomerReceipt({ ...input, transactionId: 'ref', date: '2026-01-01' });
  const canonical = canonicalCustomerReceipt({
    ...input, amount: 10, userId: 'abcd', paymentMethod: 'cash', paymentRef: 'ref', receivedDate: '2026-01-01',
  });
  expect(fingerprintPaymentCommand(aliased)).toEqual(fingerprintPaymentCommand(canonical));
  expect(fingerprintPaymentCommand({ ...canonical, amount: '10.01' })).not.toEqual(fingerprintPaymentCommand(canonical));
});

it('leaves an omitted receipt date unresolved and versions the fingerprint', () => {
  const command = canonicalCustomerReceipt({ userId: 'customer', amount: 10 });
  expect(command.receivedDate).toEqual({ default: 'ist-today' });
  expect(fingerprintPaymentCommand(command)).not.toEqual(fingerprintPaymentCommand({ ...command, receivedDate: '2026-01-01' }));
  expect(fingerprintPaymentCommand(command, 2)).toMatchObject({ fingerprintVersion: 2 });
  expect(fingerprintPaymentCommand(command, 2).fingerprint).not.toBe(fingerprintPaymentCommand(command).fingerprint);
});
