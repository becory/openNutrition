CREATE TABLE "supplement_stock_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "supplement_stock_events_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"user_supplement_id" uuid NOT NULL,
	"supplement_id" uuid,
	"kind" text NOT NULL,
	"stock_amount" real,
	"unit" text,
	"container_amount" real,
	"containers" real,
	"base_amount" real,
	"base_at" timestamp with time zone,
	"auto_slots" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "user_supplements" ADD COLUMN "stock_auto_deduct" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "user_supplements" ADD COLUMN "restock_lead_days" integer DEFAULT 7 NOT NULL;--> statement-breakpoint
ALTER TABLE "user_supplements" ADD COLUMN "buy_url" text;--> statement-breakpoint
ALTER TABLE "user_supplements" ADD COLUMN "restock_notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "supplement_stock_events" ADD CONSTRAINT "supplement_stock_events_user_supplement_id_user_supplements_id_fk" FOREIGN KEY ("user_supplement_id") REFERENCES "public"."user_supplements"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplement_stock_events" ADD CONSTRAINT "supplement_stock_events_supplement_id_supplements_id_fk" FOREIGN KEY ("supplement_id") REFERENCES "public"."supplements"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "stock_events_item_idx" ON "supplement_stock_events" USING btree ("user_supplement_id","at" DESC NULLS LAST,"seq" DESC NULLS LAST);