ALTER TABLE "users" ADD COLUMN "whatsapp_opt_in" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "txn_voided_by_idx" ON "transactions" USING btree ("voided_by_txn_id");