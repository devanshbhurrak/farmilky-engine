import { describe, expect, it } from 'vitest';
import { adjustmentSchema } from '../../modules/suppliers/supplier.schema.js';

describe('Supplier Adjustment Schema Aliases', () => {
  it('parses console adjustment payload with type=credit and date', () => {
    const input = {
      type: 'credit',
      amount: 1500,
      date: '2026-11-30',
      description: 'Festival bonus',
      category: 'quality_bonus',
    };
    const parsed = adjustmentSchema.parse(input);
    expect(parsed.entryType).toBe('credit');
    expect(parsed.effectiveDate).toBe('2026-11-30');
    expect(parsed.amount).toBe(1500);
    expect(parsed.description).toBe('Festival bonus');
    expect(parsed.category).toBe('quality_bonus');
  });

  it('parses console adjustment payload with credit_adjustment and auto-generates description if omitted', () => {
    const input = {
      type: 'credit_adjustment',
      amount: 250,
      date: '2026-11-30',
      notes: 'Adjustment note',
    };
    const parsed = adjustmentSchema.parse(input);
    expect(parsed.entryType).toBe('credit');
    expect(parsed.effectiveDate).toBe('2026-11-30');
    expect(parsed.amount).toBe(250);
    expect(parsed.description).toBe('Adjustment note');
  });

  it('parses standard backend payload with entryType=debit and effectiveDate', () => {
    const input = {
      entryType: 'debit',
      amount: 400,
      effectiveDate: '2026-11-28',
      description: 'Transport fee',
      category: 'transport',
    };
    const parsed = adjustmentSchema.parse(input);
    expect(parsed.entryType).toBe('debit');
    expect(parsed.effectiveDate).toBe('2026-11-28');
    expect(parsed.amount).toBe(400);
    expect(parsed.description).toBe('Transport fee');
    expect(parsed.category).toBe('transport');
  });
});
