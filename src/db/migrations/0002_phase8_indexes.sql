CREATE INDEX IF NOT EXISTS "idx_orders_placed_at" ON "orders" ("placed_at" DESC);
CREATE INDEX IF NOT EXISTS "idx_orders_active_assigned" ON "orders" ("status", "dispatch_status") WHERE "status" IN ('READY', 'PICKED_UP');
CREATE INDEX IF NOT EXISTS "idx_order_events_recovery_created" ON "order_events" ("created_at" DESC) WHERE "event_type" IN ('OFFER_EXPIRED', 'OFFER_DECLINED', 'OFFER_CANCELLED', 'OFFLINE_RIDER_REASSIGNED', 'IN_TRANSIT_RIDER_OFFLINE_FLAGGED', 'ADMIN_REASSIGNED', 'RIDER_RECONNECTED');
