import { z } from 'zod';

const dateRegex = /^\d{4}-\d{2}-\d{2}$/;

export const saleIdParamSchema = z.object({
  id: z.string().uuid('Invalid sale ID'),
});

export const testIdParamSchema = z.object({
  id: z.string().uuid('Invalid sale ID'),
  testId: z.string().uuid('Invalid test ID'),
});

export const createSaleSchema = z.object({
  buyerId: z.string().uuid('Invalid buyerId'),
  saleDate: z.string().regex(dateRegex, 'Invalid date format (YYYY-MM-DD)'),
  milkType: z.enum(['cow', 'buffalo', 'mixed']),
  requestedQtyLiters: z.coerce.number().positive('Requested quantity must be greater than 0'),
  pricingMethod: z.enum(['per_liter', 'per_kg', 'per_kg_fat', 'fat_snf']),
  appliedRate: z.coerce.number().positive('Applied rate must be greater than 0'),
  appliedSnfRate: z.coerce.number().positive().optional(),
  notes: z.string().max(500).optional(),
});

export const updateDraftSaleSchema = createSaleSchema.partial();

export const listSalesQuerySchema = z.object({
  buyerId: z.string().uuid().optional(),
  status: z.enum(['draft', 'dispatched', 'tested', 'finalized', 'cancelled']).optional(),
  milkType: z.enum(['cow', 'buffalo', 'mixed']).optional(),
  startDate: z.string().regex(dateRegex).optional(),
  endDate: z.string().regex(dateRegex).optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
});

export const dispatchSaleSchema = z.object({
  allocations: z
    .array(
      z.object({
        batchId: z.string().uuid('Invalid batchId'),
        qtyLiters: z.coerce.number().positive('Allocation quantity must be greater than 0'),
      }),
    )
    .min(1, 'At least one batch allocation is required'),
});

export const recordTestSchema = z.object({
  testDate: z.string().regex(dateRegex, 'Invalid date format (YYYY-MM-DD)'),
  reportedFatPct: z.coerce.number().positive().max(15).optional(),
  reportedSnfPct: z.coerce.number().positive().max(15).optional(),
  reportedWeight: z.coerce.number().positive().optional(),
  weightUnit: z.enum(['kg', 'liters']).optional(),
  notes: z.string().max(500).optional(),
});

export const reviewTestSchema = z.object({
  action: z.enum(['accept', 'reject']),
  acceptedFatPct: z.coerce.number().positive().max(15).optional(),
  acceptedSnfPct: z.coerce.number().positive().max(15).optional(),
  acceptedWeightKg: z.coerce.number().positive().optional(),
  acceptedQtyLiters: z.coerce.number().positive().optional(),
  notes: z.string().max(500).optional(),
});
