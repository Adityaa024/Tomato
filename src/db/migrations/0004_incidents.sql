CREATE TABLE IF NOT EXISTS "incidents" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "order_id" uuid NOT NULL REFERENCES "orders"("id") ON DELETE cascade,
  "reporter_user_id" uuid REFERENCES "users"("id") ON DELETE set null,
  "reporter_role" text NOT NULL,
  "category" text NOT NULL,
  "description" text NOT NULL,
  "severity" text NOT NULL DEFAULT 'MEDIUM',
  "state" text NOT NULL DEFAULT 'OPEN',
  "source" text NOT NULL DEFAULT 'USER_REPORTED',
  "observation_type" text NOT NULL DEFAULT 'REPORTED',
  "suspected_cause" text,
  "dedupe_key" text,
  "resolution_note" text,
  "resolved_by_user_id" uuid REFERENCES "users"("id") ON DELETE set null,
  "resolved_at" timestamp with time zone,
  "closed_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "chk_incident_reporter_role" CHECK ("reporter_role" IN ('customer','restaurant','rider','admin','system')),
  CONSTRAINT "chk_incident_severity" CHECK ("severity" IN ('LOW','MEDIUM','HIGH','CRITICAL')),
  CONSTRAINT "chk_incident_state" CHECK ("state" IN ('OPEN','ACKNOWLEDGED','IN_PROGRESS','RESOLVED','CLOSED')),
  CONSTRAINT "chk_incident_source" CHECK ("source" IN ('USER_REPORTED','PROACTIVE_SYSTEM')),
  CONSTRAINT "chk_incident_observation_type" CHECK ("observation_type" IN ('OBSERVED','REPORTED'))
);

CREATE UNIQUE INDEX IF NOT EXISTS "uq_open_incident_dedupe"
  ON "incidents" ("dedupe_key")
  WHERE "dedupe_key" IS NOT NULL AND "state" IN ('OPEN','ACKNOWLEDGED','IN_PROGRESS');

CREATE INDEX IF NOT EXISTS "idx_incidents_order_created"
  ON "incidents" ("order_id", "created_at" DESC);

CREATE INDEX IF NOT EXISTS "idx_incidents_state_severity"
  ON "incidents" ("state", "severity", "created_at" DESC);

CREATE INDEX IF NOT EXISTS "idx_incidents_reporter"
  ON "incidents" ("reporter_user_id", "created_at" DESC);

CREATE TABLE IF NOT EXISTS "incident_events" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "incident_id" uuid NOT NULL REFERENCES "incidents"("id") ON DELETE cascade,
  "event_type" text NOT NULL,
  "from_state" text,
  "to_state" text,
  "actor_id" uuid,
  "actor_role" text NOT NULL,
  "message" text NOT NULL,
  "metadata_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "idx_incident_events_incident_id"
  ON "incident_events" ("incident_id", "id");

CREATE TABLE IF NOT EXISTS "notifications" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "recipient_user_id" uuid REFERENCES "users"("id") ON DELETE cascade,
  "recipient_role" text NOT NULL,
  "order_id" uuid REFERENCES "orders"("id") ON DELETE cascade,
  "incident_id" uuid REFERENCES "incidents"("id") ON DELETE cascade,
  "type" text NOT NULL,
  "title" text NOT NULL,
  "body" text NOT NULL,
  "severity" text NOT NULL DEFAULT 'info',
  "read_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "chk_notif_role" CHECK ("recipient_role" IN ('customer','restaurant','rider','admin')),
  CONSTRAINT "chk_notif_severity" CHECK ("severity" IN ('info','warning','critical'))
);

CREATE INDEX IF NOT EXISTS "idx_notifications_user_created"
  ON "notifications" ("recipient_user_id", "created_at" DESC);

CREATE INDEX IF NOT EXISTS "idx_notifications_role_created"
  ON "notifications" ("recipient_role", "created_at" DESC);
