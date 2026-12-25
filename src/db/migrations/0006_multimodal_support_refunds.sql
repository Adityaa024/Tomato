-- Additive migration: Phases E-J multimodal support conversations, private image evidence, and deterministic mock refund engine.
CREATE TABLE IF NOT EXISTS "support_conversations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "order_id" uuid NOT NULL REFERENCES "orders"("id") ON DELETE cascade,
  "customer_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "uq_support_conv_order_customer" ON "support_conversations" ("order_id", "customer_id");
CREATE INDEX IF NOT EXISTS "idx_support_conv_customer" ON "support_conversations" ("customer_id", "updated_at");

CREATE TABLE IF NOT EXISTS "complaint_evidence" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "order_id" uuid NOT NULL REFERENCES "orders"("id") ON DELETE cascade,
  "incident_id" uuid REFERENCES "incidents"("id") ON DELETE set null,
  "uploader_user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "complaint_category" text NOT NULL,
  "affected_item_name" text,
  "affected_menu_item_id" uuid,
  "storage_path" text NOT NULL,
  "mime_type" text NOT NULL,
  "byte_size" integer NOT NULL,
  "width" integer NOT NULL,
  "height" integer NOT NULL,
  "sha256" text NOT NULL,
  "exif_stripped" boolean DEFAULT true NOT NULL,
  "ai_status" text DEFAULT 'PENDING' NOT NULL,
  "ai_analysis_json" jsonb,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_evidence_order" ON "complaint_evidence" ("order_id", "created_at");
CREATE INDEX IF NOT EXISTS "idx_evidence_incident" ON "complaint_evidence" ("incident_id");

CREATE TABLE IF NOT EXISTS "support_messages" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "conversation_id" uuid NOT NULL REFERENCES "support_conversations"("id") ON DELETE cascade,
  "order_id" uuid NOT NULL REFERENCES "orders"("id") ON DELETE cascade,
  "role" text NOT NULL,
  "content" text NOT NULL,
  "evidence_id" uuid REFERENCES "complaint_evidence"("id") ON DELETE set null,
  "metadata_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_support_msgs_conv" ON "support_messages" ("conversation_id", "created_at");

CREATE TABLE IF NOT EXISTS "refunds" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "order_id" uuid NOT NULL REFERENCES "orders"("id") ON DELETE cascade,
  "incident_id" uuid REFERENCES "incidents"("id") ON DELETE set null,
  "evidence_id" uuid REFERENCES "complaint_evidence"("id") ON DELETE set null,
  "customer_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "payment_amount_minor" bigint NOT NULL,
  "amount_minor" bigint NOT NULL,
  "refund_type" text DEFAULT 'PARTIAL_ITEM' NOT NULL,
  "affected_items_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "complaint_category" text NOT NULL,
  "status" text DEFAULT 'REQUESTED' NOT NULL,
  "policy_decision" text NOT NULL,
  "reason" text NOT NULL,
  "idempotency_key" text NOT NULL,
  "review_note" text,
  "reviewed_by_user_id" uuid REFERENCES "users"("id") ON DELETE set null,
  "is_simulated" boolean DEFAULT true NOT NULL,
  "escalated" boolean DEFAULT false NOT NULL,
  "appeal_note" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "completed_at" timestamp with time zone,
  CONSTRAINT "chk_refund_amount_pos" CHECK ("amount_minor" > 0),
  CONSTRAINT "chk_refund_within_payment" CHECK ("amount_minor" <= "payment_amount_minor"),
  CONSTRAINT "chk_refund_status" CHECK ("status" IN ('REQUESTED','UNDER_REVIEW','APPROVED','PROCESSING','REFUNDED','REJECTED')),
  CONSTRAINT "chk_refund_type" CHECK ("refund_type" IN ('FULL','PARTIAL_ITEM','CANCELLATION'))
);
CREATE UNIQUE INDEX IF NOT EXISTS "uq_refund_order_idempotency" ON "refunds" ("order_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "idx_refunds_order" ON "refunds" ("order_id", "created_at");
CREATE INDEX IF NOT EXISTS "idx_refunds_status" ON "refunds" ("status", "created_at");
CREATE INDEX IF NOT EXISTS "idx_refunds_customer" ON "refunds" ("customer_id", "created_at");

CREATE TABLE IF NOT EXISTS "refund_events" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "refund_id" uuid NOT NULL REFERENCES "refunds"("id") ON DELETE cascade,
  "from_status" text,
  "to_status" text NOT NULL,
  "actor_id" uuid,
  "actor_role" text NOT NULL,
  "message" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_refund_events_refund" ON "refund_events" ("refund_id", "id");
