ALTER TYPE "public"."txn_reference_type" ADD VALUE 'delivery' BEFORE 'order';--> statement-breakpoint
ALTER TABLE "product_variants" ALTER COLUMN "stock" SET DATA TYPE numeric(10, 3);--> statement-breakpoint
ALTER TABLE "product_variants" ALTER COLUMN "stock" SET DEFAULT '0';--> statement-breakpoint
ALTER TABLE "products" ALTER COLUMN "stock" SET DATA TYPE numeric(10, 3);--> statement-breakpoint
ALTER TABLE "products" ALTER COLUMN "stock" SET DEFAULT '0';--> statement-breakpoint
ALTER TABLE "delivery_items" ADD COLUMN "delivered_quantity" numeric(10, 3);--> statement-breakpoint
ALTER TABLE "delivery_items" ADD COLUMN "item_status" "delivery_outcome" DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE "delivery_items" ADD COLUMN "failure_reason" text;--> statement-breakpoint
ALTER TABLE "delivery_items" ADD COLUMN "failure_notes" text;--> statement-breakpoint
ALTER TABLE "transaction_settlements" ADD COLUMN "status" text DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE "transaction_settlements" ADD COLUMN "reversed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "transaction_settlements" ADD COLUMN "reversed_by_txn_id" uuid;--> statement-breakpoint
ALTER TABLE "transaction_settlements" ADD COLUMN "notes" text;--> statement-breakpoint
CREATE INDEX "delivery_items_status_idx" ON "delivery_items" USING btree ("delivery_id","item_status");--> statement-breakpoint
CREATE INDEX "txn_settle_tenant_idx" ON "transaction_settlements" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "txn_settle_status_idx" ON "transaction_settlements" USING btree ("tenant_id","status");