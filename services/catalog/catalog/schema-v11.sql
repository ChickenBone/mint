CREATE TABLE IF NOT EXISTS album_tracks (
    album_key text NOT NULL,
    song_key text NOT NULL,
    disc integer CHECK (disc BETWEEN 1 AND 100),
    position integer NOT NULL CHECK (position BETWEEN 1 AND 10000),
    observed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (album_key, song_key)
);
CREATE INDEX IF NOT EXISTS album_tracks_song ON album_tracks (song_key);
CREATE TABLE IF NOT EXISTS album_tracklists (
    album_key text PRIMARY KEY,
    expected integer CHECK (expected BETWEEN 0 AND 10000),
    observed_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO catalog_schema(version) VALUES (11);
