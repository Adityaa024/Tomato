-- Forward-only safe migration for BUG-004:
-- Reject new INSERTs with total_minor <= 0 AND any UPDATE that changes total_minor
-- to <= 0, while allowing lifecycle status/timestamp UPDATEs on the 4 pre-existing
-- historical total_minor = 0 orders (a CHECK ... NOT VALID constraint would break
-- status updates on those non-terminal rows with SQLSTATE 23514).
ALTER TABLE "orders" DROP CONSTRAINT IF EXISTS "chk_order_total_positive";

CREATE OR REPLACE FUNCTION "enforce_order_total_positive"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."total_minor" <= 0 THEN
    RAISE EXCEPTION 'order total_minor must be positive (got %)', NEW."total_minor"
      USING ERRCODE = '23514', CONSTRAINT = 'chk_order_total_positive';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "trg_orders_total_positive" ON "orders";
CREATE TRIGGER "trg_orders_total_positive"
  BEFORE INSERT OR UPDATE OF "total_minor" ON "orders"
  FOR EACH ROW
  EXECUTE FUNCTION "enforce_order_total_positive"();
