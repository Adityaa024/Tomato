-- Additive migration: Phase A-D marketplace catalog, menu items, saved addresses, favourites, reviews, and order item snapshots.
ALTER TABLE "restaurants"
  ADD COLUMN IF NOT EXISTS "description" text,
  ADD COLUMN IF NOT EXISTS "cuisines_json" jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "address" text,
  ADD COLUMN IF NOT EXISTS "city" text,
  ADD COLUMN IF NOT EXISTS "is_open" boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "is_demo" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "image_url" text,
  ADD COLUMN IF NOT EXISTS "avg_prep_minutes" integer NOT NULL DEFAULT 20,
  ADD COLUMN IF NOT EXISTS "delivery_fee_minor" bigint NOT NULL DEFAULT 3000,
  ADD COLUMN IF NOT EXISTS "service_radius_km" double precision NOT NULL DEFAULT 8;

ALTER TABLE "orders"
  ADD COLUMN IF NOT EXISTS "subtotal_minor" bigint,
  ADD COLUMN IF NOT EXISTS "delivery_fee_minor" bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "is_marketplace_order" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "delivery_instructions" text,
  ADD COLUMN IF NOT EXISTS "cooking_instructions" text;

CREATE TABLE IF NOT EXISTS "menu_items" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "restaurant_id" uuid NOT NULL REFERENCES "restaurants"("id") ON DELETE cascade,
  "name" text NOT NULL,
  "description" text DEFAULT '' NOT NULL,
  "category" text NOT NULL,
  "price_minor" bigint NOT NULL,
  "image_url" text,
  "is_veg" boolean DEFAULT true NOT NULL,
  "is_available" boolean DEFAULT true NOT NULL,
  "is_archived" boolean DEFAULT false NOT NULL,
  "prep_minutes" integer DEFAULT 15 NOT NULL,
  "addons_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "sort_order" integer DEFAULT 0 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "chk_menu_item_price_nonneg" CHECK ("price_minor" >= 0)
);
CREATE INDEX IF NOT EXISTS "idx_menu_items_restaurant" ON "menu_items" ("restaurant_id", "is_archived", "category");

CREATE TABLE IF NOT EXISTS "customer_addresses" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "label" text NOT NULL,
  "custom_label" text,
  "house_flat" text,
  "landmark" text,
  "formatted_address" text NOT NULL,
  "lat" double precision NOT NULL,
  "lng" double precision NOT NULL,
  "is_default" boolean DEFAULT false NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "chk_customer_address_label" CHECK ("label" IN ('HOME','WORK','OTHER'))
);
CREATE INDEX IF NOT EXISTS "idx_customer_addresses_user" ON "customer_addresses" ("user_id", "created_at");

CREATE TABLE IF NOT EXISTS "favourite_restaurants" (
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "restaurant_id" uuid NOT NULL REFERENCES "restaurants"("id") ON DELETE cascade,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "uq_favourite_user_restaurant" ON "favourite_restaurants" ("user_id", "restaurant_id");
CREATE INDEX IF NOT EXISTS "idx_favourite_user" ON "favourite_restaurants" ("user_id");

CREATE TABLE IF NOT EXISTS "order_reviews" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "order_id" uuid NOT NULL UNIQUE REFERENCES "orders"("id") ON DELETE cascade,
  "customer_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "restaurant_id" uuid NOT NULL REFERENCES "restaurants"("id") ON DELETE cascade,
  "rider_id" uuid REFERENCES "riders"("id") ON DELETE set null,
  "restaurant_rating" integer NOT NULL,
  "delivery_rating" integer,
  "comment" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "chk_review_rest_rating" CHECK ("restaurant_rating" BETWEEN 1 AND 5),
  CONSTRAINT "chk_review_delivery_rating" CHECK ("delivery_rating" IS NULL OR "delivery_rating" BETWEEN 1 AND 5)
);
CREATE INDEX IF NOT EXISTS "idx_order_reviews_restaurant" ON "order_reviews" ("restaurant_id", "created_at");
