import { describe, expect, it } from 'vitest';
import {
  normalizeTxnItem,
  normalizeUnit,
  roundMoney,
  roundQty,
  summarizeItemQuantities,
} from '../shared/utils/quantitySummary.js';

describe('normalizeUnit', () => {
  it('canonicalizes common measurement unit aliases', () => {
    expect(normalizeUnit('L')).toBe('L');
    expect(normalizeUnit('l')).toBe('L');
    expect(normalizeUnit('liters')).toBe('L');
    expect(normalizeUnit('litre')).toBe('L');
    expect(normalizeUnit('ML')).toBe('ml');
    expect(normalizeUnit('kg')).toBe('kg');
    expect(normalizeUnit('kilograms')).toBe('kg');
    expect(normalizeUnit('gm')).toBe('g');
    expect(normalizeUnit('grams')).toBe('g');
    expect(normalizeUnit('pcs')).toBe('unit');
    expect(normalizeUnit('packet')).toBe('unit');
  });

  it('preserves unknown units trimmed and returns null for missing units', () => {
    expect(normalizeUnit('  bottle  ')).toBe('bottle');
    expect(normalizeUnit('')).toBeNull();
    expect(normalizeUnit('   ')).toBeNull();
    expect(normalizeUnit(null)).toBeNull();
    expect(normalizeUnit(undefined)).toBeNull();
  });
});

describe('rounding helpers', () => {
  it('avoids floating point drift for quantities and money', () => {
    expect(roundQty(0.1 + 0.2)).toBe(0.3);
    expect(roundQty(1.255)).toBe(1.255);
    expect(roundMoney(10.1 + 20.2)).toBe(30.3);
    expect(roundQty(Number.NaN)).toBe(0);
    expect(roundMoney(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe('normalizeTxnItem', () => {
  it('normalizes valid numeric strings and aliases', () => {
    const item = normalizeTxnItem({
      productId: 'prod-1',
      productName: ' Cow Milk ',
      variantLabel: ' 1L Pack ',
      quantity: '1.500',
      unit: 'litres',
      rate: '60.00',
      amount: '90.00',
    });

    expect(item).toEqual({
      description: 'Cow Milk',
      productId: 'prod-1',
      productName: 'Cow Milk',
      variantLabel: '1L Pack',
      quantity: 1.5,
      unit: 'L',
      rate: 60,
      amount: 90,
    });
  });

  it('falls back to Item when both productName and description are missing', () => {
    const item = normalizeTxnItem({
      quantity: '2',
      unit: null,
      amount: '100',
    });

    expect(item.description).toBe('Item');
    expect(item.productName).toBeNull();
    expect(item.unit).toBeNull();
    expect(item.quantity).toBe(2);
  });

  it('handles null, blank, and non-numeric quantities without inventing values', () => {
    expect(normalizeTxnItem({ quantity: null, amount: 0 }).quantity).toBeNull();
    expect(normalizeTxnItem({ quantity: '', amount: 0 }).quantity).toBeNull();
    expect(normalizeTxnItem({ quantity: 'abc', amount: 0 }).quantity).toBeNull();
  });
});

describe('summarizeItemQuantities', () => {
  it('never combines incompatible units into a single total', () => {
    const items = [
      normalizeTxnItem({ productId: 'p1', productName: 'Cow Milk', quantity: 2, unit: 'L', rate: 60, amount: 120 }),
      normalizeTxnItem({ productId: 'p2', productName: 'Buffalo Milk', quantity: 1.5, unit: 'L', rate: 70, amount: 105 }),
      normalizeTxnItem({ productId: 'p3', productName: 'Paneer', quantity: 500, unit: 'g', rate: 0.44, amount: 220 }),
      normalizeTxnItem({ productId: 'p4', productName: 'Cow Ghee', quantity: 250, unit: 'ml', rate: 1.2, amount: 300 }),
      normalizeTxnItem({ productId: 'p5', productName: 'Butter', quantity: 1, unit: 'kg', rate: 550, amount: 550 }),
    ];

    const result = summarizeItemQuantities(items);

    expect(result.unitTotals).toEqual([
      { unit: 'L', quantity: 3.5 },
      { unit: 'ml', quantity: 250 },
      { unit: 'kg', quantity: 1 },
      { unit: 'g', quantity: 500 },
    ]);

    expect(result.productTotals).toEqual([
      { productId: 'p2', productName: 'Buffalo Milk', variantLabel: null, unit: 'L', quantity: 1.5, amount: 105 },
      { productId: 'p1', productName: 'Cow Milk', variantLabel: null, unit: 'L', quantity: 2, amount: 120 },
      { productId: 'p4', productName: 'Cow Ghee', variantLabel: null, unit: 'ml', quantity: 250, amount: 300 },
      { productId: 'p5', productName: 'Butter', variantLabel: null, unit: 'kg', quantity: 1, amount: 550 },
      { productId: 'p3', productName: 'Paneer', variantLabel: null, unit: 'g', quantity: 500, amount: 220 },
    ]);
  });

  it('keeps the same product separate when sold in different units', () => {
    const items = [
      normalizeTxnItem({ productId: 'ghee', productName: 'Cow Ghee', quantity: 250, unit: 'ml', amount: 300 }),
      normalizeTxnItem({ productId: 'ghee', productName: 'Cow Ghee', quantity: 1, unit: 'L', amount: 1100 }),
    ];

    const result = summarizeItemQuantities(items);
    expect(result.unitTotals).toEqual([
      { unit: 'L', quantity: 1 },
      { unit: 'ml', quantity: 250 },
    ]);
    expect(result.productTotals).toHaveLength(2);
  });

  it('aggregates fractional quantities and amounts accurately without float drift', () => {
    const items = [
      normalizeTxnItem({ productId: 'p1', productName: 'Cow Milk', quantity: 0.1, unit: 'L', amount: 10.1 }),
      normalizeTxnItem({ productId: 'p1', productName: 'Cow Milk', quantity: 0.2, unit: 'L', amount: 20.2 }),
      normalizeTxnItem({ productId: 'p1', productName: 'Cow Milk', quantity: 1.7, unit: 'L', amount: 30.3 }),
    ];

    const result = summarizeItemQuantities(items);
    expect(result.unitTotals).toEqual([{ unit: 'L', quantity: 2 }]);
    expect(result.productTotals[0]?.quantity).toBe(2);
    expect(result.productTotals[0]?.amount).toBe(60.6);
  });

  it('ignores zero, negative, and null quantities while preserving unspecified-unit positives', () => {
    const items = [
      normalizeTxnItem({ productId: 'p1', productName: 'Cow Milk', quantity: 0, unit: 'L', amount: 0 }),
      normalizeTxnItem({ productId: 'p1', productName: 'Cow Milk', quantity: -1, unit: 'L', amount: 0 }),
      normalizeTxnItem({ productId: 'p1', productName: 'Cow Milk', quantity: null, unit: 'L', amount: 0 }),
      normalizeTxnItem({ productId: 'p2', productName: 'Legacy Item', quantity: 3, unit: null, amount: 150 }),
    ];

    const result = summarizeItemQuantities(items);
    expect(result.unitTotals).toEqual([{ unit: null, quantity: 3 }]);
    expect(result.productTotals).toEqual([
      { productId: 'p2', productName: 'Legacy Item', variantLabel: null, unit: null, quantity: 3, amount: 150 },
    ]);
  });

  it('groups by case-insensitive product name when productId is missing (historical items)', () => {
    const items = [
      normalizeTxnItem({ productName: 'Cow Milk', quantity: 1.5, unit: 'liter', amount: 90 }),
      normalizeTxnItem({ productName: 'cow milk', quantity: 2, unit: 'L', amount: 120 }),
    ];

    const result = summarizeItemQuantities(items);
    expect(result.unitTotals).toEqual([{ unit: 'L', quantity: 3.5 }]);
    expect(result.productTotals).toHaveLength(1);
    expect(result.productTotals[0]?.quantity).toBe(3.5);
    expect(result.productTotals[0]?.amount).toBe(210);
  });
});
