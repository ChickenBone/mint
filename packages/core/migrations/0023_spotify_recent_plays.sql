CREATE TABLE spotify_recent_plays (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES spotify_accounts(user_id) ON DELETE CASCADE,
  position integer NOT NULL CHECK (position >= 0), played_at timestamptz NOT NULL,
  provider_id text, provider_uri text, title text NOT NULL, artists jsonb NOT NULL, album text,
  duration_ms integer, isrc text, status text NOT NULL CHECK (status IN ('matched','missing','unavailable','ambiguous')),
  reason text NOT NULL, track_id uuid REFERENCES tracks(id) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX spotify_recent_plays_order_idx ON spotify_recent_plays(user_id, position);
--> statement-breakpoint
CREATE INDEX spotify_recent_plays_track_idx ON spotify_recent_plays(track_id);
