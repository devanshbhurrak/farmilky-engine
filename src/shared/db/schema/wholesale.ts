import {
  boolean,
  check,
  date,
  index,
  integer,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { tenants } from './tenants.js';
import { users } from './users.js';
import {
  collectionSessionEnum,
  milkBatchSourceEnum,
  milkBatchStatusEnum,
  milkMovementTypeEnum,
  milkTypeEnum,
  wholesalePricingMethodEnum,
  wholesaleSaleStatusEnum,
  wholesaleTestStatusEnum,
} from './enums.js';

export const milkBatches = pgTable(
  'milk_batches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    batchDate: date('batch_date').notNull(),
    session: collectionSessionEnum('session').notNull(),
    milkType: milkTypeEnum('milk_type').notNull(),
    initialQtyLiters: numeric('initial_qty_liters', { precision: 10, scale: 3 }).notNull(),
    availableQtyLiters: numeric('available_qty_liters', { precision: 10, scale: 3 }).notNull(),
    sourceType: milkBatchSourceEnum('source_type').notNull(),
    parentBatchId: uuid('parent_batch_id'),
    status: milkBatchStatusEnum('status').notNull().default('active'),
    notes: text('notes'),
    createdById: uuid('created_by_id').references(() => users.id),
    updatedById: uuid('updated_by_id').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('milk_batches_tenant_date_session_idx').on(t.tenantId, t.batchDate, t.session, t.milkType),
    index('milk_batches_tenant_status_idx').on(t.tenantId, t.status),
    check('milk_batches_initial_qty_pos', sql`${t.initialQtyLiters} > 0`),
    check('milk_batches_available_qty_non_neg', sql`${t.availableQtyLiters} >= 0`),
  ],
);

export const milkBatchMovements = pgTable(
  'milk_batch_movements',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    batchId: uuid('batch_id')
      .notNull()
      .references(() => milkBatches.id),
    movementType: milkMovementTypeEnum('movement_type').notNull(),
    qtyLiters: numeric('qty_liters', { precision: 10, scale: 3 }).notNull(),
    direction: text('direction').notNull(), // 'in' | 'out'
    referenceType: text('reference_type'), // 'milk_collection' | 'mix' | 'carry_forward' | 'wastage' | 'adjustment' | 'opening_stock' | 'manual_addition'
    referenceId: uuid('reference_id'),
    notes: text('notes'),
    createdById: uuid('created_by_id').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('milk_batch_movements_tenant_batch_idx').on(t.tenantId, t.batchId, t.createdAt),
    index('milk_batch_movements_tenant_type_idx').on(t.tenantId, t.movementType, t.createdAt),
    // Prevent duplicate collection_in imports for the same collection
    uniqueIndex('milk_batch_movements_collection_uniq')
      .on(t.tenantId, t.referenceType, t.referenceId)
      .where(sql`${t.referenceType} = 'milk_collection' AND ${t.movementType} = 'collection_in'`),
    check('milk_batch_movements_qty_pos', sql`${t.qtyLiters} > 0`),
    check('milk_batch_movements_direction_chk', sql`${t.direction} IN ('in', 'out')`),
  ],
);

export const wholesaleBuyers = pgTable(
  'wholesale_buyers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    name: text('name').notNull(),
    phone: text('phone').notNull(),
    contactPerson: text('contact_person'),
    email: text('email'),
    location: text('location'),
    isActive: boolean('is_active').notNull().default(true),
    defaultPricingMethod: wholesalePricingMethodEnum('default_pricing_method'),
    defaultRate: numeric('default_rate', { precision: 10, scale: 2 }),
    defaultSnfRate: numeric('default_snf_rate', { precision: 10, scale: 2 }),
    notes: text('notes'),
    createdById: uuid('created_by_id').references(() => users.id),
    updatedById: uuid('updated_by_id').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('wholesale_buyers_tenant_active_idx').on(t.tenantId, t.isActive),
    uniqueIndex('wholesale_buyers_tenant_phone_uniq').on(t.tenantId, t.phone),
  ],
);

export const wholesaleSales = pgTable(
  'wholesale_sales',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    buyerId: uuid('buyer_id')
      .notNull()
      .references(() => wholesaleBuyers.id),
    saleNumber: text('sale_number').notNull(),
    saleDate: date('sale_date').notNull(),
    milkType: milkTypeEnum('milk_type').notNull(),
    status: wholesaleSaleStatusEnum('status').notNull().default('draft'),
    requestedQtyLiters: numeric('requested_qty_liters', { precision: 10, scale: 3 }).notNull(),
    dispatchedQtyLiters: numeric('dispatched_qty_liters', { precision: 10, scale: 3 }),
    acceptedQtyLiters: numeric('accepted_qty_liters', { precision: 10, scale: 3 }),
    acceptedWeightKg: numeric('accepted_weight_kg', { precision: 10, scale: 3 }),
    acceptedFatPct: numeric('accepted_fat_pct', { precision: 5, scale: 2 }),
    acceptedSnfPct: numeric('accepted_snf_pct', { precision: 5, scale: 2 }),
    pricingMethod: wholesalePricingMethodEnum('pricing_method').notNull(),
    appliedRate: numeric('applied_rate', { precision: 10, scale: 2 }).notNull(),
    appliedSnfRate: numeric('applied_snf_rate', { precision: 10, scale: 2 }),
    calculatedAmount: numeric('calculated_amount', { precision: 12, scale: 2 }),
    finalizedAmount: numeric('finalized_amount', { precision: 12, scale: 2 }),
    pricingSnapshot: text('pricing_snapshot'), // JSON snapshot of exact formula inputs & rounding
    ledgerTransactionId: uuid('ledger_transaction_id'),
    dispatchedAt: timestamp('dispatched_at', { withTimezone: true }),
    finalizedAt: timestamp('finalized_at', { withTimezone: true }),
    notes: text('notes'),
    createdById: uuid('created_by_id').references(() => users.id),
    updatedById: uuid('updated_by_id').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('wholesale_sales_tenant_date_idx').on(t.tenantId, t.saleDate, t.status),
    index('wholesale_sales_tenant_buyer_idx').on(t.tenantId, t.buyerId),
    uniqueIndex('wholesale_sales_tenant_number_uniq').on(t.tenantId, t.saleNumber),
    check('wholesale_sales_req_qty_pos', sql`${t.requestedQtyLiters} > 0`),
  ],
);

export const wholesaleSaleAllocations = pgTable(
  'wholesale_sale_allocations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    saleId: uuid('sale_id')
      .notNull()
      .references(() => wholesaleSales.id),
    batchId: uuid('batch_id')
      .notNull()
      .references(() => milkBatches.id),
    allocatedQtyLiters: numeric('allocated_qty_liters', { precision: 10, scale: 3 }).notNull(),
    createdById: uuid('created_by_id').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('wholesale_sale_allocations_sale_idx').on(t.tenantId, t.saleId),
    uniqueIndex('wholesale_sale_allocations_sale_batch_uniq').on(t.saleId, t.batchId),
    check('wholesale_sale_allocations_qty_pos', sql`${t.allocatedQtyLiters} > 0`),
  ],
);

export const wholesaleSaleTests = pgTable(
  'wholesale_sale_tests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    saleId: uuid('sale_id')
      .notNull()
      .references(() => wholesaleSales.id),
    reportedFatPct: numeric('reported_fat_pct', { precision: 5, scale: 2 }),
    reportedSnfPct: numeric('reported_snf_pct', { precision: 5, scale: 2 }),
    reportedWeight: numeric('reported_weight', { precision: 10, scale: 3 }),
    weightUnit: text('weight_unit'), // 'kg' | 'liters'
    acceptedFatPct: numeric('accepted_fat_pct', { precision: 5, scale: 2 }),
    acceptedSnfPct: numeric('accepted_snf_pct', { precision: 5, scale: 2 }),
    acceptedWeightKg: numeric('accepted_weight_kg', { precision: 10, scale: 3 }),
    acceptedQtyLiters: numeric('accepted_qty_liters', { precision: 10, scale: 3 }),
    testStatus: wholesaleTestStatusEnum('test_status').notNull().default('reported'),
    testDate: date('test_date').notNull(),
    notes: text('notes'),
    recordedById: uuid('recorded_by_id').references(() => users.id),
    reviewedById: uuid('reviewed_by_id').references(() => users.id),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('wholesale_sale_tests_sale_idx').on(t.tenantId, t.saleId, t.createdAt)],
);

export const idempotencyRecords = pgTable(
  'idempotency_records',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    method: text('method').notNull(),
    endpoint: text('endpoint').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    requestHash: text('request_hash').notNull(),
    responseStatus: integer('response_status').notNull(),
    responseBody: text('response_body').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('idempotency_records_scope_uniq').on(
      t.tenantId,
      t.userId,
      t.method,
      t.endpoint,
      t.idempotencyKey,
    ),
  ],
);
