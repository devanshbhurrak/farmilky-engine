import { describe, expect, it } from 'vitest';
import {
  planSupplierSettlements,
  type SupplierOutstandingLike,
} from '../../modules/supplier-payments/supplierPayment.service.js';

function item(
  txnId: string,
  txnAmount: number,
  settledAmount = 0,
  collectionDate = '2026-10-01',
  session = 'morning',
): SupplierOutstandingLike {
  return {
    txnId,
    collectionDate,
    session,
    txnAmount: txnAmount.toFixed(2),
    settledAmount: settledAmount.toFixed(2),
  };
}

describe('planSupplierSettlements', () => {
  it('pays a single collection in full', () => {
    const plan = planSupplierSettlements([item('a', 1000)], 1000);
    expect(plan.allocations).toEqual([{ txnId: 'a', amount: 1000 }]);
    expect(plan.settledTotal).toBe(1000);
    expect(plan.unappliedAmount).toBe(0);
  });

  it('leaves a remainder on partial payment instead of settling the whole row', () => {
    const plan = planSupplierSettlements([item('a', 1000)], 600);
    expect(plan.allocations).toEqual([{ txnId: 'a', amount: 600 }]);
    expect(plan.settledTotal).toBe(600);
    expect(plan.unappliedAmount).toBe(0);
  });

  it('treats an overpayment as an advance (never allocates more than owed)', () => {
    const plan = planSupplierSettlements([item('a', 1000)], 1200);
    expect(plan.allocations).toEqual([{ txnId: 'a', amount: 1000 }]);
    expect(plan.settledTotal).toBe(1000);
    expect(plan.unappliedAmount).toBe(200);
  });

  it('allocates oldest collections first and partially fills the last one', () => {
    const plan = planSupplierSettlements(
      [
        item('b', 300, 0, '2026-10-10'),
        item('a', 200, 0, '2026-09-15'),
      ],
      350,
    );
    expect(plan.allocations).toEqual([
      { txnId: 'a', amount: 200 },
      { txnId: 'b', amount: 150 },
    ]);
    expect(plan.settledTotal).toBe(350);
    expect(plan.unappliedAmount).toBe(0);
  });

  it('respects already-settled amounts on a partially paid collection', () => {
    const plan = planSupplierSettlements([item('a', 1000, 400)], 300);
    expect(plan.allocations).toEqual([{ txnId: 'a', amount: 300 }]);
    expect(plan.unappliedAmount).toBe(0);
  });

  it('skips fully settled collections', () => {
    const plan = planSupplierSettlements(
      [item('a', 500, 500), item('b', 200, 0, '2026-10-02')],
      200,
    );
    expect(plan.allocations).toEqual([{ txnId: 'b', amount: 200 }]);
  });

  it('is a no-op for a zero payment', () => {
    const plan = planSupplierSettlements([item('a', 100)], 0);
    expect(plan.allocations).toEqual([]);
    expect(plan.settledTotal).toBe(0);
    expect(plan.unappliedAmount).toBe(0);
  });

  it('keeps paise-level precision', () => {
    const plan = planSupplierSettlements([item('a', 33.33)], 11.11);
    expect(plan.allocations).toEqual([{ txnId: 'a', amount: 11.11 }]);
    expect(plan.settledTotal).toBe(11.11);
  });

  it('never allocates a negative amount', () => {
    const plan = planSupplierSettlements([item('a', 100)], 50);
    for (const a of plan.allocations) expect(a.amount).toBeGreaterThan(0);
  });
});
