import { optionalEnv } from "@mint/core/env";
import { catalogIdentityMatches, catalogRecordingTitleMatches, catalogRecordingTitleSearchText } from "@mint/core/matching";
import { lookupCatalogEntity, searchCatalog, type CatalogEntity, type CatalogItem, type CatalogRequestOptions } from "@mint/core/catalog-client";
import { HttpError, type RequestOpts } from "../http";
import { log } from "../log";
import { canonicalPublicUrl, getPublicReadCache, PublicProviderBusyError, publicCacheKey, publicRetryAfter,
  type PublicReadCache } from "@mint/core/public-cache";
import { boundedMetadataJson } from "./public-metadata";

const API = "https://musicbrainz.org/ws/2";
const UA = optionalEnv("MUSICBRAINZ_USER_AGENT", "Mint/3.5 ( https://github.com/ChickenBone/mint )");

// MusicBrainz allows ~1 request/second per client.
let chain: Promise<unknown> = Promise.resolve();
function throttled<T>(fn: () => Promise<T>): Promise<T> {
  const next = chain.then(fn, fn);
  chain = next.then(
    () => new Promise((r) => setTimeout(r, 1100)),
    () => new Promise((r) => setTimeout(r, 1100)),
  );
  return next;
}

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

function validMirrorResult(value: unknown, pathname: string): boolean {
  if (!object(value) || "error" in value) return false;
  const parts = pathname.slice("/ws/2/".length).split("/").filter(Boolean);
  const entity = parts[0];
  if (parts.length > 2 || !["recording", "artist", "release-group"].includes(entity ?? "")) return false;
  const validEntity = (row: unknown): boolean => {
    if (!object(row) || !text(row.id) || !text(entity === "artist" ? row.name : row.title)) return false;
    if (row.score !== undefined && ((typeof row.score !== "number" && typeof row.score !== "string") ||
      !text(String(row.score)) || !Number.isFinite(Number(row.score)))) return false;
    if (parts.length === 1 && entity !== "artist" && row.score === undefined) return false;
    if (row.length !== undefined && row.length !== null &&
      (typeof row.length !== "number" || !Number.isFinite(row.length) || row.length < 0)) return false;
    if (row["artist-credit"] !== undefined && (!Array.isArray(row["artist-credit"]) ||
      !row["artist-credit"].every((credit) => object(credit) && text(credit.name) &&
        object(credit.artist) && text(credit.artist.id) && text(credit.artist.name)))) return false;
    if (row.releases !== undefined && (!Array.isArray(row.releases) ||
      !row.releases.every((release) => object(release) && text(release.id) && text(release.title) &&
        (release["release-group"] === undefined || (object(release["release-group"]) &&
          text(release["release-group"].id) &&
          (release["release-group"]["secondary-types"] === undefined ||
            Array.isArray(release["release-group"]["secondary-types"]))))))) return false;
    if (row.relations !== undefined && (!Array.isArray(row.relations) || !row.relations.every(object))) return false;
    return true;
  };
  if (parts.length === 2) return validEntity(value);
  const results = value[entity === "release-group" ? "release-groups" : `${entity}s`];
  return Array.isArray(results) && results.every(validEntity);
}

export function musicBrainzJson<T>(
  url: string,
  query?: Record<string, string | number | boolean | undefined>,
  options: Pick<RequestOpts, "timeoutMs" | "retries"> & { cache?: PublicReadCache | null } = {},
) {
  const request = { ...options, headers: { "user-agent": UA }, query };
  const load = async (signal: AbortSignal) => {
    const mirror = optionalEnv("MUSICBRAINZ_MIRROR_URL", "").trim();
    const publicUrl = new URL(url);
    // Route canonical URLs here so all existing worker consumers share the same fallback.
    if (mirror && publicUrl.origin === "https://musicbrainz.org" &&
      publicUrl.pathname.startsWith("/ws/2/")) {
      try {
        const base = new URL(mirror);
        if (!["http:", "https:"].includes(base.protocol) || base.origin === publicUrl.origin || base.username || base.password ||
          base.search || base.hash || !base.pathname.replace(/\/+$/, "").endsWith("/ws/2")) {
          throw new Error("Invalid MusicBrainz mirror API base");
        }
        base.pathname = base.pathname.replace(/\/+$/, "") + publicUrl.pathname.slice("/ws/2".length);
        base.search = publicUrl.search;
        if (query) for (const [key, value] of Object.entries(query)) if (value !== undefined) base.searchParams.set(key, String(value));
        const response = await fetch(base, { headers: request.headers, redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(Math.min(options.timeoutMs ?? 3000, 3000))]) });
        const result = await boundedMetadataJson(response, 1_000_000) as T;
        if (!validMirrorResult(result, publicUrl.pathname)) {
          throw new Error("Invalid MusicBrainz mirror JSON");
        }
        return result;
      } catch (err) {
        log.warn({ status: err instanceof HttpError ? err.status : undefined },
          "MusicBrainz mirror unavailable or invalid; falling back to public service");
      }
    }
    if (query) for (const [key, value] of Object.entries(query)) if (value !== undefined) publicUrl.searchParams.set(key, String(value));
    const response = await fetch(publicUrl, { headers: request.headers, redirect: "error", signal });
    if (response.status === 429 || response.status === 503 || (!response.ok && response.headers.has("retry-after"))) {
      await response.body?.cancel();
      const error = new PublicProviderBusyError("MusicBrainz", publicRetryAfter(response.headers.get("retry-after")));
      error.message = `MusicBrainz returned HTTP ${response.status}`;
      throw error;
    }
    return await boundedMetadataJson(response, 1_000_000) as T;
  };
  if (options.cache === null) return throttled(() => load(AbortSignal.timeout(options.timeoutMs ?? 15000)));
  const canonical = new URL(url);
  if (canonical.origin !== "https://musicbrainz.org" ||
    !/^\/ws\/2\/(?:artist|recording|release-group)(?:\/[\da-f-]{36})?$/.test(canonical.pathname) ||
    canonical.username || canonical.password || canonical.port) throw new Error("Unsupported MusicBrainz public read");
  if (query) for (const [key, value] of Object.entries(query)) if (value !== undefined) canonical.searchParams.set(key, String(value));
  const byId = /^\/ws\/2\/(?:artist|recording|release-group)\/[^/]+$/.test(canonical.pathname);
  return (options.cache ?? getPublicReadCache()).read({
    provider: "MusicBrainz", key: publicCacheKey("MusicBrainz", "entity-v1",
      [canonicalPublicUrl(canonical), optionalEnv("MUSICBRAINZ_MIRROR_URL", "").trim()]),
    freshSeconds: byId ? 86400 : 3600, keepSeconds: byId ? 7 * 86400 : 86400,
    negativeSeconds: 300, spacingSeconds: 2, maxBytes: 1_000_000,
    validate: (value) => {
      if (!validMirrorResult(value, canonical.pathname)) throw new Error("Invalid MusicBrainz metadata");
      return value as T;
    },
    negative: (value) => object(value) && ["recordings", "artists", "release-groups"].some((key) => Array.isArray(value[key]) && !value[key].length),
    timeoutMs: Math.min(options.timeoutMs ?? 15000, 15000), load,
  }).then((result) => {
    if (result.stale) log.warn({ provider: "MusicBrainz", ageSeconds: result.ageSeconds }, "Using cached public metadata while refresh is unavailable");
    return result.value;
  });
}

export interface MbMatch {
  recordingId: string;
  artistId: string;
  artist: string;
  title: string;
  releaseGroupId: string;
  album: string;
  year: number | null;
  durationSec: number | null;
  officialDurationsSec: number[];
  ambiguous: boolean;
}

const esc = (s: string) => s.replace(/(["\\+\-!(){}[\]^~*?:/]|&&|\|\|)/g, "\\$1");
const norm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, "");
const MBID = /^[\da-f]{8}-([\da-f]{4}-){3}[\da-f]{12}$/i;
type CatalogLookupSuccess = Extract<Awaited<ReturnType<typeof lookupCatalogEntity>>, { status: "ok" }>;

async function lookupCatalogMatch(key: string, options: CatalogRequestOptions): Promise<CatalogLookupSuccess | null> {
  const result = await lookupCatalogEntity(key, options);
  if (result.status === "not_configured") throw new Error("The metadata catalog is not configured");
  if (result.status === "unavailable") throw new Error(`The metadata catalog is unavailable (${result.reason})`);
  return result.status === "ok" ? result : null;
}

function catalogSearchError(status: "not_configured" | "unavailable", reason?: string): Error {
  return status === "not_configured" ? new Error("The metadata catalog is not configured") :
    new Error(`The metadata catalog is unavailable (${reason ?? "unknown"})`);
}

function catalogCreditsMatch(query: { title: string; artist: string }, candidate: { title: string; artists: Array<{ name: string }> }) {
  const wanted = { title: candidate.title, artist: query.artist };
  if (catalogIdentityMatches(wanted, candidate)) return true;
  const featured = /\b(?:feat\.?|ft\.?|featuring)\s+(.+?)(?:\)|\]|$)/i.exec(query.title)?.[1];
  return Boolean(featured && catalogIdentityMatches({ ...wanted, artist: `${query.artist} / ${featured}` }, candidate));
}

export async function matchRecording(q: {
  title: string;
  artist: string;
  album?: string | null;
  durationSec?: number | null;
  mbRecordingId?: string | null;
}, options: CatalogRequestOptions = {}): Promise<MbMatch | null> {
  const primaryArtist = q.artist.split(/,|&|\s+(?:feat\.?|ft\.?|featuring|with)\s+/i)[0]!.trim();
  let items: CatalogItem[];
  if (q.mbRecordingId) {
    if (!MBID.test(q.mbRecordingId)) return null;
    const recording = await lookupCatalogMatch(`musicbrainz:global:song:${q.mbRecordingId.toLowerCase()}`, options);
    if (!recording || recording.entity.kind !== "song" || recording.entity.musicBrainzRecordingId !== q.mbRecordingId.toLowerCase()) return null;
    items = [{ ...recording.entity, matched: true }];
  } else {
    const query = `${catalogRecordingTitleSearchText(q.title).slice(0, 126)} ${primaryArtist.slice(0, 126)}`.trim();
    const found = await searchCatalog(query, { ...options, kind: "song", limit: 15, timeoutMs: options.timeoutMs ?? 5_000 });
    if (found.status === "not_configured" || found.status === "unavailable") {
      throw catalogSearchError(found.status, found.status === "unavailable" ? found.reason : undefined);
    }
    items = found.items.filter((item) => item.matched && item.musicBrainzRecordingId).slice(0, 15);
  }
  if (!items.length) return null;

  const songs = (await Promise.all(items.map(async (item, index) => {
    const detail = await lookupCatalogMatch(item.key, options);
    if (!detail || detail.entity.key !== item.key || detail.entity.kind !== "song" ||
      detail.entity.musicBrainzRecordingId !== item.musicBrainzRecordingId ||
      detail.musicBrainz?.video === true || !catalogRecordingTitleMatches(q.title, item.title, detail.musicBrainz?.disambiguation)) return null;
    if (q.durationSec && detail.durationSec && Math.abs(detail.durationSec - q.durationSec) > 12) return null;
    if (q.mbRecordingId && q.durationSec && (!detail.durationSec || Math.abs(detail.durationSec - q.durationSec) > 2.5)) return null;
    return { item, detail, index };
  }))).filter((song): song is NonNullable<typeof song> => song !== null);
  if (!songs.length) return null;

  const artistKeys = [...new Set(songs.flatMap(({ detail }) => detail.artistKeys.slice(0, 4)))].slice(0, 60);
  const albumKeys = [...new Set(songs.flatMap(({ detail }) => detail.albumKeys.slice(0, 8)))].slice(0, 60);
  const [artistDetails, albumDetails] = await Promise.all([
    Promise.all(artistKeys.map((key) => lookupCatalogMatch(key, options))),
    Promise.all(albumKeys.map((key) => lookupCatalogMatch(key, options))),
  ]);
  const artists = new Map(artistKeys.flatMap((key, index) => {
    const detail = artistDetails[index];
    return detail?.entity.kind === "artist" && detail.entity.source === "musicbrainz" && MBID.test(detail.entity.providerId)
      ? [[key, { id: detail.entity.providerId, name: detail.entity.title, aliases: detail.musicBrainz?.aliases }] as const] : [];
  }));
  const albums = new Map(albumKeys.flatMap((key, index) => {
    const detail = albumDetails[index];
    return detail?.entity.kind === "album" && detail.entity.source === "musicbrainz" && MBID.test(detail.entity.providerId)
      ? [[key, { entity: detail.entity, annotations: detail.musicBrainz }] as const] : [];
  }));
  type Candidate = { item: CatalogItem; artist: { id: string; name: string }; album: CatalogEntity;
    score: number; index: number; durationSec: number | null };
  const candidates: Candidate[] = [];
  for (const { item, detail, index } of songs) {
    const credits = detail.artistKeys.flatMap((key) => {
      const artist = artists.get(key);
      return artist ? [{ name: artist.name, aliases: artist.aliases }] : [];
    })
      .sort((a, b) => (norm(item.artist).indexOf(norm(a.name)) < 0 ? Infinity : norm(item.artist).indexOf(norm(a.name))) -
        (norm(item.artist).indexOf(norm(b.name)) < 0 ? Infinity : norm(item.artist).indexOf(norm(b.name))));
    if (!credits.length || !catalogCreditsMatch(q, { title: item.title, artists: credits })) continue;
    const primaryArtistKey = detail.artistKeys.find((key) => artists.get(key)?.name === credits[0]!.name);
    const primaryArtist = primaryArtistKey ? artists.get(primaryArtistKey) : undefined;
    if (!primaryArtist) continue;
    for (const key of detail.albumKeys.slice(0, 8)) {
      const album = albums.get(key);
      if (!album) continue;
      if (q.mbRecordingId && q.album && norm(album.entity.title) !== norm(q.album)) continue;
      let score = 0;
      if (album.annotations?.primaryType === "Album") score += 8;
      else if (album.annotations?.primaryType === "EP") score += 4;
      if (album.annotations?.secondaryTypes?.length) score -= 25;
      if (q.album && norm(album.entity.title) === norm(q.album)) score += 30;
      candidates.push({ item, artist: { id: primaryArtist.id, name: primaryArtist.name }, album: album.entity, score, index, durationSec: detail.durationSec });
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.index - b.index);
  const best = candidates[0];
  if (!best) return null;
  const ambiguous = new Set(candidates.map((candidate) => candidate.item.musicBrainzRecordingId)).size > 1;
  return {
    recordingId: best.item.musicBrainzRecordingId!,
    artistId: best.artist.id,
    artist: best.artist.name,
    title: best.item.title,
    releaseGroupId: best.album.providerId,
    album: best.album.title,
    year: null,
    ambiguous,
    durationSec: !ambiguous ? best.durationSec : null,
    officialDurationsSec: [],
  };
}

export function coverArtUrl(releaseGroupId: string) {
  return `https://coverartarchive.org/release-group/${releaseGroupId}/front-500`;
}

/** Match both artist and album; never use the first fuzzy search hit as a cover. */
export async function albumReleaseGroups(artist: string, album: string, cache?: PublicReadCache | null): Promise<string[]> {
  const data = await musicBrainzJson<{ "release-groups": Array<{
      id: string;
      title: string;
      score: number;
      "artist-credit"?: Array<{ name: string; artist?: { name: string } }>;
    }> }>(`${API}/release-group`, {
    query: `releasegroup:"${esc(album)}" AND artist:"${esc(artist)}"`, fmt: "json", limit: 10,
    }, { timeoutMs: 15_000, retries: 0, cache });
  return (data["release-groups"] ?? [])
    .filter((group) => group.score >= 90 && norm(group.title) === norm(album) &&
      group["artist-credit"]?.some((credit) => norm(credit.artist?.name ?? credit.name) === norm(artist)))
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((group) => group.id);
}
