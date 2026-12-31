CREATE TABLE "khata_entries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"khata_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"occurred_on" date NOT NULL,
	"note" text,
	"counted" boolean NOT NULL,
	"auto_on" date,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"deleted_at" timestamp (3) with time zone
);
--> statement-breakpoint
CREATE TABLE "khatas" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"phone" text,
	"note" text,
	"currency" text NOT NULL,
	"keeps_balance" boolean NOT NULL,
	"monthly_minor" bigint,
	"next_due_on" date,
	"due_day" integer,
	"archived_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"deleted_at" timestamp (3) with time zone
);
--> statement-breakpoint
ALTER TABLE "khata_entries" ADD CONSTRAINT "khata_entries_khata_id_khatas_id_fk" FOREIGN KEY ("khata_id") REFERENCES "public"."khatas"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "khatas" ADD CONSTRAINT "khatas_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "khata_entries_list" ON "khata_entries" USING btree ("khata_id","occurred_on");--> statement-breakpoint
CREATE UNIQUE INDEX "khata_entries_auto" ON "khata_entries" USING btree ("khata_id","auto_on") WHERE auto_on is not null;--> statement-breakpoint
CREATE INDEX "khatas_user" ON "khatas" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "khatas_due" ON "khatas" USING btree ("next_due_on") WHERE next_due_on is not null and archived_at is null and deleted_at is null;