import { z } from 'zod';

const dateRegex = /^\d{4}-\d{2}-\d{2}$/;

export const buyerParamSchema = z.object({
  buyerId: z.string().uuid('Invalid buyerId'),
});

export const recordBuyerPaymentSchema = z.object({
  paymentDate: z.string().regex(dateRegex, 'Invalid date format (YYYY-MM-DD)'),
  amount: z.coerce.number().positive('Payment amount must be greater than 0'),
  paymentMethod: z.enum(['cash', 'upi', 'bank_transfer', 'card', 'online', 'COD']),
  paymentRef: z.string().trim().max(150).optional(),
  notes: z.string().max(500).optional(),
  allocations: z
    .array(
      z.object({
        receivableTxnId: z.string().uuid('Invalid receivableTxnId'),
        amount: z.coerce.number().positive('Allocation amount must be greater than 0'),
      }),
    )
    .optional(),
});

export const allocateAdvanceSchema = z.object({
  paymentTxnId: z.string().uuid('Invalid paymentTxnId'),
  allocations: z
    .array(
      z.object({
        receivableTxnId: z.string().uuid('Invalid receivableTxnId'),
        amount: z.coerce.number().positive('Allocation amount must be greater than 0'),
      }),
    )
    .min(1, 'At least one allocation is required'),
});

export const buyerLedgerQuerySchema = z.object({
  startDate: z.string().regex(dateRegex).optional(),
  endDate: z.string().regex(dateRegex).optional(),
  txnType: z.string().optional(),
  paymentMethod: z.enum(['cash', 'upi', 'bank_transfer', 'card', 'online', 'COD']).optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
});
