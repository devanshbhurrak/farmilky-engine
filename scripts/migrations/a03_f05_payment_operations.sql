BEGIN;
CREATE TABLE public.payment_operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  actor_id uuid NOT NULL REFERENCES public.users(id),
  key text NOT NULL,
  operation text NOT NULL,
  resource_type text NOT NULL,
  resource_key text NOT NULL,
  fingerprint_version integer NOT NULL,
  fingerprint text NOT NULL,
  response_status integer NOT NULL,
  response jsonb NOT NULL,
  result_transaction_id uuid REFERENCES public.transactions(id),
  result_delivery_id uuid REFERENCES public.deliveries(id),
  result_customer_id uuid REFERENCES public.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT payment_operations_tenant_key_unique UNIQUE (tenant_id, key),
  CONSTRAINT payment_operations_key_format CHECK (key ~ '^[!-~]{1,128}$'),
  CONSTRAINT payment_operations_resource_format CHECK (length(resource_key) BETWEEN 1 AND 1024),
  CONSTRAINT payment_operations_fingerprint_format CHECK (fingerprint_version > 0 AND fingerprint ~ '^[a-f0-9]{64}$'),
  CONSTRAINT payment_operations_success_status CHECK (response_status BETWEEN 200 AND 299 AND response_status NOT IN (202, 204, 205)),
  CONSTRAINT payment_operations_success_response CHECK (jsonb_typeof(response) = 'object' AND response @> '{"success": true}'::jsonb AND response ? 'data'),
  CONSTRAINT payment_operations_completion_order CHECK (completed_at >= created_at)
);
CREATE INDEX payment_operations_actor_idx ON public.payment_operations (tenant_id, actor_id, created_at);
COMMIT;
