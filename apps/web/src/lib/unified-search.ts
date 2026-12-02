import { normalizeSearchText, uniqueRecordingResults } from "@mint/client";
import type { CatalogCollectionAlbum, CatalogSearchSong } from "./music-requests";
import type { PlayerItem } from "./player-protocol";

export { uniqueRecordingResults as uniqueExternalResults };

function catalogIdentity(title: string, artist: string, album = "") {
  return `${normalizeSearchText(title)}\0${normalizeSearchText(artist)}\0${normalizeSearchText(album)}`;
}

export function uniqueCatalogSongs(local: PlayerItem[], songs: CatalogSearchSong[]): CatalogSearchSong[] {
  const seen = new Set(local.filter((item) => item.type === "track")
    .map((item) => catalogIdentity(item.title, item.artist ?? "", item.album)));
  return songs.filter((song) => {
    const identity = catalogIdentity(song.title, song.artist, song.album ?? "");
    if (!song.title.trim() || seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

export function uniqueCatalogAlbums(local: PlayerItem[], albums: CatalogCollectionAlbum[]): CatalogCollectionAlbum[] {
  const seen = new Set(local.filter((item) => item.type === "album")
    .map((item) => catalogIdentity(item.title, item.artist ?? "")));
  return albums.filter((album) => {
    const identity = catalogIdentity(album.title, album.artist);
    if (!album.title.trim() || !album.artist.trim() || seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

export function recordingsOutsideTop<T>(recordings: T[], top: T | null, topRendered: boolean): T[] {
  return topRendered && top ? recordings.filter((recording) => recording !== top) : recordings;
}

function textRelevance(value: string, query: string) {
  const text = normalizeSearchText(value);
  if (text === query) return 100;
  if (text.startsWith(`${query} `)) return 80;
  if (text.includes(query)) return 70;
  const words = text.split(" ");
  const terms = query.split(" ");
  return 60 * terms.filter((term) => words.some((word) => word.startsWith(term))).length / terms.length;
}

export function topSearchResult<T extends Pick<PlayerItem, "title" | "artist" | "type">>(query: string, items: T[]): T | null {
  const normalized = normalizeSearchText(query);
  if (!normalized) return null;
  let best: T | null = null, bestScore = -1;
  for (const item of items) {
    const score = textRelevance(item.title, normalized) +
      (item.type === "track" ? 1 : 0) +
      (item.type !== "artist" ? textRelevance(item.artist ?? "", normalized) / 100 : 0);
    if (score > bestScore) { best = item; bestScore = score; }
  }
  return best;
}

export function searchResponseIsCurrent(requestQuery: string, activeQuery: string, aborted: boolean) {
  return !aborted && requestQuery === activeQuery;
}
