import { foldCatalogText, lookupCatalogEntity, requestCatalogRecordingMetadata, searchCatalog,
  type CatalogLookup, type CatalogRequestOptions } from "@mint/core/catalog-client";
import { catalogRecordingTitleMatches } from "@mint/core/matching";

interface CatalogSongRequest {
  catalogSongKey: string; title: string; artist: string; album: string | null; durationSec: number | null;
}
export type CatalogSongIdentity =
  | { status: "resolved"; recordingId: string; durationSec: number | null }
  | { status: "ambiguous" }
  | { status: "waiting"; retryAfterSeconds: number | null };

class CatalogReadUnavailable extends Error {
  constructor(readonly retryAfterSeconds: number | null) { super("The metadata catalog is temporarily unavailable."); }
}
function available<T extends { status: string; retryAfterSeconds?: number | null }>(result: T): T {
  if (result.status === "not_configured") throw new Error("The metadata catalog is not configured.");
  if (result.status === "unavailable") throw new CatalogReadUnavailable(result.retryAfterSeconds ?? null);
  return result;
}
const detail = async (key: string, options: CatalogRequestOptions) => available(await lookupCatalogEntity(key, options));
type EntityDetail = Extract<CatalogLookup, { status: "ok" }>;

/** Resolve only one compatible, corroborated recording. Text neighbours and duplicate recording IDs are not consent. */
export async function resolveCatalogSongIdentity(request: CatalogSongRequest, options: CatalogRequestOptions = {}): Promise<CatalogSongIdentity> {
  try { return await resolveIdentity(request, options); }
  catch (error) {
    if (error instanceof CatalogReadUnavailable) return { status: "waiting", retryAfterSeconds: error.retryAfterSeconds };
    throw error;
  }
}

async function resolveIdentity(request: CatalogSongRequest, options: CatalogRequestOptions): Promise<CatalogSongIdentity> {
  options = { ...options, signal: AbortSignal.any([
    ...(options.signal ? [options.signal] : []), AbortSignal.timeout(30_000),
  ]) };
  const source = await detail(request.catalogSongKey, options);
  if (source.status !== "ok" || source.entity.kind !== "song" || source.entity.key !== request.catalogSongKey) {
    return { status: "ambiguous" };
  }
  const same = (left: string, right: string) => foldCatalogText(left) === foldCatalogText(right);
  if (!same(source.entity.title, request.title) || !same(source.entity.artist, request.artist) ||
      (request.album && source.entity.album && !same(source.entity.album, request.album))) return { status: "ambiguous" };
  const found = available(await searchCatalog(`${request.title} ${request.artist}`.slice(0, 200),
    { ...options, kind: "song", limit: 50 }));
  if (found.status !== "ok" && found.status !== "lexical-only") return { status: "waiting", retryAfterSeconds: null };
  if (found.hasMore) return { status: "ambiguous" };
  const candidates = new Map<string, EntityDetail>();
  let incomplete = false;
  const wantedDuration = request.durationSec ?? source.durationSec;
  const wantedAlbum = request.album ?? source.entity.album;
  const rows = new Map(found.items.filter((item) => item.musicBrainzRecordingId &&
    same(item.title, request.title) && same(item.artist, request.artist)).map((item) => [item.musicBrainzRecordingId!, item]));
  if (rows.size > 8) return { status: "ambiguous" };
  const albums = new Map<string, CatalogLookup>();
  for (const [recordingId, item] of rows) {
    const candidate = await detail(item.key, options);
    if (candidate.status !== "ok" || candidate.entity.key !== item.key || candidate.entity.kind !== "song" ||
        candidate.entity.musicBrainzRecordingId !== item.musicBrainzRecordingId ||
        !same(candidate.entity.title, request.title) || !same(candidate.entity.artist, request.artist) ||
        candidate.musicBrainz?.video === true ||
        !catalogRecordingTitleMatches(request.title, candidate.entity.title, candidate.musicBrainz?.disambiguation)) continue;
    if (wantedDuration && candidate.durationSec && Math.abs(wantedDuration - candidate.durationSec) > 2.5) continue;
    if (candidate.musicBrainz?.video !== false) { incomplete = true; continue; }
    let albumMatches = false;
    if (wantedAlbum) {
      albumMatches = !!candidate.entity.album && same(wantedAlbum, candidate.entity.album);
      // Recording entities often carry album graph edges instead of an album display string.
      if (candidate.albumKeys.length > 8) return { status: "ambiguous" };
      for (const key of candidate.albumKeys) {
        if (!albums.has(key)) {
          if (albums.size >= 16) return { status: "ambiguous" };
          albums.set(key, await detail(key, options));
        }
        const album = albums.get(key)!;
        if (album.status === "ok" && album.entity.kind === "album" && same(album.entity.title, wantedAlbum)) albumMatches = true;
      }
      if (!albumMatches) {
        if (!candidate.entity.album && !candidate.albumKeys.length) incomplete = true;
        continue;
      }
    }
    // A name alone is not recording/version evidence.
    if (!albumMatches && !(wantedDuration && candidate.durationSec)) { incomplete = true; continue; }
    candidates.set(recordingId, candidate);
  }
  if (candidates.size > 1) return { status: "ambiguous" };
  if (candidates.size === 1 && !incomplete) {
    const [recordingId, candidate] = [...candidates][0]!;
    return { status: "resolved", recordingId, durationSec: candidate.durationSec };
  }
  const enrichment = await requestCatalogRecordingMetadata(request.title, request.artist, options);
  if (enrichment.status === "unavailable") return { status: "waiting", retryAfterSeconds: enrichment.retryAfterSeconds };
  if (enrichment.status === "not_configured" || enrichment.queued === 0) {
    throw new Error("Recording metadata enrichment is unavailable. Configure catalog demand ingestion and retry.");
  }
  return { status: "waiting", retryAfterSeconds: null };
}
