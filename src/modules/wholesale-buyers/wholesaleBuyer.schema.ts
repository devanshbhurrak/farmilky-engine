import { z } from 'zod';

export const buyerIdParamSchema = z.object({
  id: z.string().uuid('Invalid buyer ID'),
});

export const listBuyersQuerySchema = z.object({
  search: z.string().trim().optional(),
  isActive: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
});

export const createBuyerSchema = z.object({
  name: z.string().trim().min(2, 'Buyer name must be at least 2 characters').max(150),
  phone: z.string().trim().min(7, 'Valid phone number is required').max(20),
  contactPerson: z.string().trim().max(150).optional(),
  email: z.string().trim().email('Invalid email').optional().or(z.literal('')),
  location: z.string().trim().max(300).optional(),
  defaultPricingMethod: z.enum(['per_liter', 'per_kg', 'per_kg_fat', 'fat_snf']).optional(),
  defaultRate: z.coerce.number().nonnegative().optional(),
  defaultSnfRate: z.coerce.number().nonnegative().optional(),
  notes: z.string().max(500).optional(),
});

export const updateBuyerSchema = createBuyerSchema.partial();
