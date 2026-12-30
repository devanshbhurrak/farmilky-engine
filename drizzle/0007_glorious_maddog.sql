CREATE TYPE "public"."milk_batch_source" AS ENUM('opening_stock', 'manual_addition', 'collection', 'mixed', 'carry_forward');--> statement-breakpoint
CREATE TYPE "public"."milk_batch_status" AS ENUM('active', 'exhausted', 'closed');--> statement-breakpoint
CREATE TYPE "public"."milk_movement_type" AS ENUM('opening_stock', 'stock_addition', 'collection_in', 'mix_out', 'mix_in', 'carry_forward_out', 'carry_forward_in', 'wastage', 'adjustment');--> statement-breakpoint
CREATE TYPE "public"."milk_type" AS ENUM('cow', 'buffalo', 'mixed');--> statement-breakpoint
CREATE TYPE "public"."wholesale_pricing_method" AS ENUM('per_liter', 'per_kg', 'per_kg_fat', 'fat_snf');--> statement-breakpoint
CREATE TABLE "milk_batch_movements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"movement_type" "milk_movement_type" NOT NULL,
	"qty_liters" numeric(10, 3) NOT NULL,
	"direction" text NOT NULL,
	"reference_type" text,
	"reference_id" uuid,
	"notes" text,
	"created_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "milk_batch_movements_qty_pos" CHECK ("milk_batch_movements"."qty_liters" > 0),
	CONSTRAINT "milk_batch_movements_direction_chk" CHECK ("milk_batch_movements"."direction" IN ('in', 'out'))
);
--> statement-breakpoint
CREATE TABLE "milk_batches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"batch_date" date NOT NULL,
	"session" "collection_session" NOT NULL,
	"milk_type" "milk_type" NOT NULL,
	"initial_qty_liters" numeric(10, 3) NOT NULL,
	"available_qty_liters" numeric(10, 3) NOT NULL,
	"source_type" "milk_batch_source" NOT NULL,
	"parent_batch_id" uuid,
	"status" "milk_batch_status" DEFAULT 'active' NOT NULL,
	"notes" text,
	"created_by_id" uuid,
	"updated_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "milk_batches_initial_qty_pos" CHECK ("milk_batches"."initial_qty_liters" > 0),
	CONSTRAINT "milk_batches_available_qty_non_neg" CHECK ("milk_batches"."available_qty_liters" >= 0)
);
--> statement-breakpoint
CREATE TABLE "wholesale_buyers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"phone" text NOT NULL,
	"contact_person" text,
	"email" text,
	"location" text,
	"is_active" boolean DEFAULT true NOT NULL,
	"default_pricing_method" "wholesale_pricing_method",
	"default_rate" numeric(10, 2),
	"default_snf_rate" numeric(10, 2),
	"notes" text,
	"created_by_id" uuid,
	"updated_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "milk_batch_movements" ADD CONSTRAINT "milk_batch_movements_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "milk_batch_movements" ADD CONSTRAINT "milk_batch_movements_batch_id_milk_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."milk_batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "milk_batch_movements" ADD CONSTRAINT "milk_batch_movements_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "milk_batches" ADD CONSTRAINT "milk_batches_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "milk_batches" ADD CONSTRAINT "milk_batches_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "milk_batches" ADD CONSTRAINT "milk_batches_updated_by_id_users_id_fk" FOREIGN KEY ("updated_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wholesale_buyers" ADD CONSTRAINT "wholesale_buyers_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wholesale_buyers" ADD CONSTRAINT "wholesale_buyers_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wholesale_buyers" ADD CONSTRAINT "wholesale_buyers_updated_by_id_users_id_fk" FOREIGN KEY ("updated_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "milk_batch_movements_tenant_batch_idx" ON "milk_batch_movements" USING btree ("tenant_id","batch_id","created_at");--> statement-breakpoint
CREATE INDEX "milk_batch_movements_tenant_type_idx" ON "milk_batch_movements" USING btree ("tenant_id","movement_type","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "milk_batch_movements_collection_uniq" ON "milk_batch_movements" USING btree ("tenant_id","reference_type","reference_id") WHERE "milk_batch_movements"."reference_type" = 'milk_collection' AND "milk_batch_movements"."movement_type" = 'collection_in';--> statement-breakpoint
CREATE INDEX "milk_batches_tenant_date_session_idx" ON "milk_batches" USING btree ("tenant_id","batch_date","session","milk_type");--> statement-breakpoint
CREATE INDEX "milk_batches_tenant_status_idx" ON "milk_batches" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "wholesale_buyers_tenant_active_idx" ON "wholesale_buyers" USING btree ("tenant_id","is_active");--> statement-breakpoint
CREATE UNIQUE INDEX "wholesale_buyers_tenant_phone_uniq" ON "wholesale_buyers" USING btree ("tenant_id","phone");