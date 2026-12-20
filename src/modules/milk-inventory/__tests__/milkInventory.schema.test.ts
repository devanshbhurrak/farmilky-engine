import { describe, expect, it } from 'vitest';
import {
  addStockSchema,
  adjustStockSchema,
  carryForwardSchema,
  importCollectionSchema,
  mixMilkSchema,
  openingStockSchema,
  wastageSchema,
} from '../milkInventory.schema.js';
import { createBuyerSchema } from '../../wholesale-buyers/wholesaleBuyer.schema.js';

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
