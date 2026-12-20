import { and, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { db } from '../../shared/db/client.js';
import { withTransaction } from '../../shared/db/transaction.js';
import { milkBatches, milkBatchMovements, milkCollections } from '../../shared/db/schema/index.js';
import { AppError } from '../../shared/middleware/errorHandler.js';

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function toFixed3(n: number): string {
  return round3(n).toFixed(3);
}

export async function createOpeningStock(
  tenantId: string,
  userId: string,
  input: {
    batchDate: string;
    session: 'morning' | 'evening';
    milkType: 'cow' | 'buffalo' | 'mixed';
    qtyLiters: number;
    notes?: string;
  },
) {
  return withTransaction(async (tx) => {
    const existing = await tx
      .select({ id: milkBatches.id })
      .from(milkBatches)
      .where(
        and(
          eq(milkBatches.tenantId, tenantId),
          eq(milkBatches.batchDate, input.batchDate),
          eq(milkBatches.session, input.session),
          eq(milkBatches.milkType, input.milkType),
          eq(milkBatches.sourceType, 'opening_stock'),
        ),
      )
      .limit(1);

    if (existing.length > 0) {
      throw new AppError('Opening stock already exists for this date, session, and milk type', 409, 'DUPLICATE_OPENING_STOCK');
    }

    const qtyStr = toFixed3(input.qtyLiters);
    const [batch] = await tx
      .insert(milkBatches)
      .values({
        tenantId,
        batchDate: input.batchDate,
        session: input.session,
        milkType: input.milkType,
        initialQtyLiters: qtyStr,
        availableQtyLiters: qtyStr,
        sourceType: 'opening_stock',
        status: 'active',
        notes: input.notes,
        createdById: userId,
        updatedById: userId,
      })
      .returning();

    await tx.insert(milkBatchMovements).values({
      tenantId,
      batchId: batch.id,
      movementType: 'opening_stock',
      qtyLiters: qtyStr,
      direction: 'in',
      referenceType: 'opening_stock',
      referenceId: batch.id,
      notes: input.notes ?? 'Opening stock entry',
      createdById: userId,
    });

    return batch;
  });
}

export async function addDailyStock(
  tenantId: string,
  userId: string,
  input: {
    batchDate: string;
    session: 'morning' | 'evening';
    milkType: 'cow' | 'buffalo' | 'mixed';
    qtyLiters: number;
    referenceType?: string;
    notes?: string;
  },
) {
  return withTransaction(async (tx) => {
    const qtyStr = toFixed3(input.qtyLiters);
    const [batch] = await tx
      .insert(milkBatches)
      .values({
        tenantId,
        batchDate: input.batchDate,
        session: input.session,
        milkType: input.milkType,
        initialQtyLiters: qtyStr,
        availableQtyLiters: qtyStr,
        sourceType: 'manual_addition',
        status: 'active',
        notes: input.notes,
        createdById: userId,
        updatedById: userId,
      })
      .returning();

    await tx.insert(milkBatchMovements).values({
      tenantId,
      batchId: batch.id,
      movementType: 'stock_addition',
      qtyLiters: qtyStr,
      direction: 'in',
      referenceType: input.referenceType ?? 'manual_addition',
      referenceId: batch.id,
      notes: input.notes,
      createdById: userId,
    });

    return batch;
  });
}

export async function importConfirmedCollection(
  tenantId: string,
  userId: string,
  input: {
    collectionId: string;
    milkType: 'cow' | 'buffalo' | 'mixed';
    notes?: string;
  },
) {
  return withTransaction(async (tx) => {
    const [collection] = await tx
      .select()
      .from(milkCollections)
      .where(and(eq(milkCollections.id, input.collectionId), eq(milkCollections.tenantId, tenantId)))
      .limit(1);

    if (!collection) {
      throw new AppError('Milk collection not found', 404, 'COLLECTION_NOT_FOUND');
    }
    if (collection.status !== 'confirmed') {
      throw new AppError('Only confirmed collections can be added to stock', 400, 'COLLECTION_NOT_CONFIRMED');
    }

    const actualQty = Number(collection.actualQty ?? 0);
    if (actualQty <= 0) {
      throw new AppError('Collection actual quantity must be greater than 0', 400, 'INVALID_COLLECTION_QTY');
    }

    const alreadyImported = await tx
      .select({ id: milkBatchMovements.id })
      .from(milkBatchMovements)
      .where(
        and(
          eq(milkBatchMovements.tenantId, tenantId),
          eq(milkBatchMovements.referenceType, 'milk_collection'),
          eq(milkBatchMovements.referenceId, collection.id),
          eq(milkBatchMovements.movementType, 'collection_in'),
        ),
      )
      .limit(1);

    if (alreadyImported.length > 0) {
      throw new AppError('This collection has already been added to stock', 409, 'DUPLICATE_COLLECTION_IMPORT');
    }

    const qtyStr = toFixed3(actualQty);
    const [batch] = await tx
      .insert(milkBatches)
      .values({
        tenantId,
        batchDate: collection.collectionDate,
        session: collection.session,
        milkType: input.milkType,
        initialQtyLiters: qtyStr,
        availableQtyLiters: qtyStr,
        sourceType: 'collection',
        status: 'active',
        notes: input.notes ?? `Imported from collection ${collection.id}`,
        createdById: userId,
        updatedById: userId,
      })
      .returning();

    await tx.insert(milkBatchMovements).values({
      tenantId,
      batchId: batch.id,
      movementType: 'collection_in',
      qtyLiters: qtyStr,
      direction: 'in',
      referenceType: 'milk_collection',
      referenceId: collection.id,
      notes: input.notes ?? `Imported from confirmed collection`,
      createdById: userId,
    });

    return batch;
  });
}

export async function mixMilk(
  tenantId: string,
  userId: string,
  input: {
    sources: Array<{ batchId: string; qtyLiters: number }>;
    targetDate: string;
    targetSession: 'morning' | 'evening';
    resultingQtyLiters: number;
    notes?: string;
  },
) {
  const totalInput = round3(input.sources.reduce((sum, s) => sum + s.qtyLiters, 0));
  if (input.resultingQtyLiters > totalInput) {
    throw new AppError(
      `Resulting quantity (${input.resultingQtyLiters} L) cannot exceed total input quantity (${totalInput} L)`,
      400,
      'INVALID_MIX_QUANTITY',
    );
  }

  return withTransaction(async (tx) => {
    // Aggregate quantities per batchId to prevent duplicate-ID overspending
    const requestedByBatch = new Map<string, number>();
    for (const src of input.sources) {
      requestedByBatch.set(src.batchId, round3((requestedByBatch.get(src.batchId) ?? 0) + src.qtyLiters));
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
        throw new AppError(`Source batch ${batchId} not found`, 404, 'BATCH_NOT_FOUND');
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

    const resultQtyStr = toFixed3(input.resultingQtyLiters);
    const [mixedBatch] = await tx
      .insert(milkBatches)
      .values({
        tenantId,
        batchDate: input.targetDate,
        session: input.targetSession,
        milkType: 'mixed',
        initialQtyLiters: resultQtyStr,
        availableQtyLiters: resultQtyStr,
        sourceType: 'mixed',
        status: 'active',
        notes: input.notes,
        createdById: userId,
        updatedById: userId,
      })
      .returning();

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
        movementType: 'mix_out',
        qtyLiters: toFixed3(reqQty),
        direction: 'out',
        referenceType: 'mix',
        referenceId: mixedBatch.id,
        notes: input.notes ?? `Mixed into batch ${mixedBatch.id}`,
        createdById: userId,
      });
    }

    const loss = round3(totalInput - input.resultingQtyLiters);
    await tx.insert(milkBatchMovements).values({
      tenantId,
      batchId: mixedBatch.id,
      movementType: 'mix_in',
      qtyLiters: toFixed3(totalInput),
      direction: 'in',
      referenceType: 'mix',
      referenceId: mixedBatch.id,
      notes: input.notes ?? 'Created from milk mixing',
      createdById: userId,
    });

    if (loss > 0) {
      await tx.insert(milkBatchMovements).values({
        tenantId,
        batchId: mixedBatch.id,
        movementType: 'adjustment',
        qtyLiters: toFixed3(loss),
        direction: 'out',
        referenceType: 'mix_loss',
        referenceId: mixedBatch.id,
        notes: `Mixing loss (${totalInput} L in -> ${input.resultingQtyLiters} L out)`,
        createdById: userId,
      });
    }

    return { mixedBatch, mixingLossLiters: loss };
  });
}

export async function carryForward(
  tenantId: string,
  userId: string,
  input: {
    sourceBatchId: string;
    targetDate: string;
    targetSession: 'morning' | 'evening';
    qtyLiters: number;
    notes?: string;
  },
) {
  return withTransaction(async (tx) => {
    const [source] = await tx
      .select()
      .from(milkBatches)
      .where(and(eq(milkBatches.id, input.sourceBatchId), eq(milkBatches.tenantId, tenantId)))
      .for('update')
      .limit(1);

    if (!source) {
      throw new AppError('Source batch not found', 404, 'BATCH_NOT_FOUND');
    }

    const avail = Number(source.availableQtyLiters);
    if (avail < input.qtyLiters) {
      throw new AppError(
        `Insufficient stock to carry forward: available ${avail} L, requested ${input.qtyLiters} L`,
        409,
        'INSUFFICIENT_STOCK',
      );
    }

    const qtyStr = toFixed3(input.qtyLiters);
    const newSourceAvail = round3(avail - input.qtyLiters);

    await tx
      .update(milkBatches)
      .set({
        availableQtyLiters: toFixed3(newSourceAvail),
        status: newSourceAvail === 0 ? 'exhausted' : 'active',
        updatedById: userId,
        updatedAt: new Date(),
      })
      .where(eq(milkBatches.id, source.id));

    const [destBatch] = await tx
      .insert(milkBatches)
      .values({
        tenantId,
        batchDate: input.targetDate,
        session: input.targetSession,
        milkType: source.milkType,
        initialQtyLiters: qtyStr,
        availableQtyLiters: qtyStr,
        sourceType: 'carry_forward',
        parentBatchId: source.id,
        status: 'active',
        notes: input.notes ?? `Carried forward from ${source.batchDate} (${source.session})`,
        createdById: userId,
        updatedById: userId,
      })
      .returning();

    await tx.insert(milkBatchMovements).values([
      {
        tenantId,
        batchId: source.id,
        movementType: 'carry_forward_out',
        qtyLiters: qtyStr,
        direction: 'out',
        referenceType: 'carry_forward',
        referenceId: destBatch.id,
        notes: input.notes ?? `Carried forward to ${input.targetDate} (${input.targetSession})`,
        createdById: userId,
      },
      {
        tenantId,
        batchId: destBatch.id,
        movementType: 'carry_forward_in',
        qtyLiters: qtyStr,
        direction: 'in',
        referenceType: 'carry_forward',
        referenceId: source.id,
        notes: input.notes ?? `Carried forward from ${source.batchDate} (${source.session})`,
        createdById: userId,
      },
    ]);

    return { sourceBatchId: source.id, destinationBatch: destBatch };
  });
}

export async function recordWastage(
  tenantId: string,
  userId: string,
  input: {
    batchId: string;
    qtyLiters: number;
    reason: string;
    notes?: string;
  },
) {
  return withTransaction(async (tx) => {
    const [batch] = await tx
      .select()
      .from(milkBatches)
      .where(and(eq(milkBatches.id, input.batchId), eq(milkBatches.tenantId, tenantId)))
      .for('update')
      .limit(1);

    if (!batch) {
      throw new AppError('Batch not found', 404, 'BATCH_NOT_FOUND');
    }

    const avail = Number(batch.availableQtyLiters);
    if (avail < input.qtyLiters) {
      throw new AppError(
        `Wastage quantity (${input.qtyLiters} L) exceeds available stock (${avail} L)`,
        409,
        'INSUFFICIENT_STOCK',
      );
    }

    const newAvail = round3(avail - input.qtyLiters);
    const [updated] = await tx
      .update(milkBatches)
      .set({
        availableQtyLiters: toFixed3(newAvail),
        status: newAvail === 0 ? 'exhausted' : 'active',
        updatedById: userId,
        updatedAt: new Date(),
      })
      .where(eq(milkBatches.id, batch.id))
      .returning();

    await tx.insert(milkBatchMovements).values({
      tenantId,
      batchId: batch.id,
      movementType: 'wastage',
      qtyLiters: toFixed3(input.qtyLiters),
      direction: 'out',
      referenceType: 'wastage',
      referenceId: batch.id,
      notes: input.notes ? `${input.reason} — ${input.notes}` : input.reason,
      createdById: userId,
    });

    return updated;
  });
}

export async function adjustStock(
  tenantId: string,
  userId: string,
  input: {
    batchId: string;
    direction: 'in' | 'out';
    qtyLiters: number;
    reason: string;
  },
) {
  return withTransaction(async (tx) => {
    const [batch] = await tx
      .select()
      .from(milkBatches)
      .where(and(eq(milkBatches.id, input.batchId), eq(milkBatches.tenantId, tenantId)))
      .for('update')
      .limit(1);

    if (!batch) {
      throw new AppError('Batch not found', 404, 'BATCH_NOT_FOUND');
    }

    const avail = Number(batch.availableQtyLiters);
    if (input.direction === 'out' && avail < input.qtyLiters) {
      throw new AppError(
        `Adjustment decrease (${input.qtyLiters} L) exceeds available stock (${avail} L)`,
        409,
        'INSUFFICIENT_STOCK',
      );
    }

    const newAvail =
      input.direction === 'in' ? round3(avail + input.qtyLiters) : round3(avail - input.qtyLiters);

    const [updated] = await tx
      .update(milkBatches)
      .set({
        availableQtyLiters: toFixed3(newAvail),
        status: newAvail === 0 ? 'exhausted' : 'active',
        updatedById: userId,
        updatedAt: new Date(),
      })
      .where(eq(milkBatches.id, batch.id))
      .returning();

    await tx.insert(milkBatchMovements).values({
      tenantId,
      batchId: batch.id,
      movementType: 'adjustment',
      qtyLiters: toFixed3(input.qtyLiters),
      direction: input.direction,
      referenceType: 'adjustment',
      referenceId: batch.id,
      notes: input.reason,
      createdById: userId,
    });

    return updated;
  });
}

export async function getStockSummary(
  tenantId: string,
  filters: { date?: string; session?: 'morning' | 'evening'; milkType?: 'cow' | 'buffalo' | 'mixed' },
) {
  const conditions = [eq(milkBatches.tenantId, tenantId), eq(milkBatches.status, 'active')];
  if (filters.date) conditions.push(eq(milkBatches.batchDate, filters.date));
  if (filters.session) conditions.push(eq(milkBatches.session, filters.session));
  if (filters.milkType) conditions.push(eq(milkBatches.milkType, filters.milkType));

  const batches = await db
    .select()
    .from(milkBatches)
    .where(and(...conditions))
    .orderBy(desc(milkBatches.batchDate), desc(milkBatches.createdAt));

  let cow = 0;
  let buffalo = 0;
  let mixed = 0;

  for (const b of batches) {
    const qty = Number(b.availableQtyLiters);
    if (b.milkType === 'cow') cow += qty;
    else if (b.milkType === 'buffalo') buffalo += qty;
    else if (b.milkType === 'mixed') mixed += qty;
  }

  return {
    cowLiters: round3(cow),
    buffaloLiters: round3(buffalo),
    mixedLiters: round3(mixed),
    totalLiters: round3(cow + buffalo + mixed),
    batches,
  };
}

export async function listBatches(
  tenantId: string,
  filters: {
    date?: string;
    session?: 'morning' | 'evening';
    milkType?: 'cow' | 'buffalo' | 'mixed';
    status?: 'active' | 'exhausted' | 'closed';
    page: number;
    limit: number;
  },
) {
  const conditions = [eq(milkBatches.tenantId, tenantId)];
  if (filters.date) conditions.push(eq(milkBatches.batchDate, filters.date));
  if (filters.session) conditions.push(eq(milkBatches.session, filters.session));
  if (filters.milkType) conditions.push(eq(milkBatches.milkType, filters.milkType));
  if (filters.status) conditions.push(eq(milkBatches.status, filters.status));

  const offset = (filters.page - 1) * filters.limit;
  const [rows, [{ count }]] = await Promise.all([
    db
      .select()
      .from(milkBatches)
      .where(and(...conditions))
      .orderBy(desc(milkBatches.batchDate), desc(milkBatches.createdAt))
      .limit(filters.limit)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(milkBatches)
      .where(and(...conditions)),
  ]);

  return {
    data: rows,
    pagination: { page: filters.page, limit: filters.limit, total: count },
  };
}

export async function getBatchById(tenantId: string, batchId: string) {
  const [batch] = await db
    .select()
    .from(milkBatches)
    .where(and(eq(milkBatches.id, batchId), eq(milkBatches.tenantId, tenantId)))
    .limit(1);

  if (!batch) {
    throw new AppError('Batch not found', 404, 'BATCH_NOT_FOUND');
  }

  const movements = await db
    .select()
    .from(milkBatchMovements)
    .where(and(eq(milkBatchMovements.tenantId, tenantId), eq(milkBatchMovements.batchId, batchId)))
    .orderBy(desc(milkBatchMovements.createdAt));

  return { ...batch, movements };
}

export async function listMovements(
  tenantId: string,
  filters: {
    startDate?: string;
    endDate?: string;
    session?: 'morning' | 'evening';
    milkType?: 'cow' | 'buffalo' | 'mixed';
    movementType?: (typeof milkBatchMovements.movementType.enumValues)[number];
    batchId?: string;
    page: number;
    limit: number;
  },
) {
  const conditions = [eq(milkBatchMovements.tenantId, tenantId)];
  if (filters.batchId) conditions.push(eq(milkBatchMovements.batchId, filters.batchId));
  if (filters.movementType) conditions.push(eq(milkBatchMovements.movementType, filters.movementType));
  if (filters.startDate) conditions.push(gte(milkBatches.batchDate, filters.startDate));
  if (filters.endDate) conditions.push(lte(milkBatches.batchDate, filters.endDate));
  if (filters.session) conditions.push(eq(milkBatches.session, filters.session));
  if (filters.milkType) conditions.push(eq(milkBatches.milkType, filters.milkType));

  const offset = (filters.page - 1) * filters.limit;
  const [rows, [{ count }]] = await Promise.all([
    db
      .select({
        movement: milkBatchMovements,
        batchDate: milkBatches.batchDate,
        session: milkBatches.session,
        milkType: milkBatches.milkType,
      })
      .from(milkBatchMovements)
      .innerJoin(milkBatches, eq(milkBatchMovements.batchId, milkBatches.id))
      .where(and(...conditions))
      .orderBy(desc(milkBatchMovements.createdAt))
      .limit(filters.limit)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(milkBatchMovements)
      .innerJoin(milkBatches, eq(milkBatchMovements.batchId, milkBatches.id))
      .where(and(...conditions)),
  ]);

  return {
    data: rows.map((r) => ({
      ...r.movement,
      batchDate: r.batchDate,
      session: r.session,
      milkType: r.milkType,
    })),
    pagination: { page: filters.page, limit: filters.limit, total: count },
  };
}
