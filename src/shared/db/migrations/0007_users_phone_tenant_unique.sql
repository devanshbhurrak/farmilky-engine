-- Enforce one active user per (tenant_id, phone). Soft-deleted rows are
-- excluded so a phone number can be reused after a customer is deleted.
DO $$
DECLARE
  duplicate_pairs integer;
BEGIN
  SELECT COUNT(*) INTO duplicate_pairs
  FROM (
    SELECT tenant_id, phone
    FROM users
    WHERE deleted_at IS NULL
    GROUP BY tenant_id, phone
    HAVING COUNT(*) > 1
  ) duplicates;

  IF duplicate_pairs > 0 THEN
    RAISE EXCEPTION
      'Cannot create users_phone_tenant_active_unique: % duplicate active (tenant_id, phone) pair(s) exist. Resolve them before running this migration.',
      duplicate_pairs;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS users_phone_tenant_active_unique
  ON users (tenant_id, phone)
  WHERE deleted_at IS NULL;
