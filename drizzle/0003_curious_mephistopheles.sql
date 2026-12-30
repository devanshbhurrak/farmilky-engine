-- 0003_curious_mephistopheles
-- Adds the canonical delivery ledger (`deliveries` + `delivery_items`) and
-- extends enums for delivery outcomes, payment modes/statuses, delivery type,
-- and the `delivery` transaction reference type.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'delivery_payment_mode') THEN
    CREATE TYPE "public"."delivery_payment_mode" AS ENUM('pay_at_delivery', 'subscription_ledger', 'prepaid');
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'delivery_payment_status') THEN
    CREATE TYPE "public"."delivery_payment_status" AS ENUM('pending', 'paid', 'partially_paid', 'failed');
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'delivery_type') THEN
    CREATE TYPE "public"."delivery_type" AS ENUM('subscription', 'order', 'instant');
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
    WHERE t.typname = 'delivery_outcome' AND e.enumlabel = 'pending'
  ) THEN
    ALTER TYPE "public"."delivery_outcome" ADD VALUE 'pending' BEFORE 'delivered';
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
    WHERE t.typname = 'delivery_outcome' AND e.enumlabel = 'missed'
  ) THEN
    ALTER TYPE "public"."delivery_outcome" ADD VALUE 'missed';
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
    WHERE t.typname = 'txn_reference_type' AND e.enumlabel = 'delivery'
  ) THEN
    ALTER TYPE "public"."txn_reference_type" ADD VALUE 'delivery';
  END IF;
END $$;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"type" "delivery_type" NOT NULL,
	"reference_type" text,
	"reference_id" uuid,
	"delivery_date" date NOT NULL,
	"delivery_slot" "delivery_slot",
	"status" "delivery_outcome" DEFAULT 'pending' NOT NULL,
	"scheduled_quantity" numeric(10, 3) DEFAULT '0' NOT NULL,
	"actual_quantity" numeric(10, 3),
	"price_per_packet" numeric(10, 2) DEFAULT '0' NOT NULL,
	"total_amount" numeric(12, 2) DEFAULT '0' NOT NULL,
	"payment_mode" "delivery_payment_mode",
	"payment_status" "delivery_payment_status" DEFAULT 'pending' NOT NULL,
	"reason" text,
	"notes" text,
	"handled_by_id" uuid,
	"attempted_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"rescheduled_from_id" uuid,
	"reschedule_reason" text,
	"idempotency_key" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "deliveries_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "deliveries_amount_nonneg" CHECK ("deliveries"."total_amount" >= 0),
	CONSTRAINT "deliveries_scheduled_qty_nonneg" CHECK ("deliveries"."scheduled_quantity" >= 0),
	CONSTRAINT "deliveries_version_positive" CHECK ("deliveries"."version" > 0)
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "delivery_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"delivery_id" uuid NOT NULL,
	"product_id" uuid,
	"variant_id" uuid,
	"product_name" text NOT NULL,
	"variant_label" text,
	"unit" text,
	"quantity" numeric(10, 3) NOT NULL,
	"unit_price" numeric(10, 2) NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	CONSTRAINT "delivery_items_qty_check" CHECK ("delivery_items"."quantity" > 0),
	CONSTRAINT "delivery_items_amount_nonneg" CHECK ("delivery_items"."amount" >= 0)
);--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'deliveries_tenant_id_tenants_id_fk') THEN
    ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'deliveries_customer_id_users_id_fk') THEN
    ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_customer_id_users_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'deliveries_handled_by_id_users_id_fk') THEN
    ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_handled_by_id_users_id_fk" FOREIGN KEY ("handled_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'deliveries_rescheduled_from_id_deliveries_id_fk') THEN
    ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_rescheduled_from_id_deliveries_id_fk" FOREIGN KEY ("rescheduled_from_id") REFERENCES "public"."deliveries"("id") ON DELETE no action ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'delivery_items_delivery_id_deliveries_id_fk') THEN
    ALTER TABLE "delivery_items" ADD CONSTRAINT "delivery_items_delivery_id_deliveries_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."deliveries"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'delivery_items_product_id_products_id_fk') THEN
    ALTER TABLE "delivery_items" ADD CONSTRAINT "delivery_items_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'delivery_items_variant_id_product_variants_id_fk') THEN
    ALTER TABLE "delivery_items" ADD CONSTRAINT "delivery_items_variant_id_product_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."product_variants"("id") ON DELETE no action ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'deliveries_tenant_customer_date_idx') THEN
    CREATE INDEX "deliveries_tenant_customer_date_idx" ON "deliveries" USING btree ("tenant_id","customer_id","delivery_date");
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'deliveries_tenant_reference_idx') THEN
    CREATE INDEX "deliveries_tenant_reference_idx" ON "deliveries" USING btree ("tenant_id","reference_type","reference_id");
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'deliveries_tenant_date_slot_status_idx') THEN
    CREATE INDEX "deliveries_tenant_date_slot_status_idx" ON "deliveries" USING btree ("tenant_id","delivery_date","delivery_slot","status");
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'deliveries_tenant_status_idx') THEN
    CREATE INDEX "deliveries_tenant_status_idx" ON "deliveries" USING btree ("tenant_id","status");
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'deliveries_rescheduled_from_idx') THEN
    CREATE INDEX "deliveries_rescheduled_from_idx" ON "deliveries" USING btree ("rescheduled_from_id");
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'delivery_items_delivery_idx') THEN
    CREATE INDEX "delivery_items_delivery_idx" ON "delivery_items" USING btree ("delivery_id");
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'delivery_items_product_idx') THEN
    CREATE INDEX "delivery_items_product_idx" ON "delivery_items" USING btree ("product_id");
  END IF;
END $$;
