ALTER TABLE entities ADD COLUMN song_identity text GENERATED ALWAYS AS (
    CASE WHEN kind='song' THEN
        CASE WHEN source='youtube' THEN 'ytmusic' ELSE source END
        || ':song:' || provider_id
    END
) STORED;
CREATE INDEX entities_song_identity ON entities(song_identity) WHERE song_identity IS NOT NULL;
CREATE TABLE canonical_songs (
    identity text PRIMARY KEY,
    canonical_id text NOT NULL
);
CREATE INDEX canonical_songs_group ON canonical_songs(canonical_id);
INSERT INTO catalog_schema(version) VALUES (12);
