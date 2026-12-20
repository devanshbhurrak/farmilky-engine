import { describe, expect, it } from 'vitest';
import {
  allocateAdvanceSchema,
  buyerLedgerQuerySchema,
  recordBuyerPaymentSchema,
} from '../../modules/wholesale-buyers/wholesaleBuyerPayment.schema.js';

describe('wholesaleBuyerPayment.schema validation', () => {
  it('validates recordBuyerPaymentSchema for cash, upi, bank_transfer with allocations', () => {
    for (const paymentMethod of ['cash', 'upi', 'bank_transfer'] as const) {
      expect(
        recordBuyerPaymentSchema.safeParse({
          paymentDate: '2026-12-16',
          amount: 5000,
          paymentMethod,
          allocations: [
            { receivableTxnId: '550e8400-e29b-41d4-a716-446655440000', amount: 3000 },
            { receivableTxnId: '550e8400-e29b-41d4-a716-446655440001', amount: 2000 },
          ],
        }).success,
      ).toBe(true);
    }
  });

  it('rejects zero/negative payment amount and invalid payment method', () => {
    expect(
      recordBuyerPaymentSchema.safeParse({
        paymentDate: '2026-12-16',
        amount: 0,
        paymentMethod: 'cash',
      }).success,
    ).toBe(false);

    expect(
      recordBuyerPaymentSchema.safeParse({
        paymentDate: '2026-12-16',
        amount: 1000,
        paymentMethod: 'crypto',
      }).success,
    ).toBe(false);
  });

  it('validates allocateAdvanceSchema and buyerLedgerQuerySchema', () => {
    expect(
      allocateAdvanceSchema.safeParse({
        paymentTxnId: '550e8400-e29b-41d4-a716-446655440000',
        allocations: [{ receivableTxnId: '550e8400-e29b-41d4-a716-446655440001', amount: 2000 }],
      }).success,
    ).toBe(true);

    expect(
      buyerLedgerQuerySchema.safeParse({
        startDate: '2026-12-01',
        endDate: '2026-12-31',
        paymentMethod: 'upi',
        page: 1,
        limit: 20,
      }).success,
    ).toBe(true);
  });
});
