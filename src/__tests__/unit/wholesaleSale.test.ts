import { describe, expect, it } from 'vitest';
import { calculateWholesalePrice } from '../../modules/wholesale-sales/wholesalePricing.service.js';
import {
  createSaleSchema,
  dispatchSaleSchema,
  recordTestSchema,
  reviewTestSchema,
} from '../../modules/wholesale-sales/wholesaleSale.schema.js';

describe('wholesalePricing.service', () => {
  it('calculates per_liter pricing', () => {
    const res = calculateWholesalePrice({
      pricingMethod: 'per_liter',
      appliedRate: 52.5,
      acceptedQtyLiters: 100,
    });
    expect(res.calculatedAmount).toBe(5250);
    expect(res.snapshot.roundingPolicy).toBe('HALF_UP_2DP');
  });

  it('calculates per_kg pricing and requires explicit weight', () => {
    const res = calculateWholesalePrice({
      pricingMethod: 'per_kg',
      appliedRate: 50,
      acceptedWeightKg: 103.4,
    });
    expect(res.calculatedAmount).toBe(5170);

    expect(() =>
      calculateWholesalePrice({
        pricingMethod: 'per_kg',
        appliedRate: 50,
        acceptedQtyLiters: 100,
      }),
    ).toThrow();
  });

  it('calculates per_kg_fat pricing', () => {
    // 100 kg * (6.5 / 100) * 750 = 4875.00
    const res = calculateWholesalePrice({
      pricingMethod: 'per_kg_fat',
      appliedRate: 750,
      acceptedWeightKg: 100,
      acceptedFatPct: 6.5,
    });
    expect(res.calculatedAmount).toBe(4875);
  });

  it('calculates fat_snf pricing with rounding', () => {
    // 100 kg * (6.5/100) * 700 + 100 kg * (8.5/100) * 300 = 4550 + 2550 = 7100
    const res = calculateWholesalePrice({
      pricingMethod: 'fat_snf',
      appliedRate: 700,
      appliedSnfRate: 300,
      acceptedWeightKg: 100,
      acceptedFatPct: 6.5,
      acceptedSnfPct: 8.5,
    });
    expect(res.calculatedAmount).toBe(7100);
  });

  it('rejects invalid rates, FAT/SNF out of range, and unsupported methods', () => {
    expect(() =>
      calculateWholesalePrice({
        pricingMethod: 'per_kg_fat',
        appliedRate: 750,
        acceptedWeightKg: 100,
        acceptedFatPct: 20, // > 15%
      }),
    ).toThrow();

    expect(() =>
      calculateWholesalePrice({
        pricingMethod: 'unknown' as any,
        appliedRate: 50,
        acceptedQtyLiters: 10,
      }),
    ).toThrow();
  });
});

describe('wholesaleSale.schema validation', () => {
  it('validates createSaleSchema, dispatchSaleSchema, recordTestSchema, reviewTestSchema', () => {
    expect(
      createSaleSchema.safeParse({
        buyerId: '550e8400-e29b-41d4-a716-446655440000',
        saleDate: '2026-12-16',
        milkType: 'cow',
        requestedQtyLiters: 120,
        pricingMethod: 'per_kg_fat',
        appliedRate: 750,
      }).success,
    ).toBe(true);

    expect(
      dispatchSaleSchema.safeParse({
        allocations: [{ batchId: '550e8400-e29b-41d4-a716-446655440001', qtyLiters: 120 }],
      }).success,
    ).toBe(true);

    expect(
      recordTestSchema.safeParse({
        testDate: '2026-12-16',
        reportedFatPct: 6.4,
        reportedSnfPct: 8.5,
        reportedWeight: 123.6,
        weightUnit: 'kg',
      }).success,
    ).toBe(true);

    expect(
      reviewTestSchema.safeParse({
        action: 'accept',
        acceptedFatPct: 6.4,
        acceptedWeightKg: 123.6,
      }).success,
    ).toBe(true);
  });
});
