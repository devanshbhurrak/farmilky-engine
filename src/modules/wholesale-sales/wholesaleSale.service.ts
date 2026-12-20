import { and, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { db } from '../../shared/db/client.js';
import { withTransaction } from '../../shared/db/transaction.js';
import {
  milkBatches,
  milkBatchMovements,
  wholesaleBuyers,
  wholesaleSaleAllocations,
  wholesaleSales,
  wholesaleSaleTests,
} from '../../shared/db/schema/index.js';
import { AppError } from '../../shared/middleware/errorHandler.js';
import { transactionService } from '../transactions/transaction.service.js';
import { calculateWholesalePrice, type WholesalePricingMethod } from './wholesalePricing.service.js';

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function toFixed3(n: number): string {
  return round3(n).toFixed(3);
}

function generateSaleNumber(saleDate: string): string {
  const compact = saleDate.replace(/-/g, '');
  const rand = Math.random().toString(36).substring(2, 6).toUpperCase();
  return `WS-${compact}-${rand}`;
}

export async function createSale(
  tenantId: string,
  userId: string,
  input: {
    buyerId: string;
    saleDate: string;
    milkType: 'cow' | 'buffalo' | 'mixed';
    requestedQtyLiters: number;
    pricingMethod: WholesalePricingMethod;
    appliedRate: number;
    appliedSnfRate?: number;
    notes?: string;
  },
) {
  const [buyer] = await db
    .select()
    .from(wholesaleBuyers)
    .where(and(eq(wholesaleBuyers.id, input.buyerId), eq(wholesaleBuyers.tenantId, tenantId)))
    .limit(1);

  if (!buyer) {
    throw new AppError('Wholesale buyer not found', 404, 'BUYER_NOT_FOUND');
  }
  if (!buyer.isActive) {
    throw new AppError('Cannot create sale for an inactive buyer', 400, 'BUYER_INACTIVE');
  }
  if (input.pricingMethod === 'fat_snf' && !input.appliedSnfRate) {
    throw new AppError('appliedSnfRate is required for fat_snf pricing', 400, 'INVALID_PRICING_INPUT');
  }

  const [sale] = await db
    .insert(wholesaleSales)
    .values({
      tenantId,
      buyerId: input.buyerId,
      saleNumber: generateSaleNumber(input.saleDate),
      saleDate: input.saleDate,
      milkType: input.milkType,
      status: 'draft',
      requestedQtyLiters: toFixed3(input.requestedQtyLiters),
      pricingMethod: input.pricingMethod,
      appliedRate: input.appliedRate.toFixed(2),
      appliedSnfRate: input.appliedSnfRate != null ? input.appliedSnfRate.toFixed(2) : null,
      notes: input.notes,
      createdById: userId,
      updatedById: userId,
    })
    .returning();

  return sale;
}

export async function listSales(
  tenantId: string,
  filters: {
    buyerId?: string;
    status?: 'draft' | 'dispatched' | 'tested' | 'finalized' | 'cancelled';
    milkType?: 'cow' | 'buffalo' | 'mixed';
    startDate?: string;
    endDate?: string;
    page: number;
    limit: number;
  },
) {
  const conditions = [eq(wholesaleSales.tenantId, tenantId)];
  if (filters.buyerId) conditions.push(eq(wholesaleSales.buyerId, filters.buyerId));
  if (filters.status) conditions.push(eq(wholesaleSales.status, filters.status));
  if (filters.milkType) conditions.push(eq(wholesaleSales.milkType, filters.milkType));
  if (filters.startDate) conditions.push(gte(wholesaleSales.saleDate, filters.startDate));
  if (filters.endDate) conditions.push(lte(wholesaleSales.saleDate, filters.endDate));

  const offset = (filters.page - 1) * filters.limit;
  const [rows, [{ count }]] = await Promise.all([
    db
      .select()
      .from(wholesaleSales)
      .where(and(...conditions))
      .orderBy(desc(wholesaleSales.saleDate), desc(wholesaleSales.createdAt))
      .limit(filters.limit)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(wholesaleSales)
      .where(and(...conditions)),
  ]);

  return {
    data: rows,
    pagination: { page: filters.page, limit: filters.limit, total: count },
  };
}

export async function getSaleById(tenantId: string, saleId: string) {
  const [sale] = await db
    .select()
    .from(wholesaleSales)
    .where(and(eq(wholesaleSales.id, saleId), eq(wholesaleSales.tenantId, tenantId)))
    .limit(1);

  if (!sale) {
    throw new AppError('Wholesale sale not found', 404, 'SALE_NOT_FOUND');
  }

  const [allocations, tests] = await Promise.all([
    db
      .select()
      .from(wholesaleSaleAllocations)
      .where(and(eq(wholesaleSaleAllocations.tenantId, tenantId), eq(wholesaleSaleAllocations.saleId, saleId))),
    db
      .select()
      .from(wholesaleSaleTests)
      .where(and(eq(wholesaleSaleTests.tenantId, tenantId), eq(wholesaleSaleTests.saleId, saleId)))
      .orderBy(desc(wholesaleSaleTests.createdAt)),
  ]);

  return { ...sale, allocations, tests };
}

export async function updateDraftSale(
  tenantId: string,
  userId: string,
  saleId: string,
  input: Partial<{
    buyerId: string;
    saleDate: string;
    milkType: 'cow' | 'buffalo' | 'mixed';
    requestedQtyLiters: number;
    pricingMethod: WholesalePricingMethod;
    appliedRate: number;
    appliedSnfRate?: number;
    notes?: string;
  }>,
) {
  const existing = await getSaleById(tenantId, saleId);
  if (existing.status !== 'draft') {
    throw new AppError('Only draft sales can be edited', 409, 'INVALID_SALE_STATE');
  }

  if (input.buyerId) {
    const [buyer] = await db
      .select()
      .from(wholesaleBuyers)
      .where(and(eq(wholesaleBuyers.id, input.buyerId), eq(wholesaleBuyers.tenantId, tenantId)))
      .limit(1);
    if (!buyer) throw new AppError('Wholesale buyer not found', 404, 'BUYER_NOT_FOUND');
    if (!buyer.isActive) throw new AppError('Cannot assign inactive buyer', 400, 'BUYER_INACTIVE');
  }

  const [updated] = await db
    .update(wholesaleSales)
    .set({
      ...(input.buyerId !== undefined && { buyerId: input.buyerId }),
      ...(input.saleDate !== undefined && { saleDate: input.saleDate }),
      ...(input.milkType !== undefined && { milkType: input.milkType }),
      ...(input.requestedQtyLiters !== undefined && { requestedQtyLiters: toFixed3(input.requestedQtyLiters) }),
      ...(input.pricingMethod !== undefined && { pricingMethod: input.pricingMethod }),
      ...(input.appliedRate !== undefined && { appliedRate: input.appliedRate.toFixed(2) }),
      ...(input.appliedSnfRate !== undefined && { appliedSnfRate: input.appliedSnfRate.toFixed(2) }),
      ...(input.notes !== undefined && { notes: input.notes }),
      updatedById: userId,
      updatedAt: new Date(),
    })
    .where(and(eq(wholesaleSales.id, saleId), eq(wholesaleSales.tenantId, tenantId)))
    .returning();

  return updated;
}

export async function dispatchSale(
  tenantId: string,
  userId: string,
  saleId: string,
  allocations: Array<{ batchId: string; qtyLiters: number }>,
) {
  return withTransaction(async (tx) => {
    const [sale] = await tx
      .select()
      .from(wholesaleSales)
      .where(and(eq(wholesaleSales.id, saleId), eq(wholesaleSales.tenantId, tenantId)))
      .for('update')
      .limit(1);

    if (!sale) {
      throw new AppError('Wholesale sale not found', 404, 'SALE_NOT_FOUND');
    }
    if (sale.status !== 'draft') {
      throw new AppError(`Sale cannot be dispatched from status '${sale.status}'`, 409, 'INVALID_SALE_STATE');
    }

    const requestedByBatch = new Map<string, number>();
    let totalAllocated = 0;
    for (const alloc of allocations) {
      requestedByBatch.set(alloc.batchId, round3((requestedByBatch.get(alloc.batchId) ?? 0) + alloc.qtyLiters));
      totalAllocated = round3(totalAllocated + alloc.qtyLiters);
    }

    const expectedQty = Number(sale.requestedQtyLiters);
    if (totalAllocated !== expectedQty) {
      throw new AppError(
        `Total allocated quantity (${totalAllocated} L) must equal requested quantity (${expectedQty} L)`,
        400,
        'ALLOCATION_MISMATCH',
      );
    }

    const batchIds = Array.from(requestedByBatch.keys());
    const lockedBatches = await tx
      .select()
      .from(milkBatches)
      .where(and(eq(milkBatches.tenantId, tenantId), inArray(milkBatches.id, batchIds)))
      .for('update');

    const batchMap = new Map(lockedBatches.map((b) => [b.id, b]));
    for (const [batchId, reqQty] of requestedByBatch.entries()) {
      const batch = batchMap.get(batchId);
      if (!batch) {
        throw new AppError(`Batch ${batchId} not found`, 404, 'BATCH_NOT_FOUND');
      }
      if (batch.milkType !== sale.milkType) {
        throw new AppError(
          `Batch ${batch.id} milk type '${batch.milkType}' is incompatible with sale milk type '${sale.milkType}'`,
          400,
          'MILK_TYPE_MISMATCH',
        );
      }
      const avail = Number(batch.availableQtyLiters);
      if (avail < reqQty) {
        throw new AppError(
          `Insufficient stock in batch ${batch.id}: available ${avail} L, requested ${reqQty} L`,
          409,
          'INSUFFICIENT_STOCK',
        );
      }
    }

    for (const [batchId, reqQty] of requestedByBatch.entries()) {
      const batch = batchMap.get(batchId)!;
      const newAvail = round3(Number(batch.availableQtyLiters) - reqQty);

      await tx
        .update(milkBatches)
        .set({
          availableQtyLiters: toFixed3(newAvail),
          status: newAvail === 0 ? 'exhausted' : 'active',
          updatedById: userId,
          updatedAt: new Date(),
        })
        .where(eq(milkBatches.id, batch.id));

      await tx.insert(milkBatchMovements).values({
        tenantId,
        batchId: batch.id,
        movementType: 'wholesale_out',
        qtyLiters: toFixed3(reqQty),
        direction: 'out',
        referenceType: 'wholesale_sale',
        referenceId: sale.id,
        notes: `Dispatched for wholesale sale ${sale.saleNumber}`,
        createdById: userId,
      });

      await tx.insert(wholesaleSaleAllocations).values({
        tenantId,
        saleId: sale.id,
        batchId: batch.id,
        allocatedQtyLiters: toFixed3(reqQty),
        createdById: userId,
      });
    }

    const [updatedSale] = await tx
      .update(wholesaleSales)
      .set({
        status: 'dispatched',
        dispatchedQtyLiters: toFixed3(totalAllocated),
        dispatchedAt: new Date(),
        updatedById: userId,
        updatedAt: new Date(),
      })
      .where(eq(wholesaleSales.id, sale.id))
      .returning();

    return updatedSale;
  });
}

export async function recordTestResult(
  tenantId: string,
  userId: string,
  saleId: string,
  input: {
    testDate: string;
    reportedFatPct?: number;
    reportedSnfPct?: number;
    reportedWeight?: number;
    weightUnit?: 'kg' | 'liters';
    notes?: string;
  },
) {
  const [sale] = await db
    .select()
    .from(wholesaleSales)
    .where(and(eq(wholesaleSales.id, saleId), eq(wholesaleSales.tenantId, tenantId)))
    .limit(1);

  if (!sale) throw new AppError('Wholesale sale not found', 404, 'SALE_NOT_FOUND');
  if (sale.status !== 'dispatched' && sale.status !== 'tested') {
    throw new AppError(`Cannot record test results for sale in status '${sale.status}'`, 409, 'INVALID_SALE_STATE');
  }

  const [test] = await db
    .insert(wholesaleSaleTests)
    .values({
      tenantId,
      saleId: sale.id,
      reportedFatPct: input.reportedFatPct != null ? input.reportedFatPct.toFixed(2) : null,
      reportedSnfPct: input.reportedSnfPct != null ? input.reportedSnfPct.toFixed(2) : null,
      reportedWeight: input.reportedWeight != null ? toFixed3(input.reportedWeight) : null,
      weightUnit: input.weightUnit ?? null,
      testStatus: 'reported',
      testDate: input.testDate,
      notes: input.notes,
      recordedById: userId,
    })
    .returning();

  return test;
}

export async function reviewTestResult(
  tenantId: string,
  userId: string,
  saleId: string,
  testId: string,
  input: {
    action: 'accept' | 'reject';
    acceptedFatPct?: number;
    acceptedSnfPct?: number;
    acceptedWeightKg?: number;
    acceptedQtyLiters?: number;
    notes?: string;
  },
) {
  return withTransaction(async (tx) => {
    const [sale] = await tx
      .select()
      .from(wholesaleSales)
      .where(and(eq(wholesaleSales.id, saleId), eq(wholesaleSales.tenantId, tenantId)))
      .for('update')
      .limit(1);

    if (!sale) throw new AppError('Wholesale sale not found', 404, 'SALE_NOT_FOUND');
    if (sale.status !== 'dispatched' && sale.status !== 'tested') {
      throw new AppError(`Cannot review test for sale in status '${sale.status}'`, 409, 'INVALID_SALE_STATE');
    }

    const [test] = await tx
      .select()
      .from(wholesaleSaleTests)
      .where(
        and(
          eq(wholesaleSaleTests.id, testId),
          eq(wholesaleSaleTests.saleId, saleId),
          eq(wholesaleSaleTests.tenantId, tenantId),
        ),
      )
      .for('update')
      .limit(1);

    if (!test) throw new AppError('Test record not found', 404, 'TEST_NOT_FOUND');
    if (test.testStatus !== 'reported') {
      throw new AppError(`Test already '${test.testStatus}'`, 409, 'INVALID_TEST_STATE');
    }

    const newTestStatus = input.action === 'accept' ? 'accepted' : 'rejected';
    const [updatedTest] = await tx
      .update(wholesaleSaleTests)
      .set({
        testStatus: newTestStatus,
        acceptedFatPct: input.acceptedFatPct != null ? input.acceptedFatPct.toFixed(2) : test.reportedFatPct,
        acceptedSnfPct: input.acceptedSnfPct != null ? input.acceptedSnfPct.toFixed(2) : test.reportedSnfPct,
        acceptedWeightKg: input.acceptedWeightKg != null ? toFixed3(input.acceptedWeightKg) : null,
        acceptedQtyLiters: input.acceptedQtyLiters != null ? toFixed3(input.acceptedQtyLiters) : null,
        notes: input.notes ?? test.notes,
        reviewedById: userId,
        reviewedAt: new Date(),
      })
      .where(eq(wholesaleSaleTests.id, test.id))
      .returning();

    if (input.action === 'accept') {
      await tx
        .update(wholesaleSales)
        .set({
          status: 'tested',
          acceptedFatPct: updatedTest.acceptedFatPct,
          acceptedSnfPct: updatedTest.acceptedSnfPct,
          acceptedWeightKg: updatedTest.acceptedWeightKg,
          acceptedQtyLiters: updatedTest.acceptedQtyLiters ?? sale.dispatchedQtyLiters,
          updatedById: userId,
          updatedAt: new Date(),
        })
        .where(eq(wholesaleSales.id, sale.id));
    }

    return updatedTest;
  });
}

export async function calculateSalePrice(tenantId: string, userId: string, saleId: string) {
  const [sale] = await db
    .select()
    .from(wholesaleSales)
    .where(and(eq(wholesaleSales.id, saleId), eq(wholesaleSales.tenantId, tenantId)))
    .limit(1);

  if (!sale) throw new AppError('Wholesale sale not found', 404, 'SALE_NOT_FOUND');
  if (sale.status === 'finalized') {
    throw new AppError('Cannot recalculate a finalized sale', 409, 'INVALID_SALE_STATE');
  }

  const pricing = calculateWholesalePrice({
    pricingMethod: sale.pricingMethod,
    appliedRate: Number(sale.appliedRate),
    appliedSnfRate: sale.appliedSnfRate != null ? Number(sale.appliedSnfRate) : null,
    acceptedQtyLiters: Number(sale.acceptedQtyLiters ?? sale.dispatchedQtyLiters ?? sale.requestedQtyLiters),
    acceptedWeightKg: sale.acceptedWeightKg != null ? Number(sale.acceptedWeightKg) : null,
    acceptedFatPct: sale.acceptedFatPct != null ? Number(sale.acceptedFatPct) : null,
    acceptedSnfPct: sale.acceptedSnfPct != null ? Number(sale.acceptedSnfPct) : null,
  });

  const [updated] = await db
    .update(wholesaleSales)
    .set({
      calculatedAmount: pricing.calculatedAmount.toFixed(2),
      pricingSnapshot: JSON.stringify(pricing.snapshot),
      updatedById: userId,
      updatedAt: new Date(),
    })
    .where(eq(wholesaleSales.id, sale.id))
    .returning();

  return { sale: updated, pricing };
}

export async function finalizeSale(tenantId: string, userId: string, saleId: string) {
  return withTransaction(async (tx) => {
    const [sale] = await tx
      .select()
      .from(wholesaleSales)
      .where(and(eq(wholesaleSales.id, saleId), eq(wholesaleSales.tenantId, tenantId)))
      .for('update')
      .limit(1);

    if (!sale) throw new AppError('Wholesale sale not found', 404, 'SALE_NOT_FOUND');
    if (sale.status === 'finalized') {
      throw new AppError('Sale is already finalized', 409, 'ALREADY_FINALIZED');
    }
    if (sale.status !== 'dispatched' && sale.status !== 'tested') {
      throw new AppError(`Sale cannot be finalized from status '${sale.status}'`, 409, 'INVALID_SALE_STATE');
    }
    if (sale.pricingMethod !== 'per_liter' && sale.status !== 'tested') {
      throw new AppError(
        `Pricing method '${sale.pricingMethod}' requires accepted test results before finalization`,
        400,
        'TEST_REQUIRED',
      );
    }

    const acceptedQtyLiters = Number(sale.acceptedQtyLiters ?? sale.dispatchedQtyLiters ?? 0);
    const pricing = calculateWholesalePrice({
      pricingMethod: sale.pricingMethod,
      appliedRate: Number(sale.appliedRate),
      appliedSnfRate: sale.appliedSnfRate != null ? Number(sale.appliedSnfRate) : null,
      acceptedQtyLiters,
      acceptedWeightKg: sale.acceptedWeightKg != null ? Number(sale.acceptedWeightKg) : null,
      acceptedFatPct: sale.acceptedFatPct != null ? Number(sale.acceptedFatPct) : null,
      acceptedSnfPct: sale.acceptedSnfPct != null ? Number(sale.acceptedSnfPct) : null,
    });

    const txn = await transactionService.createTransaction(
      {
        tenantId,
        partyType: 'buyer',
        partyId: sale.buyerId,
        txnType: 'wholesale_sale',
        entryType: 'debit',
        amount: pricing.calculatedAmount,
        effectiveDate: sale.saleDate,
        referenceType: 'wholesale_sale',
        referenceId: sale.id,
        description: `Wholesale sale ${sale.saleNumber} (${sale.milkType})`,
        createdById: userId,
      },
      tx,
    );

    const [finalized] = await tx
      .update(wholesaleSales)
      .set({
        status: 'finalized',
        acceptedQtyLiters: toFixed3(acceptedQtyLiters),
        calculatedAmount: pricing.calculatedAmount.toFixed(2),
        finalizedAmount: pricing.calculatedAmount.toFixed(2),
        pricingSnapshot: JSON.stringify(pricing.snapshot),
        ledgerTransactionId: txn.id,
        finalizedAt: new Date(),
        updatedById: userId,
        updatedAt: new Date(),
      })
      .where(eq(wholesaleSales.id, sale.id))
      .returning();

    return { sale: finalized, transaction: txn };
  });
}
