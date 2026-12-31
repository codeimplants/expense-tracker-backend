ALTER TABLE "members" ADD COLUMN "archived_at" timestamp (3) with time zone;--> statement-breakpoint
UPDATE "members" m SET "archived_at" = g."archived_at" FROM "groups" g WHERE g."id" = m."group_id" AND g."archived_at" IS NOT NULL;
