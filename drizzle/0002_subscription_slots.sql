CREATE TABLE "subscription_slots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"subscription_id" uuid NOT NULL,
	"delivery_slot" "delivery_slot" NOT NULL,
	"quantity_per_delivery" numeric(10, 3) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sub_slots_qty_check" CHECK ("subscription_slots"."quantity_per_delivery" > 0)
);
--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "scheduled_slot" "delivery_slot";--> statement-breakpoint
ALTER TABLE "subscription_slots" ADD CONSTRAINT "subscription_slots_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_slots" ADD CONSTRAINT "subscription_slots_subscription_id_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."subscriptions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "sub_slots_sub_slot_unique" ON "subscription_slots" USING btree ("subscription_id","delivery_slot");--> statement-breakpoint
CREATE INDEX "sub_slots_tenant_slot_idx" ON "subscription_slots" USING btree ("tenant_id","delivery_slot");--> statement-breakpoint
-- Backfill: every existing subscription keeps its current slot with its
-- current quantity, so the child table is complete from day one.
INSERT INTO "subscription_slots" ("tenant_id", "subscription_id", "delivery_slot", "quantity_per_delivery")
SELECT "tenant_id", "id", "delivery_slot", "quantity_per_delivery"
FROM "subscriptions"
WHERE "quantity_per_delivery" > 0
ON CONFLICT ("subscription_id", "delivery_slot") DO NOTHING;
