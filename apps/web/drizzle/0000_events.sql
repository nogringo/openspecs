CREATE TABLE "events" (
	"id" text PRIMARY KEY NOT NULL,
	"pubkey" text NOT NULL,
	"kind" integer NOT NULL,
	"created_at" bigint NOT NULL,
	"d" text,
	"tags" text[] NOT NULL,
	"event" jsonb NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "events_kind_created_at" ON "events" USING btree ("kind","created_at");--> statement-breakpoint
CREATE INDEX "events_address" ON "events" USING btree ("pubkey","kind","d");--> statement-breakpoint
CREATE INDEX "events_tags" ON "events" USING gin ("tags");