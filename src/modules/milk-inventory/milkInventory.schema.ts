import { z } from 'zod';

const dateRegex = /^\d{4}-\d{2}-\d{2}$/;

export const milkTypeZod = z.enum(['cow', 'buffalo', 'mixed']);
export const sessionZod = z.enum(['morning', 'evening']);

export const openingStockSchema = z.object({
  batchDate: z.string().regex(dateRegex, 'Invalid date format (YYYY-MM-DD)'),
  session: sessionZod,
  milkType: milkTypeZod,
  qtyLiters: z.coerce.number().positive('Quantity must be greater than 0'),
  notes: z.string().max(500).optional(),
});

export const addStockSchema = z.object({
  batchDate: z.string().regex(dateRegex, 'Invalid date format (YYYY-MM-DD)'),
  session: sessionZod,
  milkType: milkTypeZod,
  qtyLiters: z.coerce.number().positive('Quantity must be greater than 0'),
  referenceType: z.string().max(50).optional(),
  notes: z.string().max(500).optional(),
});

export const importCollectionSchema = z.object({
  collectionId: z.string().uuid('Invalid collectionId'),
  milkType: milkTypeZod,
  notes: z.string().max(500).optional(),
});

export const mixMilkSchema = z.object({
  sources: z
    .array(
      z.object({
        batchId: z.string().uuid('Invalid source batchId'),
        qtyLiters: z.coerce.number().positive('Source quantity must be greater than 0'),
      }),
    )
    .min(2, 'At least 2 source batches are required for mixing'),
  targetDate: z.string().regex(dateRegex, 'Invalid date format (YYYY-MM-DD)'),
  targetSession: sessionZod,
  resultingQtyLiters: z.coerce.number().positive('Resulting quantity must be greater than 0'),
  notes: z.string().max(500).optional(),
});

export const carryForwardSchema = z.object({
  sourceBatchId: z.string().uuid('Invalid sourceBatchId'),
  targetDate: z.string().regex(dateRegex, 'Invalid date format (YYYY-MM-DD)'),
  targetSession: sessionZod,
  qtyLiters: z.coerce.number().positive('Quantity must be greater than 0'),
  notes: z.string().max(500).optional(),
});

export const wastageSchema = z.object({
  batchId: z.string().uuid('Invalid batchId'),
  qtyLiters: z.coerce.number().positive('Quantity must be greater than 0'),
  reason: z.string().trim().min(2, 'Reason is required').max(300),
  notes: z.string().max(500).optional(),
});

export const adjustStockSchema = z.object({
  batchId: z.string().uuid('Invalid batchId'),
  direction: z.enum(['in', 'out']),
  qtyLiters: z.coerce.number().positive('Quantity must be greater than 0'),
  reason: z.string().trim().min(2, 'Reason is required').max(300),
});

export const batchIdParamSchema = z.object({
  id: z.string().uuid('Invalid batch ID'),
});

export const summaryQuerySchema = z.object({
  date: z.string().regex(dateRegex).optional(),
  session: sessionZod.optional(),
  milkType: milkTypeZod.optional(),
});

export const batchesQuerySchema = z.object({
  date: z.string().regex(dateRegex).optional(),
  session: sessionZod.optional(),
  milkType: milkTypeZod.optional(),
  status: z.enum(['active', 'exhausted', 'closed']).optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
});

export const movementsQuerySchema = z.object({
  startDate: z.string().regex(dateRegex).optional(),
  endDate: z.string().regex(dateRegex).optional(),
  session: sessionZod.optional(),
  milkType: milkTypeZod.optional(),
  movementType: z
    .enum([
      'opening_stock',
      'stock_addition',
      'collection_in',
      'mix_out',
      'mix_in',
      'carry_forward_out',
      'carry_forward_in',
      'wastage',
      'adjustment',
    ])
    .optional(),
  batchId: z.string().uuid().optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
});
