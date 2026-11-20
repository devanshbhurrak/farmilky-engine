import { describe, expect, it } from 'vitest';
import { dbOnly, tenantSlug } from './helpers.js';
import { istToday, toDateOnlyString } from '../../shared/utils/dateUtils.js';

async function makeTenant(label: string) {
  const { TenantService } = await import('../../modules/tenants/tenant.service.js');
  const slug = tenantSlug();
  const reg = await TenantService.register({
    name: `${label} ${slug}`,
    slug,
    adminName: 'Admin',
    adminEmail: `admin-${slug}@test.local`,
    adminPhone: '9876543210',
    adminPassword: 'password123',
  });
  return { tenantId: reg.tenant.id, adminId: (reg.admin as { id: string }).id, slug };
}

async function makeCustomer(slug: string, name: string) {
  const { AuthService } = await import('../../modules/users/user.service.js');
  const cust = await AuthService.register({
    name,
    phone: `9${Date.now()}${Math.floor(Math.random() * 1e5)}`,
    password: 'password123',
    tenantSlug: slug,
  } as never);
  return cust.user.id as string;
}

dbOnly('financial consistency', () => {
  it('supplier payment settles collections FIFO, supports partials, and reports real totals', async () => {
    const { createSupplier, getSupplier } = await import('../../modules/suppliers/supplier.service.js');
    const {
      generateCollections,
      confirmCollection,
    } = await import('../../modules/milk-collections/milkCollection.service.js');
    const {
      recordSupplierPayment,
      getOutstanding,
      getCollectionTotal,
      listSupplierPayments,
    } = await import('../../modules/supplier-payments/supplierPayment.service.js');
    const { db } = await import('../../shared/db/client.js');
    const { transactions } = await import('../../shared/db/schema/index.js');
    const { and, eq } = await import('drizzle-orm');

    const { tenantId, adminId } = await makeTenant('Supplier Pay Dairy');
    const today = toDateOnlyString(istToday());

    const supplier = await createSupplier(
      tenantId,
      {
        name: 'Farmer Ledger',
        phone: `8${Date.now().toString().slice(-9)}`,
        morningSession: true,
        eveningSession: true,
        defaultMorningQty: 10,
        expectedEveningQty: 5,
        defaultRatePerLiter: 50,
      } as never,
      adminId,
    );

    await generateCollections(tenantId, today, adminId);
    const { listCollectionsByDate } = await import(
      '../../modules/milk-collections/milkCollection.repository.js'
    );
    const rows = await listCollectionsByDate(tenantId, today);
    const morning = rows.find((r) => r.supplierId === supplier.id && r.session === 'morning')!;
    const evening = rows.find((r) => r.supplierId === supplier.id && r.session === 'evening')!;
    await confirmCollection(tenantId, morning.id, { actualQty: 10, ratePerLiter: 50 } as never, adminId);
    await confirmCollection(tenantId, evening.id, { actualQty: 5, ratePerLiter: 50 } as never, adminId);

    // 500 + 250 owed, nothing paid yet.
    let detail = await getSupplier(tenantId, supplier.id);
    expect(Number(detail.balance)).toBe(750);
    expect(detail.outstandingAmount).toBe(750);
    expect(detail.totalPaid).toBe(0);

    // Partial payment of 300 settles only 300 of the morning collection.
    const first = await recordSupplierPayment(
      tenantId,
      { supplierId: supplier.id, amount: 300, date: today } as never,
      adminId,
    );
    expect(first.settledTotal).toBe(300);
    expect(first.settledCount).toBe(1);

    detail = await getSupplier(tenantId, supplier.id);
    expect(Number(detail.balance)).toBe(450);
    expect(detail.outstandingAmount).toBe(450);
    expect(detail.totalPaid).toBe(300);

    const outstanding = await getOutstanding(tenantId, { supplierId: supplier.id } as never);
    expect(outstanding.outstanding[0]!.outstandingAmount).toBe(450);

    // Paying 500 clears the remaining 450 and leaves a 50 advance.
    const second = await recordSupplierPayment(
      tenantId,
      { supplierId: supplier.id, amount: 500, date: today } as never,
      adminId,
    );
    expect(second.settledTotal).toBe(450);
    expect(second.unappliedAmount).toBe(50);
    expect(second.adjustment).toBeNull();

    detail = await getSupplier(tenantId, supplier.id);
    expect(Number(detail.balance)).toBe(-50);
    expect(detail.outstandingAmount).toBe(0);
    expect(detail.totalPaid).toBe(800);

    // No synthetic payment-difference adjustments were written.
    const adjustmentRows = await db
      .select({ id: transactions.id })
      .from(transactions)
      .where(
        and(
          eq(transactions.tenantId, tenantId),
          eq(transactions.partyType, 'supplier'),
          eq(transactions.txnType, 'supplier_adjustment'),
        ),
      );
    expect(adjustmentRows).toHaveLength(0);

    const total = await getCollectionTotal(
      tenantId,
      { supplierId: supplier.id, startDate: today, endDate: today } as never,
    );
    expect(total.total).toBe(750);
    expect(total.collectionTotal).toBe(750);

    const list = await listSupplierPayments(tenantId, { supplierId: supplier.id } as never);
    expect(list.rows).toHaveLength(2);
    expect(list.rows[0]!.supplierName).toBe('Farmer Ledger');
    expect(typeof list.rows[0]!.amount).toBe('number');
  });

  it('editing a payment re-allocates its settlements across open debits', async () => {
    const { recordPayment, updatePayment } = await import(
      '../../modules/payments/payment.service.js'
    );
    const { settlementService } = await import('../../modules/transactions/settlement.service.js');
    const { transactionService } = await import('../../modules/transactions/transaction.service.js');
    const { db } = await import('../../shared/db/client.js');

    const { tenantId, adminId, slug } = await makeTenant('Payment Edit Dairy');
    const userId = await makeCustomer(slug, 'Edit Customer');

    const d1 = await transactionService.createTransaction({
      tenantId,
      partyType: 'customer',
      partyId: userId,
      txnType: 'delivery',
      entryType: 'debit',
      amount: 200,
      effectiveDate: '2026-09-15',
      description: 'September delivery',
      createdById: adminId,
    });
    const d2 = await transactionService.createTransaction({
      tenantId,
      partyType: 'customer',
      partyId: userId,
      txnType: 'delivery',
      entryType: 'debit',
      amount: 300,
      effectiveDate: '2026-10-10',
      description: 'October delivery',
      createdById: adminId,
    });

    const payment = await recordPayment(
      tenantId,
      { userId, amount: 200, date: '2026-10-15', paymentMethod: 'cash' } as never,
      adminId,
    );
    let s1 = await settlementService.getDebitSettlementStatus(tenantId, d1.id, db as never);
    let s2 = await settlementService.getDebitSettlementStatus(tenantId, d2.id, db as never);
    expect(s1.status).toBe('paid');
    expect(s2.status).toBe('unpaid');

    // Increase the payment: the replacement must be re-allocated, not left open.
    await updatePayment(
      (payment as { id: string }).id,
      tenantId,
      { amount: 300, void_reason: 'corrected amount' } as never,
      adminId,
    );

    s1 = await settlementService.getDebitSettlementStatus(tenantId, d1.id, db as never);
    s2 = await settlementService.getDebitSettlementStatus(tenantId, d2.id, db as never);
    expect(s1.status).toBe('paid');
    expect(s2.paidAmount).toBe(100);
    expect(s2.outstandingAmount).toBe(200);
  });

  it('balance summary aggregates the whole tenant and respects search', async () => {
    const { getCustomerBalanceSummary } = await import(
      '../../modules/users/user.repository.js'
    );
    const { transactionService } = await import('../../modules/transactions/transaction.service.js');

    const { tenantId, adminId, slug } = await makeTenant('Balance Summary Dairy');
    const suffix = Date.now().toString().slice(-6);
    const debtorId = await makeCustomer(slug, `Debtor ${suffix}`);
    const creditorId = await makeCustomer(slug, `Creditor ${suffix}`);
    await makeCustomer(slug, `Settled ${suffix}`);

    await transactionService.createTransaction({
      tenantId,
      partyType: 'customer',
      partyId: debtorId,
      txnType: 'delivery',
      entryType: 'debit',
      amount: 500,
      effectiveDate: '2026-10-01',
      description: 'Delivery',
      createdById: adminId,
    });
    await transactionService.createTransaction({
      tenantId,
      partyType: 'customer',
      partyId: creditorId,
      txnType: 'payment',
      entryType: 'credit',
      amount: 100,
      effectiveDate: '2026-10-01',
      description: 'Advance payment',
      createdById: adminId,
    });

    const summary = await getCustomerBalanceSummary(tenantId);
    expect(summary.totalCustomers).toBe(3);
    expect(summary.debtorCount).toBe(1);
    expect(summary.creditorCount).toBe(1);
    expect(summary.settledCount).toBe(1);
    expect(summary.totalDebt).toBe(500);
    expect(summary.totalAdvances).toBe(100);
    expect(summary.netBalance).toBe(400);

    const filtered = await getCustomerBalanceSummary(tenantId, { search: `Debtor ${suffix}` });
    expect(filtered.totalCustomers).toBe(1);
    expect(filtered.totalDebt).toBe(500);
  });

  it('dashboard revenue and profit net out voided deliveries and expenses', async () => {
    const { getAdminStats, getProfitStats } = await import('../../modules/admin/admin.service.js');
    const { transactionService } = await import('../../modules/transactions/transaction.service.js');
    const { createExpense, removeExpense } = await import(
      '../../modules/expenses/expense.service.js'
    );

    const { tenantId, adminId, slug } = await makeTenant('Reporting Dairy');
    const userId = await makeCustomer(slug, 'Reporting Customer');
    const today = toDateOnlyString(istToday());

    const charge = await transactionService.createTransaction({
      tenantId,
      partyType: 'customer',
      partyId: userId,
      txnType: 'delivery',
      entryType: 'debit',
      amount: 500,
      effectiveDate: today,
      description: 'Delivery',
      createdById: adminId,
    });

    let stats = await getAdminStats(tenantId);
    expect(stats.total_revenue).toBe(500);
    expect(stats.monthly_revenue).toBe(500);

    await transactionService.voidTransaction(charge.id, tenantId, 'test reversal', adminId);
    stats = await getAdminStats(tenantId);
    expect(stats.total_revenue).toBe(0);
    expect(stats.monthly_revenue).toBe(0);

    const expense = await createExpense(
      tenantId,
      { amount: 300, category: 'miscellaneous', description: 'Test expense', date: today } as never,
      adminId,
    );
    let profit = await getProfitStats(tenantId);
    expect(profit.today.expenses).toBe(300);
    expect(profit.today.revenue).toBe(0);
    expect(profit.today.profit).toBe(-300);

    await removeExpense(
      (expense as { id: string }).id,
      tenantId,
      { void_reason: 'test delete' } as never,
      adminId,
    );
    profit = await getProfitStats(tenantId);
    expect(profit.today.expenses).toBe(0);
    expect(profit.today.profit).toBe(0);
  });
});
