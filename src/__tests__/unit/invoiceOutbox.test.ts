import { describe, expect, it } from 'vitest';
import { invoiceOutboxRetry } from '../../shared/jobs/processors/invoiceOutbox.js';
import { deliveryFingerprint } from '../../modules/deliveries/delivery.idempotency.js';

describe('invoice outbox retry policy', () => {
  it('backs off, caps the delay, and retains terminal failures', () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    expect(invoiceOutboxRetry(1, now)).toEqual({ availableAt: new Date('2026-01-01T00:01:00.000Z'), failedAt: null });
    expect(invoiceOutboxRetry(7, now)).toEqual({ availableAt: new Date('2026-01-01T01:00:00.000Z'), failedAt: null });
    expect(invoiceOutboxRetry(8, now)).toEqual({ availableAt: new Date('2026-01-01T01:00:00.000Z'), failedAt: now });
  });
});

describe('delivery request fingerprints', () => {
  it('ignores object property order and binds the request to its operation and values', () => {
    const key = deliveryFingerprint('outcome', { a: 1, b: { y: 2, x: 3 } });
    expect(deliveryFingerprint('outcome', { b: { x: 3, y: 2 }, a: 1 })).toBe(key);
    expect(deliveryFingerprint('instant', { a: 1, b: { y: 2, x: 3 } })).not.toBe(key);
    expect(deliveryFingerprint('outcome', { a: 2, b: { y: 2, x: 3 } })).not.toBe(key);
  });
});
