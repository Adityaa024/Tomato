CREATE TABLE IF NOT EXISTS "rider_sessions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "rider_id" uuid NOT NULL REFERENCES "riders"("id") ON DELETE cascade,
  "started_at" timestamp with time zone NOT NULL,
  "last_ping_at" timestamp with time zone NOT NULL,
  "ended_at" timestamp with time zone,
  "end_reason" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "chk_rider_session_end_reason" CHECK ("end_reason" IS NULL OR "end_reason" IN ('STALE_TIMEOUT','RESTART_RECOVERY','MANUAL_OFFLINE')),
  CONSTRAINT "chk_rider_session_times" CHECK ("ended_at" IS NULL OR "ended_at" >= "started_at")
);

CREATE UNIQUE INDEX IF NOT EXISTS "uq_one_open_rider_session"
  ON "rider_sessions" ("rider_id")
  WHERE "ended_at" IS NULL;

CREATE INDEX IF NOT EXISTS "idx_rider_sessions_rider_started"
  ON "rider_sessions" ("rider_id", "started_at" DESC);

CREATE INDEX IF NOT EXISTS "idx_rider_sessions_open_last_ping"
  ON "rider_sessions" ("last_ping_at")
  WHERE "ended_at" IS NULL;

CREATE INDEX IF NOT EXISTS "idx_assignments_rider_accepted"
  ON "assignments" ("rider_id", "accepted_at" DESC);

CREATE INDEX IF NOT EXISTS "idx_offers_rider_offered"
  ON "dispatch_offers" ("rider_id", "offered_at" DESC);
