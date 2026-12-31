import { describe, expect, it, vi, beforeEach } from 'vitest';
import { toDateOnlyString } from '../../shared/utils/dateUtils.js';
import { ledgerQuerySchema } from '../../modules/payments/payment.schema.js';
import { supplierPassbookQuerySchema } from '../../modules/suppliers/supplier.schema.js';

const mockListCustomerLedgerForPeriod = vi.fn();
const mockFindItemsByTransactionIds = vi.fn();
const mockFindChargeableDeliveryItemsByDeliveryIds = vi.fn();
const mockFindSupplierById = vi.fn();
const mockFindActiveByParty = vi.fn();
const mockFindCollectionsByIds = vi.fn();

vi.mock('../../modules/payments/payment.repository.js', () => ({
  findPaymentById: vi.fn(),
  listCustomerPassbook: vi.fn(),
  listCustomerLedgerForPeriod: (...args: unknown[]) => mockListCustomerLedgerForPeriod(...args),
}));

vi.mock('../../modules/transactions/transaction.repository.js', () => ({
  findItemsByTransactionIds: (...args: unknown[]) => mockFindItemsByTransactionIds(...args),
  findActiveByParty: (...args: unknown[]) => mockFindActiveByParty(...args),
  updateTransaction: vi.fn(),
}));

vi.mock('../../modules/deliveries/delivery.repository.js', () => ({
  findChargeableDeliveryItemsByDeliveryIds: (...args: unknown[]) =>
    mockFindChargeableDeliveryItemsByDeliveryIds(...args),
}));

vi.mock('../../modules/suppliers/supplier.repository.js', () => ({
  findSupplierById: (...args: unknown[]) => mockFindSupplierById(...args),
  findSupplierByPhone: vi.fn(),
  listSuppliers: vi.fn(),
  insertSupplier: vi.fn(),
  updateSupplierRow: vi.fn(),
  softDeleteSupplierRow: vi.fn(),
  countConfirmedUnsettled: vi.fn(),
  sumSupplierPayments: vi.fn(),
  hasSettlementForTxn: vi.fn(),
}));

vi.mock('../../modules/milk-collections/milkCollection.repository.js', () => ({
  findCollectionsByIds: (...args: unknown[]) => mockFindCollectionsByIds(...args),
  listConfirmedUnsettled: vi.fn(),
  unsettledRemaining: vi.fn(),
}));

import { getCustomerLedger } from '../../modules/payments/payment.service.js';
import { getSupplierPassbook } from '../../modules/suppliers/supplier.service.js';

beforeEach(() => {
  vi.clearAllMocks();
  mockFindItemsByTransactionIds.mockResolvedValue([]);
  mockFindChargeableDeliveryItemsByDeliveryIds.mockResolvedValue([]);
  mockFindCollectionsByIds.mockResolvedValue([]);
});

describe('toDateOnlyString IST boundary handling', () => {
  it('returns YYYY-MM-DD date-only strings unchanged', () => {
    expect(toDateOnlyString('2026-12-01')).toBe('2026-12-01');
    expect(toDateOnlyString('2024-02-29')).toBe('2024-02-29');
    expect(toDateOnlyString('2026-12-31')).toBe('2026-12-31');
  });

  it('converts UTC timestamps around IST midnight correctly', () => {
    // 2026-12-31 18:29:59 UTC === 2026-12-31 23:59:59 IST
    expect(toDateOnlyString('2026-12-31T18:29:59.000Z')).toBe('2026-12-31');
    // 2026-12-31 18:30:00 UTC === 2027-01-01 00:00:00 IST
    expect(toDateOnlyString('2026-12-31T18:30:00.000Z')).toBe('2027-01-01');
  });

  it('converts month-end UTC timestamp into next month in IST', () => {
    // 2024-02-29 20:00:00 UTC === 2024-03-01 01:30:00 IST
    expect(toDateOnlyString('2024-02-29T20:00:00.000Z')).toBe('2024-03-01');
  });
});

describe('supplierPassbookQuerySchema date validation', () => {
  it('accepts valid month bounds including leap day and Dec-Jan ranges', () => {
    expect(
      supplierPassbookQuerySchema.safeParse({ startDate: '2024-02-01', endDate: '2024-02-29' }).success,
    ).toBe(true);
    expect(
      supplierPassbookQuerySchema.safeParse({ startDate: '2026-12-01', endDate: '2026-12-31' }).success,
    ).toBe(true);
    expect(
      supplierPassbookQuerySchema.safeParse({ startDate: '2027-01-01', endDate: '2027-01-31' }).success,
    ).toBe(true);
  });

  it('rejects invalid calendar dates like non-leap Feb 29 or Feb 31', () => {
    expect(
      supplierPassbookQuerySchema.safeParse({ startDate: '2026-02-01', endDate: '2026-02-29' }).success,
    ).toBe(false);
    expect(
      supplierPassbookQuerySchema.safeParse({ startDate: '2026-02-01', endDate: '2026-02-31' }).success,
    ).toBe(false);
    expect(
      supplierPassbookQuerySchema.safeParse({ startDate: '2026-13-01', endDate: '2026-13-31' }).success,
    ).toBe(false);
  });

  it('rejects inverted ranges where startDate > endDate', () => {
    expect(
      supplierPassbookQuerySchema.safeParse({ startDate: '2026-12-31', endDate: '2026-12-01' }).success,
    ).toBe(false);
  });
});

describe('ledgerQuerySchema validation', () => {
  it('accepts valid month and year values', () => {
    expect(ledgerQuerySchema.safeParse({ month: '1', year: '2027' }).success).toBe(true);
    expect(ledgerQuerySchema.safeParse({ month: '12', year: '2026' }).success).toBe(true);
  });

  it('rejects out-of-range months and years', () => {
    expect(ledgerQuerySchema.safeParse({ month: '0', year: '2026' }).success).toBe(false);
    expect(ledgerQuerySchema.safeParse({ month: '13', year: '2026' }).success).toBe(false);
    expect(ledgerQuerySchema.safeParse({ month: '6', year: '1999' }).success).toBe(false);
  });
});

describe('getCustomerLedger monthly boundaries and reconciliation', () => {
  it.each([
    { year: 2024, month: 2, startDate: '2024-02-01', endDate: '2024-02-29' },
    { year: 2026, month: 2, startDate: '2026-02-01', endDate: '2026-02-28' },
    { year: 2026, month: 4, startDate: '2026-04-01', endDate: '2026-04-30' },
    { year: 2026, month: 12, startDate: '2026-12-01', endDate: '2026-12-31' },
    { year: 2027, month: 1, startDate: '2027-01-01', endDate: '2027-01-31' },
    { year: 2028, month: 2, startDate: '2028-02-01', endDate: '2028-02-29' },
  ])('queries exact bounds for $year-$month', async ({ year, month, startDate, endDate }) => {
    mockListCustomerLedgerForPeriod.mockResolvedValueOnce([]);
    const result = await getCustomerLedger('tenant-1', 'cust-1', { month, year });
    expect(mockListCustomerLedgerForPeriod).toHaveBeenCalledWith(
      'tenant-1',
      'cust-1',
      startDate,
      endDate,
      expect.anything(),
    );
    expect(result.summary.period).toEqual({ month, year, startDate, endDate });
    expect(result.entries).toHaveLength(0);
    expect(result.summary.debit).toBe(0);
    expect(result.summary.credit).toBe(0);
    expect(result.summary.net).toBe(0);
    expect(result.summary.count).toBe(0);
  });

  it('reconciles debits, credits, net, and delivery summaries across all entries', async () => {
    mockListCustomerLedgerForPeriod.mockResolvedValueOnce([
      {
        id: 'txn-1',
        partyId: 'cust-1',
        txnType: 'delivery',
        entryType: 'debit',
        amount: '120.50',
        effectiveDate: '2026-12-01',
        referenceType: 'delivery',
        referenceId: 'del-1',
      },
      {
        id: 'txn-2',
        partyId: 'cust-1',
        txnType: 'order',
        entryType: 'debit',
        amount: '80.25',
        effectiveDate: '2026-12-15',
        referenceType: 'order',
        referenceId: 'ord-1',
      },
      {
        id: 'txn-3',
        partyId: 'cust-1',
        txnType: 'payment',
        entryType: 'credit',
        amount: '150.00',
        effectiveDate: '2026-12-31',
        referenceType: null,
        referenceId: null,
      },
      {
        id: 'txn-4',
        partyId: 'cust-1',
        txnType: 'debit_adjustment',
        entryType: 'debit',
        amount: '10.00',
        effectiveDate: '2026-12-20',
        referenceType: null,
        referenceId: null,
      },
    ]);
    mockFindItemsByTransactionIds.mockResolvedValueOnce([
      {
        transactionId: 'txn-1',
        productId: 'prod-milk',
        productName: 'Cow Milk',
        variantLabel: null,
        description: 'Cow Milk',
        quantity: '2',
        unit: 'L',
        rate: '60.25',
        amount: '120.50',
      },
      {
        transactionId: 'txn-2',
        productId: 'prod-ghee',
        productName: 'Ghee',
        variantLabel: null,
        description: 'Ghee',
        quantity: '1',
        unit: 'unit',
        rate: '80.25',
        amount: '80.25',
      },
    ]);

    const result = await getCustomerLedger('tenant-1', 'cust-1', { month: 12, year: 2026 });
    expect(result.summary.count).toBe(4);
    expect(result.summary.debit).toBe(210.75);
    expect(result.summary.credit).toBe(150);
    expect(result.summary.net).toBe(60.75);
    expect(result.summary.deliveryCount).toBe(2);
    expect(result.summary.deliveryCharges).toBe(200.75);
  });

  it('does not truncate large months (250 entries)', async () => {
    const manyRows = Array.from({ length: 250 }, (_, idx) => ({
      id: `txn-${idx + 1}`,
      partyId: 'cust-1',
      txnType: 'delivery',
      entryType: 'debit',
      amount: '50.00',
      effectiveDate: `2026-12-${String((idx % 31) + 1).padStart(2, '0')}`,
      referenceType: null,
      referenceId: null,
    }));
    mockListCustomerLedgerForPeriod.mockResolvedValueOnce(manyRows);

    const result = await getCustomerLedger('tenant-1', 'cust-1', { month: 12, year: 2026 });
    expect(result.entries).toHaveLength(250);
    expect(result.summary.count).toBe(250);
    expect(result.summary.debit).toBe(12500);
    expect(result.summary.credit).toBe(0);
    expect(result.summary.net).toBe(12500);
  });
});

describe('getSupplierPassbook filtering and pagination', () => {
  it('scopes query to tenant, supplier, and exact date range with pagination metadata', async () => {
    mockFindSupplierById.mockResolvedValueOnce({ id: 'sup-1', tenantId: 'tenant-1', name: 'Dairy Farm' });
    const pageRows = Array.from({ length: 100 }, (_, i) => ({
      id: `stxn-${i + 1}`,
      txnType: 'milk_collection',
      referenceId: null,
      amount: '100.00',
      effectiveDate: '2026-12-15',
    }));
    mockFindActiveByParty.mockResolvedValueOnce({ rows: pageRows, total: 150 });

    const result = await getSupplierPassbook('tenant-1', 'sup-1', {
      startDate: '2026-12-01',
      endDate: '2026-12-31',
      page: '1',
      limit: '100',
    });

    expect(mockFindSupplierById).toHaveBeenCalledWith('tenant-1', 'sup-1', expect.anything());
    expect(mockFindActiveByParty).toHaveBeenCalledWith(
      'tenant-1',
      'supplier',
      'sup-1',
      { startDate: '2026-12-01', endDate: '2026-12-31' },
      { limit: 100, offset: 0 },
      expect.anything(),
    );
    expect(result.rows).toHaveLength(100);
    expect(result.meta).toEqual({ total: 150, page: 1, limit: 100, totalPages: 2 });
  });

  it('throws 404 when supplier does not exist in tenant', async () => {
    mockFindSupplierById.mockResolvedValueOnce(null);
    await expect(
      getSupplierPassbook('tenant-2', 'sup-1', { startDate: '2026-12-01', endDate: '2026-12-31' }),
    ).rejects.toThrow('Supplier not found');
    expect(mockFindActiveByParty).not.toHaveBeenCalled();
  });
});
