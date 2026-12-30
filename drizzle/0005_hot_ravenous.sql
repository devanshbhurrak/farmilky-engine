CREATE TABLE "whatsapp_notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"recipient_phone" text NOT NULL,
	"recipient_name" text,
	"recipient_type" text DEFAULT 'customer' NOT NULL,
	"recipient_id" uuid,
	"event_type" text NOT NULL,
	"template_name" text NOT NULL,
	"template_params" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"idempotency_key" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"meta_message_id" text,
	"error_code" text,
	"error_message" text,
	"sent_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"read_at" timestamp with time zone,
	"failed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "whatsapp_notifications_idempotency_key_unique" UNIQUE("idempotency_key")
);
--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "total_refunds" numeric(12, 2) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "whatsapp_notifications" ADD CONSTRAINT "whatsapp_notifications_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_whatsapp_notifications_tenant_created" ON "whatsapp_notifications" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_whatsapp_notifications_meta_msg_id" ON "whatsapp_notifications" USING btree ("meta_message_id");--> statement-breakpoint
CREATE INDEX "idx_whatsapp_notifications_status" ON "whatsapp_notifications" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "users_phone_tenant_active_unique" ON "users" USING btree ("tenant_id","phone") WHERE "users"."deleted_at" IS NULL;