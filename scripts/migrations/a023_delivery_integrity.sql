-- Apply once with psql -X -v ON_ERROR_STOP=1 against the approved database.
BEGIN;
LOCK TABLE deliveries IN SHARE ROW EXCLUSIVE MODE;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM deliveries WHERE idempotency_key IS NOT NULL
             GROUP BY tenant_id, idempotency_key HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'A02.3 cannot install: resolve duplicate delivery idempotency keys within each tenant before retrying';
  END IF;
END $$;
-- Current application columns that were absent from the historical journal.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS tenant_settings jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE subscriptions
  ADD COLUMN IF NOT EXISTS scheduled_delivery_schedule delivery_schedule,
  ADD COLUMN IF NOT EXISTS scheduled_custom_days text[],
  ADD COLUMN IF NOT EXISTS scheduled_end_date date;
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS reconciled boolean NOT NULL DEFAULT false;
CREATE TABLE "delivery_correction_audits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"delivery_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"actor_role" text NOT NULL,
	"previous_version" integer NOT NULL,
	"new_version" integer NOT NULL,
	"reason" text,
	"request_id" text,
	"before" jsonb NOT NULL,
	"after" jsonb NOT NULL,
	"original_debit_id" uuid,
	"replacement_debit_id" uuid,
	"outbox_event_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "delivery_correction_audits_version_step" CHECK ("delivery_correction_audits"."new_version" = "delivery_correction_audits"."previous_version" + 1)
);

CREATE TABLE "invoice_sync_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"delivery_id" uuid,
	"original_debit_id" uuid,
	"replacement_debit_id" uuid,
	"effective_date" date NOT NULL,
	"kind" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"failed_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invoice_sync_outbox_valid_kind" CHECK ("invoice_sync_outbox"."kind" in ('delivery_correction', 'delivery_reversal'))
);


ALTER TABLE "delivery_correction_audits" ADD CONSTRAINT "delivery_correction_audits_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "delivery_correction_audits" ADD CONSTRAINT "delivery_correction_audits_delivery_id_deliveries_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."deliveries"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "delivery_correction_audits" ADD CONSTRAINT "delivery_correction_audits_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "delivery_correction_audits" ADD CONSTRAINT "delivery_correction_audits_original_debit_id_transactions_id_fk" FOREIGN KEY ("original_debit_id") REFERENCES "public"."transactions"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "delivery_correction_audits" ADD CONSTRAINT "delivery_correction_audits_replacement_debit_id_transactions_id_fk" FOREIGN KEY ("replacement_debit_id") REFERENCES "public"."transactions"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "delivery_correction_audits" ADD CONSTRAINT "delivery_correction_audits_outbox_event_id_invoice_sync_outbox_id_fk" FOREIGN KEY ("outbox_event_id") REFERENCES "public"."invoice_sync_outbox"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "invoice_sync_outbox" ADD CONSTRAINT "invoice_sync_outbox_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "invoice_sync_outbox" ADD CONSTRAINT "invoice_sync_outbox_customer_id_users_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "invoice_sync_outbox" ADD CONSTRAINT "invoice_sync_outbox_delivery_id_deliveries_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."deliveries"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "invoice_sync_outbox" ADD CONSTRAINT "invoice_sync_outbox_original_debit_id_transactions_id_fk" FOREIGN KEY ("original_debit_id") REFERENCES "public"."transactions"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "invoice_sync_outbox" ADD CONSTRAINT "invoice_sync_outbox_replacement_debit_id_transactions_id_fk" FOREIGN KEY ("replacement_debit_id") REFERENCES "public"."transactions"("id") ON DELETE no action ON UPDATE no action;
CREATE UNIQUE INDEX "delivery_correction_audits_version_uidx" ON "delivery_correction_audits" USING btree ("tenant_id","delivery_id","new_version");
CREATE INDEX "invoice_sync_outbox_pending_idx" ON "invoice_sync_outbox" USING btree ("available_at","id") WHERE "invoice_sync_outbox"."completed_at" is null and "invoice_sync_outbox"."failed_at" is null;
CREATE UNIQUE INDEX "deliveries_tenant_idempotency_key_uidx" ON "deliveries" USING btree ("tenant_id","idempotency_key");
CREATE TABLE "delivery_outcome_replays" (
	"tenant_id" uuid NOT NULL,
	"delivery_id" uuid NOT NULL,
	"key" text NOT NULL,
	"fingerprint" text NOT NULL
);

ALTER TABLE "delivery_outcome_replays" ADD CONSTRAINT "delivery_outcome_replays_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "delivery_outcome_replays" ADD CONSTRAINT "delivery_outcome_replays_delivery_id_deliveries_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."deliveries"("id") ON DELETE no action ON UPDATE no action;
CREATE UNIQUE INDEX "delivery_outcome_replays_tenant_key_uidx" ON "delivery_outcome_replays" USING btree ("tenant_id","key");
CREATE FUNCTION reject_delivery_correction_audit_change() RETURNS trigger
LANGUAGE plpgsql AS $$ BEGIN
  RAISE EXCEPTION 'Delivery correction audit records are append-only';
END $$;
CREATE TRIGGER delivery_correction_audits_append_only
BEFORE UPDATE OR DELETE OR TRUNCATE ON delivery_correction_audits
FOR EACH STATEMENT EXECUTE FUNCTION reject_delivery_correction_audit_change();
ALTER TABLE "deliveries" DROP CONSTRAINT "deliveries_idempotency_key_unique";
COMMIT;
