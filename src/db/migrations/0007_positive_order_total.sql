-- Forward-only safe migration for BUG-004:
-- Reject new/updated orders with total_minor <= 0 while preserving existing
-- historical rows via NOT VALID (zero destructive changes, minimal lock).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_order_total_positive'
  ) THEN
    ALTER TABLE "orders"
      ADD CONSTRAINT "chk_order_total_positive"
      CHECK ("total_minor" > 0) NOT VALID;
  END IF;
END $$;
