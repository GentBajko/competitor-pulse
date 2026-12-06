DROP INDEX "polls_competitor_fetched_at_idx";--> statement-breakpoint
ALTER TABLE "competitors" ADD COLUMN "incomplete_signature" text;--> statement-breakpoint
ALTER TABLE "competitors" ADD COLUMN "incomplete_streak" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "polls_timeline_idx" ON "polls" USING btree ("competitor_id","fetched_at" DESC NULLS LAST,"id" DESC NULLS LAST);