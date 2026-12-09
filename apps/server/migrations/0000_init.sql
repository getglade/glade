CREATE TABLE "event_cursors" (
	"consumer" text PRIMARY KEY NOT NULL,
	"seq" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "events" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"leaf_id" text,
	"owner" text,
	"data" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "images" (
	"id" text PRIMARY KEY NOT NULL,
	"owner" text,
	"name" text NOT NULL,
	"source" text NOT NULL,
	"status" text NOT NULL,
	"artifacts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"command" jsonb,
	"digest" text,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "leaves" (
	"id" text PRIMARY KEY NOT NULL,
	"owner" text NOT NULL,
	"name" text NOT NULL,
	"provider" text NOT NULL,
	"image_id" text NOT NULL,
	"size" jsonb NOT NULL,
	"handle" jsonb,
	"state" text NOT NULL,
	"rex_socket" text NOT NULL,
	"token_hash" text,
	"gateway_id" text,
	"persistent" boolean NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"session_id" text PRIMARY KEY NOT NULL,
	"leaf_id" text NOT NULL,
	"owner" text NOT NULL,
	"label" text NOT NULL,
	"rex_session_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "events_leaf" ON "events" USING btree ("leaf_id","seq");--> statement-breakpoint
CREATE INDEX "images_owner" ON "images" USING btree ("owner");--> statement-breakpoint
CREATE INDEX "images_source_digest" ON "images" USING btree ("source","digest");--> statement-breakpoint
CREATE UNIQUE INDEX "leaves_owner_name" ON "leaves" USING btree ("owner","name");--> statement-breakpoint
CREATE INDEX "leaves_state" ON "leaves" USING btree ("state");--> statement-breakpoint
CREATE INDEX "sessions_owner" ON "sessions" USING btree ("owner");--> statement-breakpoint
CREATE INDEX "sessions_leaf" ON "sessions" USING btree ("leaf_id");