CREATE TABLE "music_saved_albums" (
	"user_id" uuid NOT NULL,
	"album_id" text NOT NULL,
	"title" text NOT NULL,
	"artist" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "music_saved_albums_user_id_album_id_pk" PRIMARY KEY("user_id","album_id")
);
--> statement-breakpoint
ALTER TABLE "music_saved_albums" ADD CONSTRAINT "music_saved_albums_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "music_saved_albums_user_time_idx" ON "music_saved_albums" USING btree ("user_id","created_at");