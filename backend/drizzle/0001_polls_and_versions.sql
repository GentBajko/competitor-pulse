CREATE TYPE "public"."availability" AS ENUM('unknown', 'listed', 'removed');--> statement-breakpoint
CREATE TYPE "public"."poll_event" AS ENUM('baseline', 'changed', 'removed', 'returned');--> statement-breakpoint
CREATE TYPE "public"."poll_outcome" AS ENUM('ok', 'incomplete', 'not_found', 'failed');--> statement-breakpoint
CREATE TABLE "listing_versions" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "listing_versions_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"competitor_id" text NOT NULL,
	"hash" text NOT NULL,
	"title" text NOT NULL,
	"tagline" text NOT NULL,
	"price_text" text NOT NULL,
	"price" jsonb NOT NULL,
	"description" text NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "polls" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "polls_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"competitor_id" text NOT NULL,
	"fetched_at" timestamp with time zone NOT NULL,
	"outcome" "poll_outcome" NOT NULL,
	"event" "poll_event",
	"version_id" bigint,
	"previous_version_id" bigint,
	"detail" text,
	"attempts" smallint NOT NULL,
	"duration_ms" integer NOT NULL,
	"changed" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "competitors" ADD COLUMN "next_poll_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "competitors" ADD COLUMN "availability" "availability" DEFAULT 'unknown' NOT NULL;--> statement-breakpoint
ALTER TABLE "competitors" ADD COLUMN "baseline_version_id" bigint;--> statement-breakpoint
ALTER TABLE "competitors" ADD COLUMN "consecutive_not_found" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "listing_versions" ADD CONSTRAINT "listing_versions_competitor_id_competitors_id_fk" FOREIGN KEY ("competitor_id") REFERENCES "public"."competitors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "polls" ADD CONSTRAINT "polls_competitor_id_competitors_id_fk" FOREIGN KEY ("competitor_id") REFERENCES "public"."competitors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "polls" ADD CONSTRAINT "polls_version_id_listing_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."listing_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "polls" ADD CONSTRAINT "polls_previous_version_id_listing_versions_id_fk" FOREIGN KEY ("previous_version_id") REFERENCES "public"."listing_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "listing_versions_competitor_hash_idx" ON "listing_versions" USING btree ("competitor_id","hash");--> statement-breakpoint
CREATE INDEX "polls_competitor_fetched_at_idx" ON "polls" USING btree ("competitor_id","fetched_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "competitors_next_poll_at_idx" ON "competitors" USING btree ("next_poll_at");