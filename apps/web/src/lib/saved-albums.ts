import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { getDb, schema } from "@mint/core/db";
import { musicSavedAlbums } from "@mint/core/music-db";
import { MusicError } from "@mint/core/music";
import { PLAYABLE } from "@mint/core/playback";
import { albumIdentity, catalogCollectionRecordings, requestRecording, type CatalogCollectionResponse } from "./music-requests";

export interface SavedAlbumView { id: string; title: string; artist: string; artworkUrl: string | null; savedAt: string }
export interface AlbumImportResult {
  /** Songs newly queued for import, songs already importing, songs that could not be requested. */
  queued: number; importing: number; failed: number;
  /** The catalog is still completing the tracklist; songs it lists later are queued by `followSavedAlbum`. */
  hydrating: boolean;
}
export interface AlbumImportDeps {
  collection: (userId: string, id: string, options: { hydrateWaitMs: number }) => Promise<CatalogCollectionResponse>;
  request: (userId: string, token: string) => Promise<{ trackId: string; needsQueue: boolean }>;
  enqueue: (trackId: string, userId: string) => Promise<void>;
}
const defaults: AlbumImportDeps = {
  collection: (userId, id, options) => catalogCollectionRecordings(userId, id, options),
  request: (userId, token) => requestRecording(userId, token),
  enqueue: async (trackId, userId) => (await import("./queues")).enqueueRequested(trackId, userId),
};

/** Requests every catalog song on the album that is not playable yet. Liking is separate: no song is liked. */
export async function importAlbumSongs(userId: string, albumId: string, deps: AlbumImportDeps = defaults,
  options: { hydrateWaitMs?: number; onlyNew?: boolean } = {}): Promise<AlbumImportResult> {
  const found = await deps.collection(userId, albumId, { hydrateWaitMs: options.hydrateWaitMs ?? 8_000 });
  const result: AlbumImportResult = { queued: 0, importing: 0, failed: 0, hydrating: found.completeness?.status === "hydrating" };
  for (const item of [...found.items, ...found.songs]) {
    // Saving retries failed songs; reopening a saved album only adds songs the catalog listed since.
    if (item.existing?.playable || (options.onlyNew && item.existing)) continue;
    try {
      const requested = await deps.request(userId, item.token);
      if (requested.needsQueue) { await deps.enqueue(requested.trackId, userId); result.queued++; }
      else result.importing++;
    } catch (error) {
      // One song's conflicting library metadata must not stop the rest of the album.
      if (!(error instanceof MusicError)) console.error("Album song request failed", error instanceof Error ? error.message : "Unknown failure");
      result.failed++;
    }
  }
  return result;
}

export async function saveAlbum(userId: string, albumId: string, deps?: AlbumImportDeps) {
  const { artist, album } = albumIdentity(albumId);
  await getDb().insert(musicSavedAlbums).values({ userId, albumId, title: album, artist }).onConflictDoNothing();
  return importAlbumSongs(userId, albumId, deps);
}

export interface FollowOptions { intervalMs?: number; attempts?: number; sleep?: (ms: number) => Promise<void>; saved?: () => Promise<boolean> }
const following = new Set<string>();

/**
 * Keeps queueing a saved album's songs while the catalog completes its tracklist, so every song is queued
 * without the listener reopening the album. Stops when the tracklist is complete, the album is unsaved or
 * after about ten minutes; opening the album later resumes it, e.g. after a server restart.
 */
export async function followSavedAlbum(userId: string, albumId: string, deps: AlbumImportDeps = defaults, options: FollowOptions = {}) {
  const key = `${userId}\0${albumId}`;
  if (following.has(key)) return;
  following.add(key);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const saved = options.saved ?? (() => isAlbumSaved(userId, albumId));
  try {
    for (let attempt = 0; attempt < (options.attempts ?? 30); attempt++) {
      await sleep(options.intervalMs ?? 20_000);
      if (!(await saved())) return;
      if (!(await importAlbumSongs(userId, albumId, deps, { onlyNew: true })).hydrating) return;
    }
  } finally {
    following.delete(key);
  }
}

/** A saved album's page view queues songs the catalog listed after the album was saved. */
export async function importNewSavedAlbumSongs(userId: string, albumId: string, found: CatalogCollectionResponse) {
  const hydrating = found.completeness?.status === "hydrating";
  if (!albumId.startsWith("al_") || (!hydrating && !found.items.concat(found.songs).some((item) => !item.existing))) return;
  if (!(await isAlbumSaved(userId, albumId))) return;
  await importAlbumSongs(userId, albumId, { ...defaults, collection: async () => found }, { onlyNew: true });
  if (hydrating) await followSavedAlbum(userId, albumId);
}

export async function unsaveAlbum(userId: string, albumId: string) {
  await getDb().delete(musicSavedAlbums).where(and(eq(musicSavedAlbums.userId, userId), eq(musicSavedAlbums.albumId, albumId)));
}

export async function isAlbumSaved(userId: string, albumId: string) {
  const [row] = await getDb().select({ id: musicSavedAlbums.albumId }).from(musicSavedAlbums)
    .where(and(eq(musicSavedAlbums.userId, userId), eq(musicSavedAlbums.albumId, albumId))).limit(1);
  return !!row;
}

export async function listSavedAlbums(userId: string): Promise<SavedAlbumView[]> {
  const db = getDb();
  const rows = await db.select().from(musicSavedAlbums).where(eq(musicSavedAlbums.userId, userId))
    .orderBy(desc(musicSavedAlbums.createdAt)).limit(500);
  if (!rows.length) return [];
  // Artwork comes from any imported song on the album, so a newly saved album gains a cover as songs arrive.
  const art = await db.selectDistinctOn([schema.tracks.artist, schema.tracks.album], {
    artist: schema.tracks.artist, album: schema.tracks.album, artworkUrl: schema.tracks.artworkUrl,
  }).from(schema.tracks).where(and(inArray(schema.tracks.artist, [...new Set(rows.map((row) => row.artist))]),
    inArray(schema.tracks.album, [...new Set(rows.map((row) => row.title))]), sql`${schema.tracks.artworkUrl} is not null`))
    .orderBy(schema.tracks.artist, schema.tracks.album, sql`case when ${PLAYABLE} then 0 else 1 end`);
  const covers = new Map(art.map((row) => [JSON.stringify([row.artist, row.album]), row.artworkUrl]));
  return rows.map((row) => ({ id: row.albumId, title: row.title, artist: row.artist,
    artworkUrl: covers.get(JSON.stringify([row.artist, row.title])) ?? null, savedAt: row.createdAt.toISOString() }));
}
