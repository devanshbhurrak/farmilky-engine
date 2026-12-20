import { and, desc, eq, ilike, or, sql } from 'drizzle-orm';
import { db } from '../../shared/db/client.js';
import { wholesaleBuyers } from '../../shared/db/schema/index.js';
import { AppError } from '../../shared/middleware/errorHandler.js';

export async function listBuyers(
  tenantId: string,
  filters: { search?: string; isActive?: boolean; page: number; limit: number },
) {
  const conditions = [eq(wholesaleBuyers.tenantId, tenantId)];
  if (filters.isActive !== undefined) {
    conditions.push(eq(wholesaleBuyers.isActive, filters.isActive));
  }
  if (filters.search) {
    const pattern = `%${filters.search}%`;
    conditions.push(
      or(
        ilike(wholesaleBuyers.name, pattern),
        ilike(wholesaleBuyers.phone, pattern),
        ilike(wholesaleBuyers.contactPerson, pattern),
        ilike(wholesaleBuyers.location, pattern),
      )!,
    );
  }

  const offset = (filters.page - 1) * filters.limit;
  const [rows, [{ count }]] = await Promise.all([
    db
      .select()
      .from(wholesaleBuyers)
      .where(and(...conditions))
      .orderBy(desc(wholesaleBuyers.createdAt))
      .limit(filters.limit)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(wholesaleBuyers)
      .where(and(...conditions)),
  ]);

  return {
    data: rows,
    pagination: { page: filters.page, limit: filters.limit, total: count },
  };
}

export async function getBuyerById(tenantId: string, buyerId: string) {
  const [buyer] = await db
    .select()
    .from(wholesaleBuyers)
    .where(and(eq(wholesaleBuyers.id, buyerId), eq(wholesaleBuyers.tenantId, tenantId)))
    .limit(1);

  if (!buyer) {
    throw new AppError('Wholesale buyer not found', 404, 'BUYER_NOT_FOUND');
  }
  return buyer;
}

export async function createBuyer(
  tenantId: string,
  userId: string,
  input: {
    name: string;
    phone: string;
    contactPerson?: string;
    email?: string;
    location?: string;
    defaultPricingMethod?: 'per_liter' | 'per_kg' | 'per_kg_fat' | 'fat_snf';
    defaultRate?: number;
    defaultSnfRate?: number;
    notes?: string;
  },
) {
  const existing = await db
    .select({ id: wholesaleBuyers.id })
    .from(wholesaleBuyers)
    .where(and(eq(wholesaleBuyers.tenantId, tenantId), eq(wholesaleBuyers.phone, input.phone)))
    .limit(1);

  if (existing.length > 0) {
    throw new AppError('A wholesale buyer with this phone number already exists', 409, 'DUPLICATE_BUYER_PHONE');
  }

  const [buyer] = await db
    .insert(wholesaleBuyers)
    .values({
      tenantId,
      name: input.name,
      phone: input.phone,
      contactPerson: input.contactPerson,
      email: input.email || null,
      location: input.location,
      defaultPricingMethod: input.defaultPricingMethod,
      defaultRate: input.defaultRate !== undefined ? input.defaultRate.toFixed(2) : null,
      defaultSnfRate: input.defaultSnfRate !== undefined ? input.defaultSnfRate.toFixed(2) : null,
      notes: input.notes,
      createdById: userId,
      updatedById: userId,
    })
    .returning();

  return buyer;
}

export async function updateBuyer(
  tenantId: string,
  userId: string,
  buyerId: string,
  input: Partial<{
    name: string;
    phone: string;
    contactPerson?: string;
    email?: string;
    location?: string;
    defaultPricingMethod?: 'per_liter' | 'per_kg' | 'per_kg_fat' | 'fat_snf';
    defaultRate?: number;
    defaultSnfRate?: number;
    notes?: string;
  }>,
) {
  await getBuyerById(tenantId, buyerId);

  if (input.phone) {
    const dup = await db
      .select({ id: wholesaleBuyers.id })
      .from(wholesaleBuyers)
      .where(and(eq(wholesaleBuyers.tenantId, tenantId), eq(wholesaleBuyers.phone, input.phone)))
      .limit(1);

    if (dup.length > 0 && dup[0].id !== buyerId) {
      throw new AppError('Another wholesale buyer with this phone number already exists', 409, 'DUPLICATE_BUYER_PHONE');
    }
  }

  const [updated] = await db
    .update(wholesaleBuyers)
    .set({
      ...(input.name !== undefined && { name: input.name }),
      ...(input.phone !== undefined && { phone: input.phone }),
      ...(input.contactPerson !== undefined && { contactPerson: input.contactPerson }),
      ...(input.email !== undefined && { email: input.email || null }),
      ...(input.location !== undefined && { location: input.location }),
      ...(input.defaultPricingMethod !== undefined && { defaultPricingMethod: input.defaultPricingMethod }),
      ...(input.defaultRate !== undefined && { defaultRate: input.defaultRate.toFixed(2) }),
      ...(input.defaultSnfRate !== undefined && { defaultSnfRate: input.defaultSnfRate.toFixed(2) }),
      ...(input.notes !== undefined && { notes: input.notes }),
      updatedById: userId,
      updatedAt: new Date(),
    })
    .where(and(eq(wholesaleBuyers.id, buyerId), eq(wholesaleBuyers.tenantId, tenantId)))
    .returning();

  return updated;
}

export async function setBuyerActiveStatus(tenantId: string, userId: string, buyerId: string, isActive: boolean) {
  await getBuyerById(tenantId, buyerId);
  const [updated] = await db
    .update(wholesaleBuyers)
    .set({
      isActive,
      updatedById: userId,
      updatedAt: new Date(),
    })
    .where(and(eq(wholesaleBuyers.id, buyerId), eq(wholesaleBuyers.tenantId, tenantId)))
    .returning();

  return updated;
}
