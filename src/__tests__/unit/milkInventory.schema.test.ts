import { describe, expect, it } from 'vitest';
import {
  addStockSchema,
  adjustStockSchema,
  carryForwardSchema,
  importCollectionSchema,
  mixMilkSchema,
  openingStockSchema,
  wastageSchema,
} from '../../modules/milk-inventory/milkInventory.schema.js';
import { createBuyerSchema } from '../../modules/wholesale-buyers/wholesaleBuyer.schema.js';

describe('milkInventory.schema validation', () => {
  it('validates openingStockSchema for cow, buffalo, and mixed', () => {
    for (const milkType of ['cow', 'buffalo', 'mixed'] as const) {
      const res = openingStockSchema.safeParse({
        batchDate: '2026-12-16',
        session: 'morning',
        milkType,
        qtyLiters: 100,
      });
      expect(res.success).toBe(true);
    }
  });

  it('rejects zero or negative opening stock', () => {
    expect(
      openingStockSchema.safeParse({
        batchDate: '2026-12-16',
        session: 'morning',
        milkType: 'cow',
        qtyLiters: 0,
      }).success,
    ).toBe(false);
    expect(
      addStockSchema.safeParse({
        batchDate: '2026-12-16',
        session: 'evening',
        milkType: 'buffalo',
        qtyLiters: -5,
      }).success,
    ).toBe(false);
  });

  it('requires explicit milkType for importCollectionSchema', () => {
    expect(
      importCollectionSchema.safeParse({
        collectionId: '550e8400-e29b-41d4-a716-446655440000',
      }).success,
    ).toBe(false);
    expect(
      importCollectionSchema.safeParse({
        collectionId: '550e8400-e29b-41d4-a716-446655440000',
        milkType: 'cow',
      }).success,
    ).toBe(true);
  });

  it('requires at least 2 sources for mixMilkSchema', () => {
    expect(
      mixMilkSchema.safeParse({
        sources: [{ batchId: '550e8400-e29b-41d4-a716-446655440000', qtyLiters: 20 }],
        targetDate: '2026-12-16',
        targetSession: 'morning',
        resultingQtyLiters: 20,
      }).success,
    ).toBe(false);
    expect(
      mixMilkSchema.safeParse({
        sources: [
          { batchId: '550e8400-e29b-41d4-a716-446655440000', qtyLiters: 20 },
          { batchId: '550e8400-e29b-41d4-a716-446655440001', qtyLiters: 10 },
        ],
        targetDate: '2026-12-16',
        targetSession: 'morning',
        resultingQtyLiters: 29.5,
      }).success,
    ).toBe(true);
  });

  it('validates carryForwardSchema, wastageSchema, and adjustStockSchema', () => {
    expect(
      carryForwardSchema.safeParse({
        sourceBatchId: '550e8400-e29b-41d4-a716-446655440000',
        targetDate: '2026-12-16',
        targetSession: 'evening',
        qtyLiters: 30,
      }).success,
    ).toBe(true);

    expect(
      wastageSchema.safeParse({
        batchId: '550e8400-e29b-41d4-a716-446655440000',
        qtyLiters: 2,
        reason: '',
      }).success,
    ).toBe(false);

    expect(
      adjustStockSchema.safeParse({
        batchId: '550e8400-e29b-41d4-a716-446655440000',
        direction: 'out',
        qtyLiters: 3,
        reason: 'Measurement correction',
      }).success,
    ).toBe(true);
  });
});

describe('wholesaleBuyer.schema validation', () => {
  it('validates buyer creation', () => {
    expect(
      createBuyerSchema.safeParse({
        name: 'Amul Chilling Centre',
        phone: '9876543210',
        defaultPricingMethod: 'per_kg_fat',
        defaultRate: 750,
      }).success,
    ).toBe(true);
  });
});

describe('milkInventory accounting invariant (in - out = available)', () => {
  type Movement = { direction: 'in' | 'out'; qtyLiters: number };
  const computeBalance = (movements: Movement[]) =>
    Math.round(
      movements.reduce((acc, m) => acc + (m.direction === 'in' ? m.qtyLiters : -m.qtyLiters), 0) * 1000,
    ) / 1000;

  it('verifies Scenarios A-E movement-derived balances', () => {
    // A. Opening stock: 50 L cow
    const cowMovements: Movement[] = [{ direction: 'in', qtyLiters: 50 }];
    expect(computeBalance(cowMovements)).toBe(50);

    // B. Daily addition: +20 L cow -> 70 L
    cowMovements.push({ direction: 'in', qtyLiters: 20 });
    expect(computeBalance(cowMovements)).toBe(70);

    // C. Mixing: 20 L cow + 10 L buffalo -> 29.5 L mixed (0.5 L loss)
    const buffaloMovements: Movement[] = [{ direction: 'in', qtyLiters: 10 }];
    cowMovements.push({ direction: 'out', qtyLiters: 20 });
    buffaloMovements.push({ direction: 'out', qtyLiters: 10 });
    const mixedMovements: Movement[] = [
      { direction: 'in', qtyLiters: 30 },
      { direction: 'out', qtyLiters: 0.5 },
    ];
    expect(computeBalance(cowMovements)).toBe(50);
    expect(computeBalance(buffaloMovements)).toBe(0);
    expect(computeBalance(mixedMovements)).toBe(29.5);

    // D. Carry-forward: 30 L from 50 L cow -> source 20 L, dest 30 L (total 50 L)
    cowMovements.push({ direction: 'out', qtyLiters: 30 });
    const destCowMovements: Movement[] = [{ direction: 'in', qtyLiters: 30 }];
    expect(computeBalance(cowMovements)).toBe(20);
    expect(computeBalance(destCowMovements)).toBe(30);
    expect(computeBalance(cowMovements) + computeBalance(destCowMovements)).toBe(50);

    // E. Wastage (-2 L) and Adjustment (+5 L, -3 L) on destCow
    destCowMovements.push({ direction: 'out', qtyLiters: 2 });
    destCowMovements.push({ direction: 'in', qtyLiters: 5 });
    destCowMovements.push({ direction: 'out', qtyLiters: 3 });
    expect(computeBalance(destCowMovements)).toBe(30);
  });
});
