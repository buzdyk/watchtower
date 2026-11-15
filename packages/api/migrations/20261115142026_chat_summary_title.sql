-- The summary title of a chat, and the refresh request of the user (WT-943). A past chat has no summary title and no
-- request: when it has a message of the main agent, the runner lists it for its first title.
ALTER TABLE "chats" ADD COLUMN "summary_title" text;
--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "summary_title_model" text;
--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "summary_title_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "title_requested_at" timestamp with time zone;
