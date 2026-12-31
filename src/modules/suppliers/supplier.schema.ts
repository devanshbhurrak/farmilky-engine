import { z } from 'zod';
import { istToday, toDateOnlyString } from '../../shared/utils/dateUtils.js';

function isValidCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

const dateString = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD')
  .refine(isValidCalendarDate, 'date must be a valid calendar date');
const phoneSchema = z.string().regex(/^[6-9]\d{9}$/, 'phone must be a 10-digit Indian mobile number');
const pincodeSchema = z.string().regex(/^[1-9][0-9]{5}$/, 'pincode must be a valid 6-digit Indian pincode').optional();

function todayString(): string {
  return toDateOnlyString(istToday());
}

export const createSupplierSchema = z.object({
  name: z.string().min(1, 'name is required'),
  phone: phoneSchema,
  email: z.string().email().optional(),
  location: z.string().optional(),
  pincode: pincodeSchema,
  joiningDate: dateString.optional(),
  morningSession: z.boolean().default(true),
  eveningSession: z.boolean().default(false),
  defaultMorningQty: z.number().min(0).default(0),
  expectedEveningQty: z.number().min(0).default(0),
  defaultRatePerLiter: z.number().min(0).default(0),
  bankAccountNo: z.string().optional(),
  bankIfsc: z.string().optional(),
  bankName: z.string().optional(),
  bankHolderName: z.string().optional(),
  notes: z.string().optional(),
  linkedUserId: z.string().uuid().optional(),
});

export const updateSupplierSchema = createSupplierSchema.partial();

export const statusSchema = z.object({
  isActive: z.boolean(),
});

export const adjustmentCategorySchema = z.enum([
  'advance',
  'transport',
  'quality_bonus',
  'quality_penalty',
  'rounding',
  'payment_difference',
  'other',
]);

export const adjustmentSchema = z
  .object({
    amount: z.number().positive(),
    entryType: z.enum(['debit', 'credit']).optional(),
    // Accepted as alias from frontend forms
    type: z.enum(['debit', 'credit', 'debit_adjustment', 'credit_adjustment']).optional(),
    category: adjustmentCategorySchema.default('other'),
    effectiveDate: dateString.optional(),
    // Accepted as alias from frontend forms
    date: dateString.optional(),
    description: z.string().optional(),
    notes: z.string().optional(),
  })
  .transform((data) => {
    let resolvedEntryType: 'debit' | 'credit' = 'credit';
    if (data.entryType) {
      resolvedEntryType = data.entryType;
    } else if (data.type) {
      resolvedEntryType = data.type.includes('debit') ? 'debit' : 'credit';
    }
    const resolvedDate = data.effectiveDate ?? data.date ?? todayString();
    const resolvedDesc =
      data.description?.trim() ||
      data.notes?.trim() ||
      `Supplier ${resolvedEntryType} adjustment (${data.category})`;

    return {
      amount: data.amount,
      entryType: resolvedEntryType,
      category: data.category,
      effectiveDate: resolvedDate,
      description: resolvedDesc,
      notes: data.notes,
    };
  });

export const deleteAdjustmentSchema = z.object({
  void_reason: z.string().min(1, 'void_reason is required'),
});

export const supplierIdParamSchema = z.object({
  id: z.string().uuid(),
});

export const supplierAdjustmentParamSchema = z.object({
  id: z.string().uuid(),
  adjId: z.string().uuid(),
});

export const supplierListQuerySchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  search: z.string().max(120).optional(),
  status: z.enum(['all', 'active', 'inactive']).optional(),
  balance: z.enum(['all', 'due', 'clear']).optional(),
});

export const supplierPassbookQuerySchema = z
  .object({
    page: z.string().optional(),
    limit: z.string().optional(),
    startDate: dateString.optional(),
    endDate: dateString.optional(),
  })
  .refine((q) => !q.startDate || !q.endDate || q.startDate <= q.endDate, {
    message: 'startDate must be on or before endDate',
    path: ['startDate'],
  });

export type CreateSupplierInput = z.infer<typeof createSupplierSchema>;
export type UpdateSupplierInput = z.infer<typeof updateSupplierSchema>;
export type StatusInput = z.infer<typeof statusSchema>;
export type AdjustmentInput = z.infer<typeof adjustmentSchema>;
export type DeleteAdjustmentInput = z.infer<typeof deleteAdjustmentSchema>;
export type SupplierIdParam = z.infer<typeof supplierIdParamSchema>;
export type SupplierAdjustmentParam = z.infer<typeof supplierAdjustmentParamSchema>;
export type SupplierListQuery = z.infer<typeof supplierListQuerySchema>;
export type SupplierPassbookQuery = z.infer<typeof supplierPassbookQuerySchema>;
