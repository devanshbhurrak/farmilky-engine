import { AppError } from '../../shared/middleware/errorHandler.js';

export type WholesalePricingMethod = 'per_liter' | 'per_kg' | 'per_kg_fat' | 'fat_snf';

export interface PricingInput {
  pricingMethod: WholesalePricingMethod;
  appliedRate: number;
  appliedSnfRate?: number | null;
  acceptedQtyLiters?: number | null;
  acceptedWeightKg?: number | null;
  acceptedFatPct?: number | null;
  acceptedSnfPct?: number | null;
}

export interface PricingResult {
  calculatedAmount: number;
  snapshot: {
    version: 1;
    pricingMethod: WholesalePricingMethod;
    appliedRate: number;
    appliedSnfRate: number | null;
    acceptedQtyLiters: number | null;
    acceptedWeightKg: number | null;
    acceptedFatPct: number | null;
    acceptedSnfPct: number | null;
    roundingPolicy: 'HALF_UP_2DP';
    calculatedAmount: number;
  };
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function assertPositive(val: number | null | undefined, label: string): number {
  if (val == null || !Number.isFinite(val) || val <= 0) {
    throw new AppError(`${label} must be a positive number`, 400, 'INVALID_PRICING_INPUT');
  }
  return val;
}

function assertPct(val: number | null | undefined, label: string, max: number): number {
  if (val == null || !Number.isFinite(val) || val <= 0 || val > max) {
    throw new AppError(`${label} must be between 0 and ${max}%`, 400, 'INVALID_PRICING_INPUT');
  }
  return val;
}

export function calculateWholesalePrice(input: PricingInput): PricingResult {
  const rate = assertPositive(input.appliedRate, 'Applied rate');
  let rawAmount = 0;

  switch (input.pricingMethod) {
    case 'per_liter': {
      const liters = assertPositive(input.acceptedQtyLiters, 'Accepted quantity (litres)');
      rawAmount = liters * rate;
      break;
    }
    case 'per_kg': {
      const kg = assertPositive(input.acceptedWeightKg, 'Accepted weight (kg)');
      rawAmount = kg * rate;
      break;
    }
    case 'per_kg_fat': {
      const kg = assertPositive(input.acceptedWeightKg, 'Accepted weight (kg)');
      const fat = assertPct(input.acceptedFatPct, 'Accepted FAT %', 15);
      rawAmount = kg * (fat / 100) * rate;
      break;
    }
    case 'fat_snf': {
      const kg = assertPositive(input.acceptedWeightKg, 'Accepted weight (kg)');
      const fat = assertPct(input.acceptedFatPct, 'Accepted FAT %', 15);
      const snf = assertPct(input.acceptedSnfPct, 'Accepted SNF %', 15);
      const snfRate = assertPositive(input.appliedSnfRate, 'Applied SNF rate');
      rawAmount = kg * (fat / 100) * rate + kg * (snf / 100) * snfRate;
      break;
    }
    default:
      throw new AppError(`Unsupported pricing method: ${String(input.pricingMethod)}`, 400, 'UNSUPPORTED_PRICING_METHOD');
  }

  const calculatedAmount = round2(rawAmount);

  return {
    calculatedAmount,
    snapshot: {
      version: 1,
      pricingMethod: input.pricingMethod,
      appliedRate: rate,
      appliedSnfRate: input.appliedSnfRate ?? null,
      acceptedQtyLiters: input.acceptedQtyLiters ?? null,
      acceptedWeightKg: input.acceptedWeightKg ?? null,
      acceptedFatPct: input.acceptedFatPct ?? null,
      acceptedSnfPct: input.acceptedSnfPct ?? null,
      roundingPolicy: 'HALF_UP_2DP',
      calculatedAmount,
    },
  };
}
