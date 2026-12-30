CREATE TYPE "public"."wholesale_sale_status" AS ENUM('draft', 'dispatched', 'tested', 'finalized', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."wholesale_test_status" AS ENUM('pending', 'reported', 'accepted', 'rejected');--> statement-breakpoint
ALTER TYPE "public"."milk_movement_type" ADD VALUE 'wholesale_out';--> statement-breakpoint
ALTER TYPE "public"."party_type" ADD VALUE 'buyer';--> statement-breakpoint
ALTER TYPE "public"."transaction_type" ADD VALUE 'wholesale_sale';--> statement-breakpoint
ALTER TYPE "public"."txn_reference_type" ADD VALUE 'wholesale_sale';--> statement-breakpoint
CREATE TABLE "wholesale_sale_allocations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"sale_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"allocated_qty_liters" numeric(10, 3) NOT NULL,
	"created_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wholesale_sale_allocations_qty_pos" CHECK ("wholesale_sale_allocations"."allocated_qty_liters" > 0)
);
--> statement-breakpoint
CREATE TABLE "wholesale_sale_tests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"sale_id" uuid NOT NULL,
	"reported_fat_pct" numeric(5, 2),
	"reported_snf_pct" numeric(5, 2),
	"reported_weight" numeric(10, 3),
	"weight_unit" text,
	"accepted_fat_pct" numeric(5, 2),
	"accepted_snf_pct" numeric(5, 2),
	"accepted_weight_kg" numeric(10, 3),
	"accepted_qty_liters" numeric(10, 3),
	"test_status" "wholesale_test_status" DEFAULT 'reported' NOT NULL,
	"test_date" date NOT NULL,
	"notes" text,
	"recorded_by_id" uuid,
	"reviewed_by_id" uuid,
	"reviewed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "wholesale_sales" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"buyer_id" uuid NOT NULL,
	"sale_number" text NOT NULL,
	"sale_date" date NOT NULL,
	"milk_type" "milk_type" NOT NULL,
	"status" "wholesale_sale_status" DEFAULT 'draft' NOT NULL,
	"requested_qty_liters" numeric(10, 3) NOT NULL,
	"dispatched_qty_liters" numeric(10, 3),
	"accepted_qty_liters" numeric(10, 3),
	"accepted_weight_kg" numeric(10, 3),
	"accepted_fat_pct" numeric(5, 2),
	"accepted_snf_pct" numeric(5, 2),
	"pricing_method" "wholesale_pricing_method" NOT NULL,
	"applied_rate" numeric(10, 2) NOT NULL,
	"applied_snf_rate" numeric(10, 2),
	"calculated_amount" numeric(12, 2),
	"finalized_amount" numeric(12, 2),
	"pricing_snapshot" text,
	"ledger_transaction_id" uuid,
	"dispatched_at" timestamp with time zone,
	"finalized_at" timestamp with time zone,
	"notes" text,
	"created_by_id" uuid,
	"updated_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wholesale_sales_req_qty_pos" CHECK ("wholesale_sales"."requested_qty_liters" > 0)
);
--> statement-breakpoint
ALTER TABLE "wholesale_sale_allocations" ADD CONSTRAINT "wholesale_sale_allocations_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wholesale_sale_allocations" ADD CONSTRAINT "wholesale_sale_allocations_sale_id_wholesale_sales_id_fk" FOREIGN KEY ("sale_id") REFERENCES "public"."wholesale_sales"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wholesale_sale_allocations" ADD CONSTRAINT "wholesale_sale_allocations_batch_id_milk_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."milk_batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wholesale_sale_allocations" ADD CONSTRAINT "wholesale_sale_allocations_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wholesale_sale_tests" ADD CONSTRAINT "wholesale_sale_tests_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wholesale_sale_tests" ADD CONSTRAINT "wholesale_sale_tests_sale_id_wholesale_sales_id_fk" FOREIGN KEY ("sale_id") REFERENCES "public"."wholesale_sales"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wholesale_sale_tests" ADD CONSTRAINT "wholesale_sale_tests_recorded_by_id_users_id_fk" FOREIGN KEY ("recorded_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wholesale_sale_tests" ADD CONSTRAINT "wholesale_sale_tests_reviewed_by_id_users_id_fk" FOREIGN KEY ("reviewed_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wholesale_sales" ADD CONSTRAINT "wholesale_sales_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wholesale_sales" ADD CONSTRAINT "wholesale_sales_buyer_id_wholesale_buyers_id_fk" FOREIGN KEY ("buyer_id") REFERENCES "public"."wholesale_buyers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wholesale_sales" ADD CONSTRAINT "wholesale_sales_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wholesale_sales" ADD CONSTRAINT "wholesale_sales_updated_by_id_users_id_fk" FOREIGN KEY ("updated_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "wholesale_sale_allocations_sale_idx" ON "wholesale_sale_allocations" USING btree ("tenant_id","sale_id");--> statement-breakpoint
CREATE UNIQUE INDEX "wholesale_sale_allocations_sale_batch_uniq" ON "wholesale_sale_allocations" USING btree ("sale_id","batch_id");--> statement-breakpoint
CREATE INDEX "wholesale_sale_tests_sale_idx" ON "wholesale_sale_tests" USING btree ("tenant_id","sale_id","created_at");--> statement-breakpoint
CREATE INDEX "wholesale_sales_tenant_date_idx" ON "wholesale_sales" USING btree ("tenant_id","sale_date","status");--> statement-breakpoint
CREATE INDEX "wholesale_sales_tenant_buyer_idx" ON "wholesale_sales" USING btree ("tenant_id","buyer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "wholesale_sales_tenant_number_uniq" ON "wholesale_sales" USING btree ("tenant_id","sale_number");