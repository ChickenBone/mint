import { and, asc, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import type { Db } from "@mint/core/db";
import { schema } from "@mint/core/db";
import { PLAYABLE } from "@mint/core/playback";
import { musicExclusions, musicHistory, musicLikes } from "@mint/core/music-db";
import { similarAnalyzedTracks } from "@mint/core/analysis-db";
import { MusicError } from "@mint/core/music";
import { spotifyRecentSeedArtists } from "@mint/core/spotify-store";

type Candidate = typeof schema.tracks.$inferSelect;
export function rankLibraryCandidates(input: { userId: string; day: string; candidates: Candidate[]; artists: Set<string>; albums: Set<string>;
  recentArtists: Set<string>; counts: Map<string, number>; picked: boolean }) {
  const { userId, day, candidates, artists, albums, recentArtists, counts, picked } = input;
  const hash = (id: string) => { let n = 0; for (const c of `${day}${userId}${id}`) n = (Math.imul(n, 31) + c.charCodeAt(0)) | 0; return n >>> 0; };
  return candidates.map((track) => {
    const sameArtist = artists.has(track.artist), sameAlbum = albums.has(`${track.artist}\0${track.album}`);
    const recent = !sameArtist && recentArtists.has(track.artist);
    const unheard = !counts.has(track.id);
    return { track, score: (sameArtist ? 4 : recent ? 3 : 0) + (sameAlbum ? 2 : 0) + (unheard ? 1 : 0),
      reason: sameAlbum ? `From the same album by ${track.artist}` : sameArtist ? `More ${track.artist}, based on ${picked ? "your picks" : "what you like"}`
        : recent ? `More ${track.artist}, based on your recent Spotify listening`
        : unheard ? "Something you haven’t played yet" : "From elsewhere in your library" };
  }).sort((a, b) => b.score - a.score || hash(a.track.id) - hash(b.track.id));
}

export type DiscoveryMode = "for-you" | "recent" | "rediscover" | "radio" | "sonic";
export async function discoverMusic(db: Db, userId: string, mode: DiscoveryMode, seeds: string[] = [], limit = 50) {
  const excluded = db.select({ id: musicExclusions.trackId }).from(musicExclusions).where(eq(musicExclusions.userId, userId));
  const t = schema.tracks;
  const conditions = and(PLAYABLE, notInArray(t.id, excluded));
  if (mode === "sonic") {
    if (!seeds.length) throw new MusicError("Choose one or more songs first.");
    const matches = await similarAnalyzedTracks(db, seeds, limit * 3);
    if (!matches.length) return { items: [], explanation: "Sonic matches aren’t ready for these songs yet. Try different songs or check back later." };
    const rows = await db.select().from(t).where(and(conditions, inArray(t.id, matches.map((m) => m.trackId))));
    const byId = new Map(rows.map((row) => [row.id, row]));
    return { items: matches.flatMap((m) => byId.has(m.trackId) ? [{ track: byId.get(m.trackId)!, reason: m.reason }] : []).slice(0, limit),
      explanation: "Songs that sound like your picks." };
  }
  if (mode === "recent") {
    const rows = await db.select().from(t).where(conditions).orderBy(desc(t.createdAt), asc(t.id)).limit(limit);
    return { items: rows.map((track) => ({ track, reason: "Recently added" })), explanation: "The newest songs in your library." };
  }
  if (mode === "rediscover") {
    const old = await db.select({ id: musicHistory.trackId, last: sql<Date>`max(${musicHistory.createdAt})` })
      .from(musicHistory).innerJoin(t, eq(t.id, musicHistory.trackId))
      .where(and(eq(musicHistory.userId, userId), conditions))
      .groupBy(musicHistory.trackId).having(sql`max(${musicHistory.createdAt}) < now() - interval '7 days'`)
      .orderBy(asc(sql`max(${musicHistory.createdAt})`), asc(musicHistory.trackId)).limit(limit);
    if (!old.length) return { items: [], explanation: "Songs you haven’t played in a while will show up here." };
    const rows = await db.select().from(t).where(and(conditions, inArray(t.id, old.map((p) => p.id))));
    const byId = new Map(rows.map((r) => [r.id, r]));
    return { items: old.flatMap((p) => byId.has(p.id) ? [{ track: byId.get(p.id)!, reason: `Last played ${new Date(p.last).toISOString().slice(0, 10)}` }] : []).slice(0, limit),
      explanation: "Music you played before, ordered by how long it has been away." };
  }
  const plays = await db.select({ id: musicHistory.trackId, count: sql<number>`count(*)::int`, last: sql<Date>`max(${musicHistory.createdAt})` })
    .from(musicHistory).where(and(eq(musicHistory.userId, userId), notInArray(musicHistory.trackId, excluded)))
    .groupBy(musicHistory.trackId).orderBy(desc(sql`max(${musicHistory.createdAt})`)).limit(2000);
  const liked = await db.select({ id: musicLikes.trackId }).from(musicLikes).where(and(eq(musicLikes.userId, userId), notInArray(musicLikes.trackId, excluded))).orderBy(desc(musicLikes.createdAt)).limit(100);
  const seedIds = seeds.length ? seeds : [...new Set([...liked.map((r) => r.id), ...plays.slice(0, 30).map((r) => r.id)])].slice(0, 100);
  // Explicit picks win; otherwise this user's own recent Spotify plays also seed artist matches (bounded, user-scoped).
  const recentArtists = new Set(seeds.length ? [] : await spotifyRecentSeedArtists(db, userId, 25));
  if (mode === "radio" && !seedIds.length && !recentArtists.size) throw new MusicError("Choose a song, artist or several seeds to start a radio.");
  const seedTracks = seedIds.length ? await db.select().from(t).where(and(conditions, inArray(t.id, seedIds))) : [];
  const artists = new Set(seedTracks.map((r) => r.artist)), albums = new Set(seedTracks.filter((r) => r.album).map((r) => `${r.artist}\0${r.album}`));
  const lookup = [...new Set([...artists, ...recentArtists])];
  // Query related metadata first rather than loading an arbitrary recent slice of a large library.
  const related = lookup.length ? await db.select().from(t).where(and(conditions, inArray(t.artist, lookup), ...(seedIds.length ? [notInArray(t.id, seedIds)] : []))).orderBy(asc(t.id)).limit(2000) : [];
  const fallback = await db.select().from(t).where(and(conditions, ...(seedIds.length ? [notInArray(t.id, seedIds)] : [])))
    .orderBy(desc(t.createdAt), asc(t.id)).limit(500);
  const rows = rankLibraryCandidates({ userId, day: new Date().toISOString().slice(0, 10), picked: seeds.length > 0, artists, albums, recentArtists,
    counts: new Map(plays.map((p) => [p.id, p.count])), candidates: [...new Map([...related, ...fallback].map((r) => [r.id, r])).values()] });
  return { items: rows.slice(0, limit), explanation: seedTracks.length || recentArtists.size
    ? "A daily mix of artists and albums you like, plus a few songs you haven’t played."
    : "Like songs and keep listening to make this mix yours." };
}
