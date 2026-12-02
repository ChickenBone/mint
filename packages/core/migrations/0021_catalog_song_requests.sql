ALTER TABLE "tracks" ADD COLUMN "catalog_song_key" text;--> statement-breakpoint
CREATE UNIQUE INDEX "tracks_catalog_song_idx" ON "tracks" USING btree ("catalog_song_key");