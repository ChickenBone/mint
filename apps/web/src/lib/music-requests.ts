import { z } from "zod";
import { signToken, verifyToken } from "@mint/core/crypto";
import { getDb, schema } from "@mint/core/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { MusicError } from "@mint/core/music";
import { PLAYABLE, UUID as MBID } from "@mint/core/playback";
import type { Stage } from "@mint/core/stages";
import { audioSourceRejection, sameRecordingVersion, sourceSelectionMessage } from "@mint/core/matching";
import { youtubeScrapingAuthorized } from "@mint/core/youtube-scrape";
import { hydrateCatalogAlbums, lookupCatalogEntity, searchCatalog, type CatalogAlbumTracklist, type CatalogEntity, type CatalogItem, type CatalogRequestOptions, type CatalogSearch } from "@mint/core/catalog-client";
import { albumPlayerId, artistPlayerId } from "./player-protocol";
import type { CatalogVideo } from "./request-match";

const recording = z.object({
  id: z.uuid(), title: z.string().trim().min(1).max(1000), artist: z.string().trim().min(1).max(1000),
  album: z.string().max(1000).nullable(), durationSec: z.number().int().positive().nullable(),
  isrcs: z.array(z.string().max(100)).max(100).optional(),
});
export type RequestRecording = z.infer<typeof recording>;
/** External metadata and request authorization, not a player item or library ownership. */
export type RecordingSearchItem = RequestRecording & {
  token: string;
  existing: {
    id: string; recordingId: string | null; stage: Stage;
    error: string | null; detail: string | null; playable: boolean;
  } | null;
};
export interface CatalogArtist { id: string; name: string }
export interface CatalogCoverage {
  status: "ok" | "lexical-only" | "unavailable" | "not_configured"; mode: "hybrid" | "lexical" | null;
  relevance: "matched" | "related-only" | "empty"; hasMore: boolean; retryAfterSeconds: number | null;
}
export interface CatalogResultRow {
  key: string; source: string; kind: "song"; title: string; artist: string; album: string | null; genres: string[];
  popularity: { score: number; basis: "catalog-derived"; observedAt: string | null } | null;
  updatedAt: string | null; matched: boolean; recording: RecordingSearchItem;
}
/** `items` stays for older clients; `results` adds catalog provenance and `artists` are openable artist pages. */
export interface RecordingSearchResponse {
  items: RecordingSearchItem[]; results: CatalogResultRow[]; catalog: CatalogCoverage; artists: CatalogArtist[];
  songs: CatalogSearchSong[]; albums: CatalogCollectionAlbum[];
}
export interface CatalogCollectionAlbum {
  id: string; title: string; artist: string;
  /** Canonical MusicBrainz release-group ID, never inferred from the album name. */
  verifiedReleaseGroupId?: string;
}
export interface CatalogSearchSong extends RecordingSearchItem { key: string; source: string }
const catalogSongRecording = recording.omit({ id: true }).extend({
  key: z.string().min(1).max(150).regex(/^[^\s/?#]+$/),
});

export function readRequestCatalogSong(userId: string, token: string) {
  const raw = verifyToken<{ userId: string; song: unknown }>("catalog-song-request", token);
  if (!raw || raw.userId !== userId) throw new MusicError("This search result expired. Search for the song again.", 400);
  return catalogSongRecording.parse(raw.song);
}
/** `albums` are catalog albums without an explicitly identified playable library copy; `songs` are catalog songs
 * without a MusicBrainz recording, requested by catalog key like search results. Album pages also report how complete
 * the catalog listing is and `order`, the item and song IDs in source track order. */
export interface CatalogCollectionResponse {
  items: RecordingSearchItem[]; songs: CatalogSearchSong[]; albums: CatalogCollectionAlbum[]; catalog: CatalogCoverage;
  completeness?: CatalogAlbumCompleteness | null; order?: string[];
}
export interface CatalogAlbumCompleteness {
  status: "complete" | "hydrating" | "partial" | "empty"; expected: number | null; observed: number;
}
interface RecordingSearchOptions { signal?: AbortSignal; catalog?: CatalogRequestOptions }
const normalize = (value: string) => value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const sameRecordingMetadata = (track: { title: string; artist: string; durationSec: number | null }, item: Pick<RequestRecording, "title" | "artist" | "durationSec">) =>
  normalize(track.title) === normalize(item.title) && normalize(track.artist) === normalize(item.artist) &&
  (!track.durationSec || !item.durationSec || Math.abs(track.durationSec - item.durationSec) <= 2.5);
export function youtubeSource(value?: string) {
  if (!value?.trim()) return null;
  let url: URL;
  try { url = new URL(value); } catch { throw new MusicError("Use a full YouTube video URL."); }
  if (url.protocol !== "https:" || url.port || url.username || url.password) throw new MusicError("Use a normal HTTPS YouTube video URL.");
  const id = url.hostname === "youtu.be" ? url.pathname.slice(1) : ["youtube.com", "www.youtube.com", "music.youtube.com"].includes(url.hostname) && url.pathname === "/watch" ? url.searchParams.get("v") : null;
  if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id)) throw new MusicError("Use a YouTube video link, not a playlist or channel.");
  return id;
}
async function withRequestState(userId: string, items: RequestRecording[], options: RecordingSearchOptions): Promise<RecordingSearchItem[]> {
  options.signal?.throwIfAborted();
  const existing = items.length ? await getDb().select({
    id: schema.tracks.id, recordingId: schema.tracks.mbRecordingId, stage: schema.tracks.stage,
    error: schema.tracks.error, detail: schema.tracks.detail, playable: sql<boolean>`(${PLAYABLE}) is true`,
    title: schema.tracks.title, artist: schema.tracks.artist, durationSec: schema.tracks.durationSec,
  }).from(schema.tracks).where(inArray(schema.tracks.mbRecordingId, items.map((item) => item.id))).limit(210) : [];
  options.signal?.throwIfAborted();
  return items.map((item) => {
    const matches = existing.filter((track) => track.recordingId === item.id && sameRecordingMetadata(track, item));
    const track = matches.find((entry) => entry.playable) ?? matches.find((entry) => entry.stage !== "failed") ?? matches[0];
    return { ...item, existing: track ? { id: track.id, recordingId: track.recordingId, stage: track.stage,
      error: track.error, detail: track.detail, playable: track.playable } : null,
      token: signToken("music-request", { userId, recording: item }, 15 * 60_000) };
  });
}
/** Recording metadata search is catalog-only; a catalog outage is not an empty result or upstream fallback. */
export async function searchRecordings(userId: string, query: string, options: RecordingSearchOptions = {}): Promise<RecordingSearchItem[]> {
  const items = await catalogRecordingMetadata(query, options);
  if (items === null) throw new MusicError("The search catalog is unavailable or not configured. Try again.", 503);
  return withRequestState(userId, items, options);
}
export function readRequestRecording(userId: string, token: string) {
  const raw = verifyToken<{ userId: string; recording: unknown }>("music-request", token);
  if (!raw || raw.userId !== userId) throw new MusicError("This search result expired. Search for the song again.", 400);
  return recording.parse(raw.recording);
}
export async function requestRecording(userId: string, token: string, source?: string, existingTrackId?: string,
  sourceReaderOrSearchRequestId?: ((userId: string, videoId: string) => Promise<CatalogVideo | null>) | string,
  sourceReaderOverride?: (userId: string, videoId: string) => Promise<CatalogVideo | null>) {
  const sourceReader = typeof sourceReaderOrSearchRequestId === "function" ? sourceReaderOrSearchRequestId :
    typeof sourceReaderOverride === "function" ? sourceReaderOverride :
    async (userId: string, videoId: string) => (await import("./youtube-search")).linkedYouTubeVideo(userId, videoId);
  if (verifyToken("catalog-song-request", token)) {
    return requestCatalogSong(userId, token, source, sourceReader);
  }
  const item = readRequestRecording(userId, token), videoId = youtubeSource(source);
  if (videoId) {
    const video = await sourceReader(userId, videoId);
    if (!video) throw new MusicError(youtubeScrapingAuthorized()
      ? "Pinned source metadata is unavailable. Choose an available audio URL."
      : "Pinned source metadata is unavailable. Link YouTube and choose an available audio URL.", 409);
    if (audioSourceRejection(item, video, "member")) throw new MusicError(`Pinned source rejected. ${sourceSelectionMessage(item, [video], "member")} No substitute was selected.`, 409);
  }
  return getDb().transaction(async (tx) => {
    if (videoId) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`video:${videoId}`}, 783))`);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${item.id}, 783))`);
    const candidates = await tx.select().from(schema.tracks).where(eq(schema.tracks.mbRecordingId, item.id)).orderBy(sql`case when ${schema.tracks.stage} in ('ready','analyzing') then 0 else 1 end`).limit(21).for("update");
    if (candidates.length > 1) throw new MusicError("Multiple library editions share this recording. Open Library and choose the exact edition; no new acquisition was started.", 409);
    let track = candidates[0];
    if (track && !sameRecordingMetadata(track, item)) throw new MusicError("The indexed recording has conflicting version or duration metadata. Check this edition in Library before requesting it.", 409);
    if (videoId && !track?.youtubeVideoId) {
      const [existing] = await tx.select().from(schema.tracks).where(eq(schema.tracks.youtubeVideoId, videoId)).limit(1).for("update");
      if (existing && existing.id !== track?.id) {
        if (existing.mbRecordingId && existing.mbRecordingId !== item.id ||
            !sameRecordingMetadata(existing, item)) {
          throw new MusicError("That video belongs to a different recording in Mint. Choose another video or request without a video link.");
        }
        if (track) throw new MusicError("This video is already used by another library entry. Request without a video link.");
        track = existing;
      }
    }

    if (track && existingTrackId && track.id !== existingTrackId) {
      await tx.delete(schema.tracks).where(and(eq(schema.tracks.id, existingTrackId), sql`${schema.tracks.filePath} is null`));
    }
    if (!track && existingTrackId) {
      const [placeholder] = await tx.select().from(schema.tracks).where(eq(schema.tracks.id, existingTrackId)).limit(1).for("update");
      if (placeholder && !placeholder.filePath && !["ready", "analyzing"].includes(placeholder.stage)) track = placeholder;
    }
    if (!track) [track] = await tx.insert(schema.tracks).values({ title: item.title, artist: item.artist, album: item.album,
      durationSec: item.durationSec, mbRecordingId: item.id, youtubeVideoId: videoId, detail: "Requested from search" }).returning();
    else if (existingTrackId && track.id === existingTrackId) {
      [track] = await tx.update(schema.tracks).set({
        title: item.title, artist: item.artist, album: item.album, durationSec: item.durationSec,
        mbRecordingId: item.id, youtubeVideoId: videoId ?? track.youtubeVideoId, stage: "queued", progress: 0, error: null, detail: "Matched. Queued for download.",
      }).where(eq(schema.tracks.id, track.id)).returning();
    }
    else if (!track.youtubeVideoId && videoId && !["ready", "analyzing"].includes(track.stage)) {
      [track] = await tx.update(schema.tracks).set({ youtubeVideoId: videoId }).where(eq(schema.tracks.id, track.id)).returning();
    }
    if (!track) throw new Error("The requested song was not stored.");
    if (track.stage === "failed") {
      [track] = await tx.update(schema.tracks).set({ stage: "queued", progress: 0, error: null, detail: "Requested again from search" }).where(eq(schema.tracks.id, track.id)).returning();
    }
    if (!track) throw new Error("The requested song could not be updated.");
    await tx.insert(schema.userTracks).values({ userId, trackId: track.id, origin: "request" }).onConflictDoNothing();
    return { trackId: track.id, stage: track.stage, needsQueue: track.stage === "queued" };
  });
}

async function requestCatalogSong(userId: string, token: string, source: string | undefined,
  sourceReader: (userId: string, videoId: string) => Promise<CatalogVideo | null>) {
  const item = readRequestCatalogSong(userId, token), videoId = youtubeSource(source);
  if (videoId) {
    const video = await sourceReader(userId, videoId);
    if (!video || audioSourceRejection(item, video, "member")) {
      throw new MusicError("Pinned source metadata is unavailable or does not identify safe audio for this song. No substitute was selected.", 409);
    }
  }
  return getDb().transaction(async (tx) => {
    if (videoId) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`video:${videoId}`}, 783))`);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`catalog:${item.key}`}, 783))`);
    const [existing] = await tx.select().from(schema.tracks).where(eq(schema.tracks.catalogSongKey, item.key)).limit(1).for("update");
    let track = existing;
    if (track && (!sameRecordingMetadata(track, item) || (track.album && item.album && normalize(track.album) !== normalize(item.album)))) {
      throw new MusicError("This song's catalog metadata changed. Review its recording before retrying.", 409);
    }
    if (videoId) {
      const [owner] = await tx.select({ id: schema.tracks.id }).from(schema.tracks).where(eq(schema.tracks.youtubeVideoId, videoId)).limit(1);
      if (owner && owner.id !== track?.id) throw new MusicError("That video is already used by another library entry. Choose its existing song.", 409);
      if (track?.youtubeVideoId && track.youtubeVideoId !== videoId) throw new MusicError("This song already has a pinned source. Review it before changing the source.", 409);
      if (track && !track.youtubeVideoId && !["queued", "failed"].includes(track.stage)) {
        throw new MusicError("This import is already running. Wait for it before choosing a source; no substitute was selected.", 409);
      }
    }
    if (!track) [track] = await tx.insert(schema.tracks).values({
      catalogSongKey: item.key, title: item.title, artist: item.artist, album: item.album,
      durationSec: item.durationSec, youtubeVideoId: videoId, detail: "Requested from search",
    }).returning();
    else if (track.stage === "failed") [track] = await tx.update(schema.tracks).set({
      stage: "queued", progress: 0, error: null, detail: "Requested again from search", youtubeVideoId: videoId ?? track.youtubeVideoId,
    }).where(eq(schema.tracks.id, track.id)).returning();
    else if (videoId && !track.youtubeVideoId && track.stage === "queued") [track] = await tx.update(schema.tracks).set({
      youtubeVideoId: videoId,
    }).where(eq(schema.tracks.id, track.id)).returning();
    if (!track) throw new Error("The requested song was not stored.");
    await tx.insert(schema.userTracks).values({ userId, trackId: track.id, origin: "request" }).onConflictDoNothing();
    return { trackId: track.id, stage: track.stage, needsQueue: track.stage === "queued" };
  });
}

/** Requestable recordings from the metadata catalog, or null when it cannot answer. */
export async function catalogRecordingMetadata(query: string, options: RecordingSearchOptions = {}): Promise<RequestRecording[] | null> {
  return (await catalogRecordingGroups(query, options))?.map((group) => group[0]!) ?? null;
}

export interface RecordingVersionCandidate {
  item: RequestRecording;
  artistKeys: string[];
  albums: CatalogAlbumCandidate[];
}
interface CatalogAlbumCandidate { key: string; source: string; title: string; artist: string; verifiedReleaseGroupId?: string }
// Listener-facing albums and tracklists come from streaming services, which list what can actually be played, in
// order, in one request. MusicBrainz stays background enrichment: it lists bootlegs and mixtapes and its tracklists
// take several rate-limited lookups, so its albums are shown only when no streaming listing exists.
const STREAMING_SOURCES = ["deezer", "ytmusic"];
const streamingRank = (source: string) => { const rank = STREAMING_SOURCES.indexOf(source); return rank < 0 ? Infinity : rank; };
const isStreaming = (source: string) => STREAMING_SOURCES.includes(source);
function catalogAlbum(entity: CatalogEntity): CatalogAlbumCandidate {
  const verifiedReleaseGroupId = entity.source === "musicbrainz" && entity.kind === "album" && MBID.test(entity.providerId)
    ? entity.providerId.toLowerCase() : undefined;
  return { key: entity.key, source: entity.source, title: entity.title, artist: entity.artist,
    ...(verifiedReleaseGroupId ? { verifiedReleaseGroupId } : {}) };
}
const CREDIT = /\s*[([](?:feat\.?|ft\.?|featuring|with)\s[^)\]]*[)\]]/giu;
const baseTitle = (title: string) => normalize(title.replace(CREDIT, ""));
const contains = (outer: string, inner: string) => !!inner && ` ${outer} `.includes(` ${inner} `);
function ownAlbums(candidate: RecordingVersionCandidate) {
  const artist = normalize(candidate.item.artist);
  const primary = normalize(candidate.item.artist.split(/\s+(?:feat\.?|ft\.?|featuring|with|&|x)\s+|,/iu)[0] ?? "");
  return candidate.albums.filter((album) => {
    const owner = normalize(album.artist);
    return owner !== "various artists" && (contains(artist, owner) || contains(owner, primary));
  });
}

/**
 * Group compatible cuts only with release-graph evidence, or matching duration and an identified artist when
 * album evidence is incomplete. Distinct recording IDs need matching durations; conflicting versions, lengths
 * and album editions must never be joined, even through an incomplete row.
 */
export function groupRecordingVersions(candidates: RecordingVersionCandidate[]): RequestRecording[][] {
  const byKey = new Map<string, number[]>();
  candidates.forEach((candidate, index) => {
    const artist = candidate.artistKeys.length ? ["keys", [...new Set(candidate.artistKeys)].sort()] :
      ["name", normalize(candidate.item.artist)];
    const key = JSON.stringify([artist, baseTitle(candidate.item.title)]);
    byKey.set(key, [...byKey.get(key) ?? [], index]);
  });
  const own = candidates.map(ownAlbums);
  const lengthsAgree = (a: number, b: number) => {
    const x = candidates[a]!.item.durationSec, y = candidates[b]!.item.durationSec;
    return !!x && !!y && Math.abs(x - y) <= 2.5;
  };
  const compatible = (a: number, b: number) => {
    const x = candidates[a]!.item, y = candidates[b]!.item;
    if (normalize(x.title) !== normalize(y.title) || normalize(x.artist) !== normalize(y.artist) ||
      !sameRecordingVersion(x.title, y.title) || (x.durationSec && y.durationSec && !lengthsAgree(a, b))) return false;
    if (x.id === y.id) return true;
    return lengthsAgree(a, b) && (!x.album || !y.album || normalize(x.album) === normalize(y.album)) &&
      (!own[a]!.length || !own[b]!.length ||
        own[a]!.some((album) => own[b]!.some((other) => other.key === album.key)));
  };
  const sameSong = (a: number, b: number) => {
    const x = candidates[a]!, y = candidates[b]!;
    if (x.item.id === y.item.id) return true;
    const bothOwn = own[a]!.length > 0 && own[b]!.length > 0;
    const left = bothOwn ? own[a]! : x.albums, right = bothOwn ? own[b]! : y.albums;
    if (left.some((album) => right.some((other) => other.key === album.key))) return true;
    return !bothOwn && (!x.albums.length || !y.albums.length) && x.artistKeys.length > 0 && lengthsAgree(a, b);
  };
  const groups: number[][] = [];
  for (const members of byKey.values()) {
    const related: number[][] = [];
    for (const index of [...members.filter((member) => own[member]!.length), ...members.filter((member) => !own[member]!.length)]) {
      const target = related.find((group) => group.every((member) => compatible(member, index)) &&
        group.some((member) => sameSong(member, index)));
      if (target) target.push(index); else related.push([index]);
    }
    groups.push(...related);
  }
  const fullAlbums = (index: number) => own[index]!.filter((album) => normalize(album.title) !== baseTitle(candidates[index]!.item.title));
  const strength = (index: number) => [fullAlbums(index).length ? 2 : own[index]!.length ? 1 : 0, own[index]!.length,
    candidates[index]!.item.durationSec ? 1 : 0, -index];
  const better = (a: number, b: number) => {
    const x = strength(a), y = strength(b);
    const difference = x.findIndex((value, position) => value !== y[position]);
    return difference < 0 ? 0 : y[difference]! - x[difference]!;
  };
  return groups.sort((a, b) => Math.min(...a) - Math.min(...b)).map((group) => group.sort(better).map((index) => {
    const candidate = candidates[index]!;
    const album = fullAlbums(index)[0] ?? own[index]![0];
    return { ...candidate.item, album: candidate.item.album || album?.title || null };
  }));
}

/** Catalog recordings grouped into songs, each group ordered from the canonical version to its alternatives. */
export async function catalogRecordingGroups(query: string, options: CatalogGroupOptions = {}): Promise<RequestRecording[][] | null> {
  return (await catalogRecordingSearch(query, options)).groups;
}

interface CatalogGroupOptions extends RecordingSearchOptions {
  /** Catalog rows to request (the service caps this at 50) and identified songs to look up. */
  searchLimit?: number; songLimit?: number; groupLimit?: number;
  accept?: (item: CatalogItem) => boolean;
  keep?: (candidate: RecordingVersionCandidate) => boolean;
  /** Collects the artist's own full albums (not singles) linked to kept songs, keyed by catalog album key. */
  albums?: Map<string, CatalogAlbumCandidate>;
  /** How long an album page waits for P0 hydration before answering with what is known. */
  hydrateWaitMs?: number;
}

async function catalogRecordingSearch(query: string, options: CatalogGroupOptions = {}): Promise<{ found: CatalogSearch; groups: RequestRecording[][] | null }> {
  const catalog = { ...options.catalog, signal: options.signal };
  const found = await searchCatalog(query, { ...catalog, kind: "song", limit: options.searchLimit ?? 30, timeoutMs: catalog.timeoutMs ?? 5_000 });
  if (found.status !== "ok" && found.status !== "lexical-only") return { found, groups: null };
  return { found, groups: await catalogGroups(found.items, options) };
}

async function catalogGroups(items: CatalogItem[], options: CatalogGroupOptions): Promise<RequestRecording[][]> {
  const catalog = { ...options.catalog, signal: options.signal };
  const seen = new Set<string>();
  const songs = items.filter((item) => item.musicBrainzRecordingId && item.artist && (options.accept?.(item) ?? true) &&
    !seen.has(item.musicBrainzRecordingId) && seen.add(item.musicBrainzRecordingId)).slice(0, options.songLimit ?? 20);
  const details = await Promise.all(songs.map(async (item) => {
    const detail = await lookupCatalogEntity(item.key, catalog).catch(() => null);
    return detail?.status === "ok" ? detail : null;
  }));
  const albumKeys = [...new Set(details.flatMap((detail) => detail?.albumKeys.slice(0, 8) ?? []))].slice(0, 60);
  const albums = new Map((await Promise.all(albumKeys.map(async (key) => {
    const detail = await lookupCatalogEntity(key, catalog).catch(() => null);
    return detail?.status === "ok" && detail.entity.kind === "album" && detail.entity.key === key
      ? [[key, catalogAlbum(detail.entity)] as const] : [];
  }))).flat());
  options.signal?.throwIfAborted();
  const candidates = songs.flatMap((item, index) => {
    const detail = details[index];
    const parsed = recording.safeParse({ id: item.musicBrainzRecordingId, title: item.title, artist: item.artist,
      album: item.album, durationSec: detail?.durationSec ?? null });
    return parsed.success ? [{ item: parsed.data, artistKeys: detail?.artistKeys ?? [],
      albums: (detail?.albumKeys ?? []).flatMap((key) => albums.get(key) ?? []) }] : [];
  }).filter((candidate) => options.keep?.(candidate) ?? true);
  if (options.albums) for (const candidate of candidates) for (const album of ownAlbums(candidate)) {
    if (normalize(album.title) !== baseTitle(candidate.item.title)) options.albums.set(album.key, album);
  }
  return groupRecordingVersions(candidates).slice(0, options.groupLimit ?? 10);
}

/** A version already in (or arriving in) the library outranks the canonical choice; a failed copy never does. */
function preferredVersion(group: RecordingSearchItem[]) {
  return group.find((item) => item.existing?.playable) ??
    group.find((item) => item.existing && item.existing.stage !== "failed") ??
    group.find((item) => item.existing?.stage !== "failed") ?? group[0]!;
}

/** Listener and request search use the metadata catalog; upstream providers are never queried as fallbacks. */
export async function searchCatalogRecordings(userId: string, query: string, options: RecordingSearchOptions = {}): Promise<RecordingSearchResponse> {
  const [{ found, groups }, artists, albums] = await Promise.all([
    catalogRecordingSearch(query, { ...options, groupLimit: 20 }), catalogArtists(query, options), catalogAlbums(query, options),
  ]);
  const coverage = catalogCoverage(found);
  if (groups?.length) {
    const flat = await withRequestState(userId, groups.flat(), options);
    let offset = 0;
    const items = groups.map((group) => preferredVersion(flat.slice(offset, offset += group.length)));
    const sources = found.status === "ok" || found.status === "lexical-only" ? found.items : [];
    return { items, artists, albums, songs: await catalogSearchSongs(userId, found, items), catalog: coverage,
      results: items.map((item) => catalogResult(item, sources)) };
  }
  return { items: [], results: [], artists, albums, songs: await catalogSearchSongs(userId, found, []), catalog: coverage };
}

async function catalogSearchSongs(userId: string, found: CatalogSearch, requestable: RecordingSearchItem[]): Promise<CatalogSearchSong[]> {
  if (found.status !== "ok" && found.status !== "lexical-only") return [];
  const identity = (title: string, artist: string, album: string | null) =>
    `${normalize(title)}\0${normalize(artist)}\0${normalize(album ?? "")}`;
  const seen = new Set(requestable.map((item) => identity(item.title, item.artist, item.album)));
  const songs: CatalogEntity[] = [];
  for (const item of found.items) {
    if (item.kind !== "song" || item.musicBrainzRecordingId) continue;
    const key = identity(item.title, item.artist, item.album);
    if (!item.title.trim() || !item.artist.trim() || seen.has(key)) continue;
    seen.add(key);
    songs.push(item);
    if (songs.length === 20) break;
  }
  return catalogSongItems(userId, songs);
}

/** Requestable rows for catalog songs without a MusicBrainz recording; the worker scores audio by metadata. */
async function catalogSongItems(userId: string, songs: CatalogEntity[]): Promise<CatalogSearchSong[]> {
  const existing = songs.length ? await getDb().select({
    id: schema.tracks.id, key: schema.tracks.catalogSongKey, recordingId: schema.tracks.mbRecordingId,
    stage: schema.tracks.stage, error: schema.tracks.error, detail: schema.tracks.detail,
    playable: sql<boolean>`(${PLAYABLE}) is true`,
  }).from(schema.tracks).where(inArray(schema.tracks.catalogSongKey, songs.map((song) => song.key))).limit(songs.length * 2) : [];
  return songs.map((item) => {
    const song = { key: item.key, title: item.title, artist: item.artist, album: item.album, durationSec: null };
    const track = existing.find((track) => track.key === item.key);
    return { ...song, id: item.key, source: item.source,
      token: signToken("catalog-song-request", { userId, song }, 15 * 60_000),
      existing: track ? { id: track.id, recordingId: track.recordingId, stage: track.stage,
        error: track.error, detail: track.detail, playable: track.playable } : null };
  });
}

function catalogCoverage(found: CatalogSearch): CatalogCoverage {
  if (found.status === "ok" || found.status === "lexical-only") {
    return { status: found.status, mode: found.mode, relevance: found.relevance, hasMore: found.hasMore, retryAfterSeconds: null };
  }
  const retry = found.status === "unavailable" && found.retryAfterSeconds ? Math.min(60, Math.max(1, Math.ceil(found.retryAfterSeconds))) : null;
  return { status: found.status, mode: null, relevance: "empty", hasMore: false, retryAfterSeconds: retry };
}

function catalogResult(item: RecordingSearchItem, sources: CatalogItem[]): CatalogResultRow {
  const source = sources.find((candidate) => candidate.musicBrainzRecordingId === item.id);
  return {
    key: (source?.key ?? `musicbrainz:global:song:${item.id}`).slice(0, 150), source: source?.source ?? "musicbrainz", kind: "song",
    title: item.title, artist: item.artist, album: item.album, genres: (source?.genres ?? []).slice(0, 50),
    popularity: source?.popularity && source.popularity > 0
      ? { score: source.popularity, basis: "catalog-derived", observedAt: source.observedAt } : null,
    updatedAt: source?.updatedAt ?? null, matched: source?.matched ?? true, recording: item,
  };
}

/** Catalog artists matching the typed words, so artists not yet in the library can still be opened. Never fails search. */
async function catalogArtists(query: string, options: CatalogGroupOptions): Promise<CatalogArtist[]> {
  try {
    const found = await searchCatalog(query, { ...options.catalog, signal: options.signal, kind: "artist", limit: 12,
      timeoutMs: options.catalog?.timeoutMs ?? 3_000 });
    if (found.status !== "ok" && found.status !== "lexical-only") return [];
    const seen = new Set<string>();
    return found.items.filter((item) => item.kind === "artist" && item.matched && item.title.trim() &&
      !seen.has(normalize(item.title)) && seen.add(normalize(item.title)))
      .slice(0, 8).map((item) => ({ id: artistPlayerId(item.title.trim()), name: item.title.trim() }));
  } catch (error) {
    options.signal?.throwIfAborted();
    void error;
    return [];
  }
}

async function catalogAlbums(query: string, options: CatalogGroupOptions): Promise<CatalogCollectionAlbum[]> {
  try {
    const found = await searchCatalog(query, { ...options.catalog, signal: options.signal, kind: "album", limit: 30,
      timeoutMs: options.catalog?.timeoutMs ?? 3_000 });
    if (found.status !== "ok" && found.status !== "lexical-only") return [];
    const seen = new Set<string>();
    return found.items.filter((item) => {
      if (item.kind !== "album" || !item.title.trim() || !item.artist.trim()) return false;
      const identity = `${normalize(item.title)}\0${normalize(item.artist)}`;
      if (seen.has(identity)) return false;
      seen.add(identity);
      return true;
    }).slice(0, 20).map((item) => {
      const album = catalogAlbum(item);
      return { id: albumPlayerId(album.artist, album.title), title: album.title, artist: album.artist,
        ...(album.verifiedReleaseGroupId ? { verifiedReleaseGroupId: album.verifiedReleaseGroupId } : {}) };
    });
  } catch (error) {
    options.signal?.throwIfAborted();
    void error;
    return [];
  }
}

function decodeCollection(id: string): { artist: string; album: string | null } {
  try {
    if (id.startsWith("ar_")) {
      const artist = Buffer.from(id.slice(3), "base64url").toString("utf8");
      if (artist.trim() && artistPlayerId(artist) === id) return { artist, album: null };
    } else if (id.startsWith("al_")) {
      const data: unknown = JSON.parse(Buffer.from(id.slice(3), "base64url").toString("utf8"));
      if (Array.isArray(data) && data.length === 2 && typeof data[0] === "string" && typeof data[1] === "string" &&
          data[0].trim() && data[1].trim() && albumPlayerId(data[0], data[1]) === id) return { artist: data[0], album: data[1] };
    }
  } catch { /* reported below */ }
  throw new MusicError("Choose a valid artist or album.", 400);
}

/** The artist and title encoded in an album page ID. */
export function albumIdentity(id: string) {
  const { artist, album } = decodeCollection(id);
  if (!album) throw new MusicError("Choose a valid album.", 400);
  return { artist, album };
}

/** Edition labels are part of an album title, not presentation noise. */
const albumTitleKey = (title: string) => normalize(title);

/** Album source order: positions keyed by catalog song key or MusicBrainz recording ID, then by base title. */
interface AlbumOrder { ranks: Map<string, number>; titleRanks: Map<string, number> }

/** Songs linked to the matching catalog album(s) through graph edges, which text search over song titles cannot find. */
async function catalogAlbumSongs(artist: string, album: string, byArtist: (value: string) => boolean, options: CatalogGroupOptions,
  localReleaseGroupId?: string | null):
  Promise<{ found: CatalogSearch; items: CatalogItem[]; unresolved: CatalogEntity[]; albumKeys: string[]; ambiguous: boolean;
    order: AlbumOrder; completeness: CatalogAlbumCompleteness | null }> {
  const catalog = { ...options.catalog, signal: options.signal };
  const found = await searchCatalog(`${album} ${artist}`, { ...catalog, kind: "album", limit: 10, timeoutMs: catalog.timeoutMs ?? 5_000 });
  const none = { items: [], unresolved: [], albumKeys: [], order: { ranks: new Map(), titleRanks: new Map() }, completeness: null };
  if (found.status !== "ok" && found.status !== "lexical-only") return { found, ...none, ambiguous: false };
  const albumKey = albumTitleKey(album);
  const named = found.items.filter((item) => item.kind === "album" && albumTitleKey(item.title) === albumKey &&
    item.artist && byArtist(item.artist));
  const streaming = named.filter((item) => isStreaming(item.source))
    .sort((a, b) => streamingRank(a.source) - streamingRank(b.source));
  let albums: CatalogItem[];
  if (streaming.length) albums = streaming.slice(0, 4);
  else {
    if (localReleaseGroupId === null) return { found, ...none, ambiguous: true };
    // Only distinct MusicBrainz release groups prove a name collision; other same-name albums are listings of it.
    const releaseGroups = new Set(named.flatMap((item) => catalogAlbum(item).verifiedReleaseGroupId ?? []));
    if (localReleaseGroupId === undefined && releaseGroups.size > 1) return { found, ...none, ambiguous: true };
    const providerListings = localReleaseGroupId === undefined || [...releaseGroups].every((id) => id === localReleaseGroupId);
    const matches = named.filter((item) => {
      const releaseGroup = catalogAlbum(item).verifiedReleaseGroupId;
      return releaseGroup ? localReleaseGroupId === undefined || releaseGroup === localReleaseGroupId : providerListings;
    });
    albums = matches.slice(0, 4);
  }
  const albumKeys = albums.map((item) => item.key);
  // Hydration schedules each album's source lookup at P0 and returns its listing in source order.
  const hydrated = albumKeys.length ? await hydrateCatalogAlbums(albumKeys, { ...catalog, waitMs: options.hydrateWaitMs ?? 2_000 })
    .catch(() => null) : null;
  const listings = hydrated?.status === "ok" ? hydrated.albums : [];
  let songKeys: string[];
  if (listings.length) {
    // Release-group listings span every edition, so take one copy per title from each source, in listing order,
    // rather than every edition's recording.
    const picked = new Set<string>();
    songKeys = [];
    for (const listing of [...listings].sort((a, b) => Number(b.status === "complete") - Number(a.status === "complete")))
      for (const track of listing.tracks) {
        const slot = JSON.stringify([baseTitle(track.title), track.source]);
        if (picked.has(slot) || songKeys.includes(track.key)) continue;
        picked.add(slot);
        songKeys.push(track.key);
      }
    songKeys = songKeys.slice(0, 60);
  } else {
    const linked = await Promise.all(albums.map((item) => lookupCatalogEntity(item.key, catalog).catch(() => null)));
    songKeys = [...new Set(linked.flatMap((detail) => detail?.status === "ok" ? detail.songKeys : []))].slice(0, 60);
  }
  // Tracks with a source position are ranked by album order, then disc and position; titles let other editions'
  // copies of the same song share that rank.
  const ranks = new Map<string, number>();
  const titleRanks = new Map<string, number>();
  let rank = 0;
  // The fullest listing sets the order; other listings only append tracks it lacks.
  const ranked = [...listings].sort((a, b) => Number(b.status === "complete") - Number(a.status === "complete") ||
    b.tracks.length - a.tracks.length);
  for (const listing of ranked) for (const track of listing.tracks) {
    if (track.position === null || ranks.has(track.key)) continue;
    const title = baseTitle(track.title);
    const shared = title ? titleRanks.get(title) : undefined;
    if (shared !== undefined) { ranks.set(track.key, shared); continue; }
    ranks.set(track.key, rank);
    if (title) titleRanks.set(title, rank);
    rank++;
  }
  const completeness = albumCompleteness(listings);
  const songs = await mapLimited(songKeys, 6, async (key) => {
    const detail = await lookupCatalogEntity(key, catalog).catch(() => null);
    return detail?.status === "ok" && detail.entity.kind === "song" && detail.entity.key === key ? detail : null;
  });
  const details = songs.filter((song) => song !== null).slice(0, 60);
  // Graph-only songs need a shared album edge, not just a similarly named identified recording.
  const items = await mapLimited(details, 4, async (detail): Promise<CatalogItem | null> => {
    const song = detail.entity;
    if (song.musicBrainzRecordingId) return { ...song, album: song.album ?? album, matched: true };
    if (streaming.length) return null;
    const title = normalize(song.title);
    if (!title || !song.artist || !detail.albumKeys.length) return null;
    const match = await searchCatalog(`${song.title} ${song.artist || artist}`, { ...catalog, kind: "song", limit: 8, timeoutMs: catalog.timeoutMs ?? 5_000 })
      .catch(() => null);
    const candidates = match?.status === "ok" || match?.status === "lexical-only" ? match.items.filter((item) =>
      item.musicBrainzRecordingId && normalize(item.title) === title &&
      normalize(item.artist) === normalize(song.artist) && sameRecordingVersion(song.title, item.title)) : [];
    const choices = new Map(candidates.map((item) => [item.musicBrainzRecordingId, item]));
    if (choices.size > 2 || (match && (match.status === "ok" || match.status === "lexical-only") && match.hasMore)) return null;
    const resolved = await mapLimited([...choices.values()], 2, async (item) => {
      const hit = await lookupCatalogEntity(item.key, catalog).catch(() => null);
      return hit?.status === "ok" && hit.entity.key === item.key && hit.entity.musicBrainzRecordingId === item.musicBrainzRecordingId &&
        normalize(hit.entity.title) === title && normalize(hit.entity.artist) === normalize(song.artist) &&
        sameRecordingVersion(song.title, hit.entity.title) &&
        hit.albumKeys.some((key) => albumKeys.includes(key) && detail.albumKeys.includes(key)) &&
        detail.durationSec !== null && hit.durationSec !== null &&
        Math.abs(detail.durationSec - hit.durationSec) <= 2.5 ? item : null;
    });
    const distinct = new Map(resolved.filter((item) => item !== null).map((item) => [item.musicBrainzRecordingId, item]));
    const hit = distinct.size === 1 ? [...distinct.values()][0] : null;
    return hit ? { ...hit, album: hit.album ?? album, matched: true } : null;
  });
  options.signal?.throwIfAborted();
  // A recording resolved from a listed song takes that song's position.
  items.forEach((item, index) => {
    const position = ranks.get(details[index]!.entity.key);
    if (item?.musicBrainzRecordingId && position !== undefined && !ranks.has(item.musicBrainzRecordingId)) {
      ranks.set(item.musicBrainzRecordingId, position);
    }
  });
  // Songs without a recording identity stay requestable by catalog key, as in search.
  const unresolved = details.flatMap((detail, index) => items[index] || detail.entity.musicBrainzRecordingId ||
    !detail.entity.title.trim() || !detail.entity.artist.trim() ? [] : [{ ...detail.entity, album: detail.entity.album ?? album }]);
  return { found, items: items.filter((item) => item !== null), unresolved, albumKeys, ambiguous: false,
    order: { ranks, titleRanks }, completeness };
}

/** One answer for the album's listings: complete if any source listing is, else hydrating if any is. */
function albumCompleteness(listings: CatalogAlbumTracklist[]): CatalogAlbumCompleteness | null {
  if (!listings.length) return null;
  // One complete source listing is the whole album; other editions still hydrating must not keep the page waiting.
  const size = (listing: CatalogAlbumTracklist) => listing.expected ?? listing.observed;
  const complete = listings.filter((listing) => listing.status === "complete").sort((a, b) => size(b) - size(a))[0];
  if (complete) return { status: "complete", expected: complete.expected, observed: complete.observed };
  const hydrating = listings.some((listing) => listing.status === "hydrating");
  const best = [...listings].sort((a, b) => Number(b.expected !== null) - Number(a.expected !== null) || size(b) - size(a))[0]!;
  return { status: hydrating ? "hydrating" : best.status === "partial" ? "partial" : "empty",
    expected: best.expected, observed: best.observed };
}

async function mapLimited<T, R>(values: T[], limit: number, map: (value: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, async () => {
    while (next < values.length) { const index = next++; results[index] = await map(values[index]!); }
  }));
  return results;
}

/**
 * Catalog songs for an artist or album page that the library cannot play yet. Only compatible exact recording
 * links suppress playable library copies; an unrelated recording with the same title stays requestable.
 */
export async function catalogCollectionRecordings(userId: string, id: string, options: CatalogGroupOptions = {}): Promise<CatalogCollectionResponse> {
  const { artist, album } = decodeCollection(id);
  const artistKey = normalize(artist);
  const lead = normalize(artist.split(/\s+(?:feat\.?|ft\.?|featuring|with|&|x)\s+|,/iu)[0] ?? artist);
  const byArtist = (value: string) => contains(normalize(value), lead) || contains(artistKey, normalize(value));
  const limits = { searchLimit: 50, songLimit: 50, groupLimit: 50 };
  const linkedAlbums = new Map<string, CatalogAlbumCandidate>();
  const db = getDb();
  const owned = await db.select({ id: schema.tracks.id, album: schema.tracks.album, releaseGroupId: schema.tracks.mbReleaseGroupId,
    title: schema.tracks.title })
    .from(schema.tracks)
    .where(and(PLAYABLE, eq(schema.tracks.artist, artist), album ? eq(sql`coalesce(${schema.tracks.album}, '')`, album) : undefined)).limit(1000);
  // undefined: no owned copy names a release group, so the album is identified by name like an unowned one.
  // null: owned copies name conflicting release groups, so no single catalog album can be chosen.
  let localReleaseGroupId: string | null | undefined;
  if (album && owned.length) {
    const { rows } = await db.execute<{ id: string }>(sql`
      select distinct lower(${schema.tracks.mbReleaseGroupId}) as id from ${schema.tracks}
      where ${schema.tracks.artist} = ${artist} and coalesce(${schema.tracks.album}, '') = ${album}
        and ${PLAYABLE} and ${schema.tracks.mbReleaseGroupId} is not null order by id limit 2`);
    localReleaseGroupId = !rows.length ? undefined : rows.length === 1 && MBID.test(rows[0]!.id) ? rows[0]!.id : null;
  }
  options.signal?.throwIfAborted();
  let found: CatalogSearch;
  let groups: RequestRecording[][] | null = null;
  let albumKeys = new Set<string>(), ambiguousAlbum = false;
  let unresolved: CatalogEntity[] = [];
  let albumOrder: AlbumOrder | null = null, completeness: CatalogAlbumCompleteness | null = null;
  if (album) {
    const linked = await catalogAlbumSongs(artist, album, byArtist, options, localReleaseGroupId);
    found = linked.found;
    albumKeys = new Set(linked.albumKeys);
    ambiguousAlbum = linked.ambiguous;
    unresolved = linked.unresolved;
    albumOrder = linked.order;
    completeness = linked.completeness;
    if (linked.items.length) groups = await catalogGroups(linked.items, { ...options, ...limits });
  } else found = { status: "not_configured" };
  const acceptArtist = (value: string) => album ? byArtist(value) : contains(normalize(value), artistKey);
  const [searched, searchedAlbums] = await Promise.all([
    groups?.length || (album && (ambiguousAlbum || !albumKeys.size)) ? null : catalogRecordingSearch(artist, {
      ...options, ...limits, albums: album ? undefined : linkedAlbums,
      accept: (item) => acceptArtist(item.artist),
      keep: album ? (candidate) => candidate.albums.some((entry) => albumKeys.has(entry.key)) : undefined,
    }),
    album ? [] : catalogArtistAlbums(artist, byArtist, options),
  ]);
  if (searched) {
    found = searched.found; groups = searched.groups;
    if (!album && (found.status === "ok" || found.status === "lexical-only")) unresolved = found.items.filter((item) =>
      item.kind === "song" && !item.musicBrainzRecordingId && item.title.trim() && item.artist && acceptArtist(item.artist));
  }
  const catalog = catalogCoverage(found);
  const ownedAlbums = new Set(owned.flatMap((track) => track.releaseGroupId && MBID.test(track.releaseGroupId)
    ? [track.releaseGroupId.toLowerCase()] : []));
  const ownedTitles = new Set(owned.flatMap((track) => track.album ? [albumTitleKey(track.album)] : []));
  const candidates: CatalogAlbumCandidate[] = [];
  const seenAlbums = new Set<string>();
  const albumSources = [...linkedAlbums.values(), ...searchedAlbums];
  const streamingAlbums = albumSources.some((entry) => isStreaming(entry.source));
  for (const entry of albumSources.sort((a, b) => streamingRank(a.source) - streamingRank(b.source))) {
    if (streamingAlbums && !isStreaming(entry.source)) continue;
    // Streaming services list clean/explicit copies separately; one card per title.
    const key = entry.verifiedReleaseGroupId ? `mb:${entry.verifiedReleaseGroupId}`
      : isStreaming(entry.source) ? `title:${albumTitleKey(entry.title)}` : `catalog:${entry.key}`;
    if (!albumTitleKey(entry.title) || seenAlbums.has(key) ||
      (entry.verifiedReleaseGroupId && ownedAlbums.has(entry.verifiedReleaseGroupId))) continue;
    seenAlbums.add(key);
    candidates.push(entry);
  }
  const nameCounts = new Map<string, number>();
  for (const entry of candidates) {
    const key = albumTitleKey(entry.title);
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }
  // Legacy album IDs encode only artist/title; ambiguous names cannot safely produce distinct destinations.
  const albums = candidates.filter((entry) => {
    const key = albumTitleKey(entry.title);
    return !ownedTitles.has(key) && nameCounts.get(key) === 1;
  }).slice(0, 50).map((entry) => ({ id: albumPlayerId(artist, entry.title), title: entry.title, artist,
    ...(entry.verifiedReleaseGroupId ? { verifiedReleaseGroupId: entry.verifiedReleaseGroupId } : {}) }));
  const flat = groups?.length ? await withRequestState(userId, groups.flat(), options) : [];
  let offset = 0;
  const preferred = (groups ?? []).flatMap((group) => {
    const available = flat.slice(offset, offset += group.length).filter((item) => !item.existing?.playable);
    return available.length ? [preferredVersion(available)] : [];
  });
  const started = (item: RecordingSearchItem) => item.existing && item.existing.stage !== "failed" ? 0 : 1;
  const order = <T extends RecordingSearchItem>(values: T[]) => values.map((item, index) => ({ item, index }))
    .sort((a, b) => started(a.item) - started(b.item) || a.index - b.index).map(({ item }) => item);
  // A keyed song is hidden only when the library or an identified recording has the same title on the same album.
  // Album pages supply that album; on artist pages an unknown album never proves two same-title songs are one song.
  const songKey = (title: string, songAlbum: string | null | undefined) => {
    const known = albumTitleKey(album || songAlbum || "");
    return JSON.stringify([baseTitle(title), known]);
  };
  const represented = new Set([...owned, ...flat].flatMap((entry) => {
    const known = album || entry.album;
    return entry.title && known ? [songKey(entry.title, known)] : [];
  }));
  const listed = new Set<string>();
  const keyed: CatalogEntity[] = [];
  for (const song of unresolved) {
    if (!baseTitle(song.title)) continue;
    const key = songKey(song.title, song.album);
    if (represented.has(key) || listed.has(key)) continue;
    listed.add(key);
    keyed.push(song);
    if (keyed.length === 100) break;
  }
  const songs = (await catalogSongItems(userId, keyed)).filter((song) => !song.existing?.playable);
  if (!album) return { catalog, albums, items: order(preferred), songs: order(songs) };
  // An album page lists each song once: editions' recordings of an owned or already listed title are hidden.
  const shown = new Set(owned.flatMap((track) => track.title ? [baseTitle(track.title)] : []));
  const items = order(preferred).filter((item) => {
    const title = baseTitle(item.title);
    if (!title) return true;
    if (shown.has(title)) return false;
    shown.add(title);
    return true;
  });
  // Album pages list owned tracks (by track ID) and catalog rows in the source's track order, so clients can show one
  // album list; unlisted rows keep their relative order after them, owned tracks first.
  const position = (id: string, title: string) => albumOrder?.ranks.get(id) ?? albumOrder?.titleRanks.get(baseTitle(title)) ?? Infinity;
  const library = owned.slice(0, 100).map((track) => ({ id: track.id, title: track.title ?? "" }));
  const rows = [...library, ...items, ...order(songs)].map((item, index) => ({ id: item.id, rank: position(item.id, item.title), index }));
  return { catalog, albums, items, songs: order(songs), completeness,
    order: rows.sort((a, b) => a.rank - b.rank || a.index - b.index).map((row) => row.id).slice(0, 200) };
}

/** The artist's albums known to the catalog, matched by credited artist. Never fails the page. */
async function catalogArtistAlbums(artist: string, byArtist: (value: string) => boolean, options: CatalogGroupOptions) {
  try {
    const found = await searchCatalog(artist, { ...options.catalog, signal: options.signal, kind: "album", limit: 50,
      timeoutMs: options.catalog?.timeoutMs ?? 5_000 });
    if (found.status !== "ok" && found.status !== "lexical-only") return [];
    return found.items.filter((item) => item.kind === "album" && item.title.trim() && item.artist && byArtist(item.artist))
      .map(catalogAlbum);
  } catch (error) {
    options.signal?.throwIfAborted();
    void error;
    return [];
  }
}

export async function createSearchRequest(userId: string, query: string) {
  const clean = z.string().trim().min(2).max(100).parse(query);
  const db = getDb();
  const normalizedQuery = clean.trim().replace(/\s+/g, " ");
  const existing = await db.query.searchRequests.findFirst({
    where: and(eq(schema.searchRequests.userId, userId), eq(schema.searchRequests.normalizedQuery, normalizedQuery), eq(schema.searchRequests.status, "active")),
  });
  if (existing) return { request: existing };
  const [request] = await db.insert(schema.searchRequests).values({
    userId,
    query: clean,
    normalizedQuery,
    enrichmentStatus: "queued",
    status: "active",
  }).returning();
  return { request: request! };
}

export async function listSearchRequests(userId: string) {
  const db = getDb();
  return db.select().from(schema.searchRequests).where(eq(schema.searchRequests.userId, userId)).orderBy(sql`${schema.searchRequests.createdAt} desc`).limit(50);
}

export async function getSearchRequest(userId: string, id: string) {
  const [request] = await getDb().select().from(schema.searchRequests).where(and(eq(schema.searchRequests.userId, userId), eq(schema.searchRequests.id, id))).limit(1);
  return request ?? null;
}

export async function cancelSearchRequest(userId: string, id: string) {
  const [request] = await getDb().update(schema.searchRequests).set({
    status: "cancelled",
    enrichmentStatus: "failed",
    closedAt: new Date(),
    updatedAt: new Date(),
  }).where(and(eq(schema.searchRequests.userId, userId), eq(schema.searchRequests.id, id))).returning();
  if (!request) throw new MusicError("Search request not found.", 404);
  return request;
}

export async function retrySearchRequest(userId: string, id: string) {
  const [request] = await getDb().update(schema.searchRequests).set({
    status: "active",
    enrichmentStatus: "queued",
    closedAt: null,
    updatedAt: new Date(),
  }).where(and(eq(schema.searchRequests.userId, userId), eq(schema.searchRequests.id, id), eq(schema.searchRequests.status, "closed"))).returning();
  if (!request) throw new MusicError("Search request is not eligible to retry.", 409);
  return request;
}

export async function failQueuedSearchRequest(userId: string, id: string) {
  const [request] = await getDb().update(schema.searchRequests).set({
    enrichmentStatus: "failed",
    updatedAt: new Date(),
  }).where(and(eq(schema.searchRequests.userId, userId), eq(schema.searchRequests.id, id))).returning();
  return request ?? null;
}
