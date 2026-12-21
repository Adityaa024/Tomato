CREATE TABLE "assignments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"rider_id" uuid NOT NULL,
	"batch_id" uuid,
	"state" text DEFAULT 'ACTIVE' NOT NULL,
	"route_sequence" integer,
	"accepted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "chk_assignment_state" CHECK ("assignments"."state" IN ('ACTIVE','COMPLETED','CANCELLED'))
);
--> statement-breakpoint
CREATE TABLE "batches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"rider_id" uuid NOT NULL,
	"state" text DEFAULT 'ACTIVE' NOT NULL,
	"route_stops_json" jsonb NOT NULL,
	"detour_ratio" double precision NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_batch_state" CHECK ("batches"."state" IN ('ACTIVE','COMPLETED','CANCELLED'))
);
--> statement-breakpoint
CREATE TABLE "dispatch_offers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"rider_id" uuid NOT NULL,
	"batch_id" uuid,
	"state" text DEFAULT 'PENDING' NOT NULL,
	"round" integer DEFAULT 1 NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"distance_km" double precision NOT NULL,
	"score" double precision NOT NULL,
	"reason" text,
	"offered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"responded_at" timestamp with time zone,
	CONSTRAINT "chk_offer_state" CHECK ("dispatch_offers"."state" IN ('PENDING','ACCEPTED','EXPIRED','DECLINED','CANCELLED'))
);
--> statement-breakpoint
CREATE TABLE "idempotency_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"operation" text NOT NULL,
	"key" text NOT NULL,
	"request_hash" text NOT NULL,
	"order_id" uuid,
	"response_status" integer,
	"response_body" jsonb,
	"state" text DEFAULT 'PENDING' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "order_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"order_id" uuid NOT NULL,
	"event_type" text NOT NULL,
	"from_status" text,
	"to_status" text,
	"actor_id" uuid,
	"actor_role" text,
	"order_version" integer NOT NULL,
	"metadata_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"assigned_rider_id" uuid,
	"batch_id" uuid,
	"status" text DEFAULT 'PLACED' NOT NULL,
	"payment_status" text DEFAULT 'PENDING' NOT NULL,
	"dispatch_status" text DEFAULT 'NOT_STARTED' NOT NULL,
	"total_minor" bigint NOT NULL,
	"currency" text DEFAULT 'INR' NOT NULL,
	"items_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"delivery_lat" double precision NOT NULL,
	"delivery_lng" double precision NOT NULL,
	"delivery_address" text,
	"note" text,
	"dispatch_round" integer DEFAULT 1 NOT NULL,
	"dispatch_attempt" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"expected_prep_sec" integer DEFAULT 900 NOT NULL,
	"surge_multiplier" double precision DEFAULT 1 NOT NULL,
	"last_dispatch_reason" text,
	"placed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"accepted_at" timestamp with time zone,
	"ready_at" timestamp with time zone,
	"picked_up_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_order_total_nonneg" CHECK ("orders"."total_minor" >= 0),
	CONSTRAINT "chk_order_status" CHECK ("orders"."status" IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
	CONSTRAINT "chk_payment_status" CHECK ("orders"."payment_status" IN ('PENDING','SUCCEEDED','FAILED','REFUND_PENDING','REFUNDED')),
	CONSTRAINT "chk_dispatch_status" CHECK ("orders"."dispatch_status" IN ('NOT_STARTED','WAITING','OFFERED','ASSIGNED','COMPLETED','CANCELLED'))
);
--> statement-breakpoint
CREATE TABLE "payment_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider_event_id" text NOT NULL,
	"order_id" uuid NOT NULL,
	"event_type" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"payload_hash" text NOT NULL,
	"status" text NOT NULL,
	"signed_at" timestamp with time zone NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_events_provider_event_id_unique" UNIQUE("provider_event_id")
);
--> statement-breakpoint
CREATE TABLE "restaurants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"lat" double precision NOT NULL,
	"lng" double precision NOT NULL,
	"zone_id" text NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "riders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"capacity" integer DEFAULT 2 NOT NULL,
	"active_count" integer DEFAULT 0 NOT NULL,
	"reserved_count" integer DEFAULT 0 NOT NULL,
	"last_lat" double precision,
	"last_lng" double precision,
	"last_seen_at" timestamp with time zone,
	"is_online_hint" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "riders_user_id_unique" UNIQUE("user_id"),
	CONSTRAINT "chk_rider_capacity" CHECK ("riders"."capacity" BETWEEN 1 AND 10),
	CONSTRAINT "chk_rider_counts_nonneg" CHECK ("riders"."active_count" >= 0 AND "riders"."reserved_count" >= 0),
	CONSTRAINT "chk_rider_within_capacity" CHECK ("riders"."active_count" + "riders"."reserved_count" <= "riders"."capacity")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"role" text NOT NULL,
	"email" text,
	"password_hash" text,
	"name" text NOT NULL,
	"default_lat" double precision,
	"default_lng" double precision,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email"),
	CONSTRAINT "chk_users_role" CHECK ("users"."role" IN ('customer','restaurant','rider','admin'))
);
--> statement-breakpoint
ALTER TABLE "assignments" ADD CONSTRAINT "assignments_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assignments" ADD CONSTRAINT "assignments_rider_id_riders_id_fk" FOREIGN KEY ("rider_id") REFERENCES "public"."riders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assignments" ADD CONSTRAINT "assignments_batch_id_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."batches"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "batches" ADD CONSTRAINT "batches_rider_id_riders_id_fk" FOREIGN KEY ("rider_id") REFERENCES "public"."riders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dispatch_offers" ADD CONSTRAINT "dispatch_offers_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dispatch_offers" ADD CONSTRAINT "dispatch_offers_rider_id_riders_id_fk" FOREIGN KEY ("rider_id") REFERENCES "public"."riders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dispatch_offers" ADD CONSTRAINT "dispatch_offers_batch_id_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."batches"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_customer_id_users_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_events" ADD CONSTRAINT "order_events_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_customer_id_users_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_assigned_rider_id_riders_id_fk" FOREIGN KEY ("assigned_rider_id") REFERENCES "public"."riders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_batch_id_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."batches"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_events" ADD CONSTRAINT "payment_events_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restaurants" ADD CONSTRAINT "restaurants_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "riders" ADD CONSTRAINT "riders_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_one_active_assignment_per_order" ON "assignments" USING btree ("order_id") WHERE "assignments"."state" = 'ACTIVE';--> statement-breakpoint
CREATE INDEX "idx_assignments_rider_active" ON "assignments" USING btree ("rider_id") WHERE "assignments"."state" = 'ACTIVE';--> statement-breakpoint
CREATE INDEX "idx_batches_rider_active" ON "batches" USING btree ("rider_id") WHERE "batches"."state" = 'ACTIVE';--> statement-breakpoint
CREATE UNIQUE INDEX "uq_one_pending_offer_per_order" ON "dispatch_offers" USING btree ("order_id") WHERE "dispatch_offers"."state" = 'PENDING';--> statement-breakpoint
CREATE INDEX "idx_offers_rider_pending" ON "dispatch_offers" USING btree ("rider_id","expires_at") WHERE "dispatch_offers"."state" = 'PENDING';--> statement-breakpoint
CREATE INDEX "idx_offers_pending_expiry" ON "dispatch_offers" USING btree ("expires_at") WHERE "dispatch_offers"."state" = 'PENDING';--> statement-breakpoint
CREATE INDEX "idx_offers_order_round" ON "dispatch_offers" USING btree ("order_id","round");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_idempotency_scope" ON "idempotency_keys" USING btree ("customer_id","operation","key");--> statement-breakpoint
CREATE INDEX "idx_idempotency_expires" ON "idempotency_keys" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "idx_order_events_order_id" ON "order_events" USING btree ("order_id","id");--> statement-breakpoint
CREATE INDEX "idx_orders_ready_waiting" ON "orders" USING btree ("ready_at") WHERE "orders"."status" = 'READY' AND "orders"."dispatch_status" = 'WAITING';--> statement-breakpoint
CREATE INDEX "idx_orders_customer_placed" ON "orders" USING btree ("customer_id","placed_at");--> statement-breakpoint
CREATE INDEX "idx_orders_restaurant_status" ON "orders" USING btree ("restaurant_id","status");--> statement-breakpoint
CREATE INDEX "idx_orders_assigned_rider" ON "orders" USING btree ("assigned_rider_id");--> statement-breakpoint
CREATE INDEX "idx_payment_events_order" ON "payment_events" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "idx_restaurants_owner" ON "restaurants" USING btree ("owner_user_id");--> statement-breakpoint
CREATE INDEX "idx_restaurants_zone" ON "restaurants" USING btree ("zone_id");--> statement-breakpoint
CREATE INDEX "idx_riders_available" ON "riders" USING btree ("active_count","reserved_count");