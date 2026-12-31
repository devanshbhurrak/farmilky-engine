import { describe, expect, it } from 'vitest';
import {
  buildProductSummary,
  computeTotals,
  lastDayOfMonth,
  netPayable,
} from '../../shared/services/invoiceService.js';
import type { TransactionItem } from '../../shared/db/schema/index.js';

function makeTxnItem(overrides: Partial<TransactionItem>): TransactionItem {
  return {
    id: overrides.id ?? 'item-1',
    transactionId: overrides.transactionId ?? 'txn-1',
    description: overrides.description ?? 'Milk',
    productId: overrides.productId ?? 'prod-1',
    productName: overrides.productName ?? 'Cow Milk',
    variantLabel: overrides.variantLabel ?? '1L',
    quantity: overrides.quantity ?? '1.000',
    unit: overrides.unit ?? 'L',
    rate: overrides.rate ?? '70.00',
    amount: overrides.amount ?? '70.00',
    referenceType: overrides.referenceType ?? 'delivery',
    referenceId: overrides.referenceId ?? 'del-1',
    sortOrder: overrides.sortOrder ?? 0,
  };
}

describe('invoiceService.netPayable', () => {
  it('computes full formula: prev + charges - payments - orderCredits + adjustments - refunds', () => {
    expect(
      netPayable({
        previousBalance: 500,
        totalCharges: 2000,
        totalPayments: 1200,
        orderCredits: 100,
        totalAdjustments: 50,
        totalRefunds: 0,
      }),
    ).toBe(1250);
  });

  it('reduces amount due for refunds and order credits', () => {
    expect(
      netPayable({
        previousBalance: 0,
        totalCharges: 1000,
        totalPayments: 0,
        orderCredits: 150,
        totalAdjustments: 0,
        totalRefunds: 200,
      }),
    ).toBe(650);
  });

  it('carries negative previousBalance (overpayment) forward as credit', () => {
    expect(
      netPayable({
        previousBalance: -50,
        totalCharges: 1000,
        totalPayments: 0,
        orderCredits: 0,
        totalAdjustments: 0,
        totalRefunds: 0,
      }),
    ).toBe(950);
  });

  it('rounds floating point arithmetic cleanly', () => {
    expect(
      netPayable({
        previousBalance: 0,
        totalCharges: 33.33,
        totalPayments: 11.11,
        orderCredits: 0,
        totalAdjustments: 0,
        totalRefunds: 0,
      }),
    ).toBe(22.22);
  });
});

describe('invoiceService.computeTotals', () => {
  it('buckets deliveries, orders, payments, adjustments, and refunds accurately', () => {
    const totals = computeTotals([
      { txnType: 'delivery', entryType: 'debit', amount: '70.00' },
      { txnType: 'delivery', entryType: 'debit', amount: '35.00' },
      { txnType: 'order', entryType: 'debit', amount: '200.00' },
      { txnType: 'order', entryType: 'credit', amount: '50.00' },
      { txnType: 'payment', entryType: 'credit', amount: '100.00' },
      { txnType: 'payment', entryType: 'debit', amount: '20.00' },
      { txnType: 'debit_adjustment', entryType: 'debit', amount: '15.00' },
      { txnType: 'credit_adjustment', entryType: 'credit', amount: '5.00' },
      { txnType: 'return_refund', entryType: 'credit', amount: '25.00' },
    ]);
    expect(totals).toEqual({
      totalCharges: 305,
      orderCredits: 50,
      totalPayments: 80,
      totalAdjustments: 10,
      totalRefunds: 25,
    });
  });
});

describe('invoiceService.buildProductSummary', () => {
  it('computes exact quantity, amount, and avgRate for partial (0.5 L) and extra (1.5 L) deliveries', () => {
    const summary = buildProductSummary(
      [
        makeTxnItem({ id: '1', transactionId: 't1', quantity: '0.500', rate: '70.00', amount: '35.00' }),
        makeTxnItem({ id: '2', transactionId: 't2', quantity: '1.500', rate: '70.00', amount: '105.00' }),
      ],
      0,
    );
    expect(summary).toHaveLength(1);
    expect(summary[0]).toMatchObject({
      productName: 'Cow Milk',
      unit: 'L',
      totalQuantity: '2.000',
      avgRate: '70.00',
      totalAmount: '140.00',
      paidAmount: '0.00',
      outstandingAmount: '140.00',
    });
  });

  it('preserves 3-decimal fractional quantities like 0.125 L', () => {
    const summary = buildProductSummary(
      [makeTxnItem({ id: '1', transactionId: 't1', quantity: '0.125', rate: '80.00', amount: '10.00' })],
      0,
    );
    expect(summary[0]).toMatchObject({
      totalQuantity: '0.125',
      avgRate: '80.00',
      totalAmount: '10.00',
    });
  });

  it('returns avgRate 0.00 when totalQuantity is zero', () => {
    const summary = buildProductSummary(
      [makeTxnItem({ id: '1', transactionId: 't1', quantity: '0.000', rate: '70.00', amount: '0.00' })],
      0,
    );
    expect(summary[0]).toMatchObject({
      totalQuantity: '0.000',
      avgRate: '0.00',
      totalAmount: '0.00',
    });
  });

  it('keeps different measurement units in separate summary rows', () => {
    const summary = buildProductSummary(
      [
        makeTxnItem({ id: '1', transactionId: 't1', productId: 'p1', productName: 'Paneer', variantLabel: '', unit: 'kg', quantity: '1.000', amount: '400.00' }),
        makeTxnItem({ id: '2', transactionId: 't2', productId: 'p1', productName: 'Paneer', variantLabel: '', unit: 'g', quantity: '250.000', amount: '100.00' }),
      ],
      0,
    );
    expect(summary).toHaveLength(2);
  });

  it('merges equivalent unit aliases into a single canonical summary row', () => {
    const summary = buildProductSummary(
      [
        makeTxnItem({ id: '1', transactionId: 't1', productId: 'p1', productName: 'Cow Milk', variantLabel: '', unit: 'L', quantity: '1.000', rate: '60.00', amount: '60.00' }),
        makeTxnItem({ id: '2', transactionId: 't2', productId: 'p1', productName: 'Cow Milk', variantLabel: '', unit: 'liters', quantity: '1.500', rate: '60.00', amount: '90.00' }),
      ],
      0,
    );
    expect(summary).toHaveLength(1);
    expect(summary[0]).toMatchObject({
      unit: 'L',
      totalQuantity: '2.500',
      totalAmount: '150.00',
      avgRate: '60.00',
    });
  });

  it('allocates multi-product transaction settlements pro-rata without double counting', () => {
    const settlements = new Map<string, number>([['multi-txn', 100]]);
    const summary = buildProductSummary(
      [
        makeTxnItem({ id: '1', transactionId: 'multi-txn', productId: 'p1', productName: 'Milk', variantLabel: '1L', unit: 'L', quantity: '1.000', amount: '60.00' }),
        makeTxnItem({ id: '2', transactionId: 'multi-txn', productId: 'p2', productName: 'Curd', variantLabel: '1kg', unit: 'kg', quantity: '1.000', amount: '140.00' }),
      ],
      100,
      settlements,
    );
    const totalPaid = summary.reduce((s, r) => s + Number(r.paidAmount), 0);
    expect(totalPaid).toBe(100);
    const milk = summary.find((r) => r.productName === 'Milk')!;
    const curd = summary.find((r) => r.productName === 'Curd')!;
    expect(milk.paidAmount).toBe('30.00');
    expect(milk.outstandingAmount).toBe('30.00');
    expect(curd.paidAmount).toBe('70.00');
    expect(curd.outstandingAmount).toBe('70.00');
  });

  it('absorbs rounding residual on final line of multi-product settlement (3-way split of ₹10)', () => {
    const settlements = new Map<string, number>([['split-3', 10]]);
    const summary = buildProductSummary(
      [
        makeTxnItem({ id: '1', transactionId: 'split-3', productId: 'p1', productName: 'Item A', variantLabel: '', unit: 'L', quantity: '1.000', amount: '10.00' }),
        makeTxnItem({ id: '2', transactionId: 'split-3', productId: 'p2', productName: 'Item B', variantLabel: '', unit: 'L', quantity: '1.000', amount: '10.00' }),
        makeTxnItem({ id: '3', transactionId: 'split-3', productId: 'p3', productName: 'Item C', variantLabel: '', unit: 'L', quantity: '1.000', amount: '10.00' }),
      ],
      10,
      settlements,
    );
    const totalPaid = Number(summary.reduce((s, r) => s + Number(r.paidAmount), 0).toFixed(2));
    expect(totalPaid).toBe(10);
    expect(summary.map((r) => r.paidAmount)).toEqual(['3.33', '3.33', '3.34']);
  });

  it('preserves 0.001 L, 0.125 L, 0.500 L, 1.000 L, and 1.500 L sum accurately', () => {
    const summary = buildProductSummary(
      [
        makeTxnItem({ id: '1', transactionId: 't1', quantity: '0.001', rate: '100.00', amount: '0.10' }),
        makeTxnItem({ id: '2', transactionId: 't2', quantity: '0.125', rate: '100.00', amount: '12.50' }),
        makeTxnItem({ id: '3', transactionId: 't3', quantity: '0.500', rate: '100.00', amount: '50.00' }),
        makeTxnItem({ id: '4', transactionId: 't4', quantity: '1.000', rate: '100.00', amount: '100.00' }),
        makeTxnItem({ id: '5', transactionId: 't5', quantity: '1.500', rate: '100.00', amount: '150.00' }),
      ],
      0,
    );
    expect(summary[0]).toMatchObject({
      totalQuantity: '3.126',
      totalAmount: '312.60',
      avgRate: '100.00',
    });
  });

  it('handles zero-value transaction with settlement map entry without NaN', () => {
    const settlements = new Map<string, number>([['zero-txn', 50]]);
    const summary = buildProductSummary(
      [makeTxnItem({ id: '1', transactionId: 'zero-txn', quantity: '0.000', rate: '0.00', amount: '0.00' })],
      50,
      settlements,
    );
    expect(summary[0]).toMatchObject({
      paidAmount: '0.00',
      outstandingAmount: '0.00',
      avgRate: '0.00',
    });
  });
});

describe('lastDayOfMonth', () => {
  it('returns last day of January (31)', () => {
    expect(lastDayOfMonth(2026, 1)).toBe('2026-01-31');
  });

  it('returns last day of February in a non-leap year (28)', () => {
    expect(lastDayOfMonth(2026, 2)).toBe('2026-02-28');
  });

  it('returns last day of February in a leap year (29)', () => {
    expect(lastDayOfMonth(2024, 2)).toBe('2024-02-29');
  });

  it('returns last day of April (30)', () => {
    expect(lastDayOfMonth(2026, 4)).toBe('2026-04-30');
  });

  it('returns last day of December (31)', () => {
    expect(lastDayOfMonth(2026, 12)).toBe('2026-12-31');
  });
});
