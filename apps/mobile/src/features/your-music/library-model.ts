import type { CatalogQuery, MintApi, SavedAlbum } from "@mint/client";

export async function loadLibrary(api: Pick<MintApi, "collections" | "catalog" | "savedAlbums"> | null,
  filter: NonNullable<CatalogQuery["type"]>, start: number, signal: AbortSignal) {
  if (!api) throw new Error("Sign in to load your library.");
  // Saved albums lead the first Albums page; an older server without them still shows library albums.
  const [native, catalog, savedAlbums] = await Promise.all([
    api.collections(signal), api.catalog({ type: filter, size: 100, start }, signal),
    filter === "album" && start === 0
      ? api.savedAlbums(signal).then((result) => result.albums, () => [] as SavedAlbum[]) : Promise.resolve([] as SavedAlbum[]),
  ]);
  return { native, catalog, savedAlbums };
}