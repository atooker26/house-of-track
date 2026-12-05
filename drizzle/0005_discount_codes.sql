CREATE TABLE "discount_codes" (
	"id" serial PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"kind" text NOT NULL,
	"percent_off" integer,
	"amount_off_cents" integer,
	"active" integer DEFAULT 1 NOT NULL,
	"expires_at" timestamp with time zone,
	"usage_limit" integer,
	"times_used" integer DEFAULT 0 NOT NULL,
	"min_subtotal_cents" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "discount_codes_code_unique" UNIQUE("code"),
	CONSTRAINT "discount_codes_shape" CHECK (
		("kind" = 'percent' AND "percent_off" BETWEEN 1 AND 100 AND "amount_off_cents" IS NULL)
		OR ("kind" = 'fixed' AND "amount_off_cents" > 0 AND "percent_off" IS NULL)
	),
	CONSTRAINT "discount_codes_code_format" CHECK ("code" ~ '^[A-Z0-9-]{3,32}$'),
	CONSTRAINT "discount_codes_active_bit" CHECK ("active" IN (0, 1)),
	CONSTRAINT "discount_codes_used_nonneg" CHECK ("times_used" >= 0),
	CONSTRAINT "discount_codes_limit_pos" CHECK ("usage_limit" IS NULL OR "usage_limit" > 0),
	CONSTRAINT "discount_codes_min_pos" CHECK ("min_subtotal_cents" IS NULL OR "min_subtotal_cents" > 0)
);
--> statement-breakpoint
ALTER TABLE "discount_codes" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "discount_cents" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "discount_code" text;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "discount_code_id" integer;
--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_discount_cents_nonneg" CHECK ("discount_cents" >= 0);
--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_discount_code_id_discount_codes_id_fk" FOREIGN KEY ("discount_code_id") REFERENCES "public"."discount_codes"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "orders_discount_code_idx" ON "orders" USING btree ("discount_code_id");
