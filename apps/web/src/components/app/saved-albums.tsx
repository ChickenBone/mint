"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Disc3 } from "lucide-react";
import { Artwork } from "@/components/artwork";
import { EmptyState } from "@/components/ui/primitives";
import type { SavedAlbumView } from "@/lib/saved-albums";

/** Albums saved to Your Library; each opens its album page. */
export function SavedAlbums() {
  const [albums, setAlbums] = useState<SavedAlbumView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/music/albums", { cache: "no-store", credentials: "same-origin", signal: controller.signal })
      .then(async (response) => {
        const body = await response.json().catch(() => ({}));
        if (!response.ok || !Array.isArray(body.albums)) throw new Error(typeof body.error === "string" ? body.error : "Your albums could not be loaded.");
        setAlbums(body.albums as SavedAlbumView[]);
      })
      .catch((reason: unknown) => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "Your albums could not be loaded."); });
    return () => controller.abort();
  }, []);
  if (error) return <p role="alert" className="text-sm text-warn">{error}</p>;
  if (!albums) return <p role="status" className="text-sm text-muted">Loading your albums…</p>;
  if (!albums.length) return <EmptyState title="Albums you save will show up here"
    action={<Link href="/app/search" className="inline-flex min-h-11 items-center rounded-full bg-mint px-5 text-sm font-bold text-mint-ink hover:bg-mint-strong">Find an album</Link>}>
    Tap the heart on any album to save it and import its songs.
  </EmptyState>;
  return <ul aria-label="Saved albums" className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
    {albums.map((album) => <li key={album.id} className="min-w-0 rounded-lg p-3 transition-colors hover:bg-surface focus-within:bg-surface">
      <Link href={`/app/library/albums/${encodeURIComponent(album.id)}?type=track`} className="block min-w-0">
        {album.artworkUrl ? <Artwork track={{ artworkUrl: album.artworkUrl }} className="aspect-square w-full rounded-md shadow-raised" />
          : <span className="grid aspect-square w-full place-items-center rounded-md bg-elevated text-muted shadow-raised"><Disc3 className="size-10" aria-hidden /></span>}
        <span className="mt-3 block truncate font-semibold hover:underline">{album.title}</span>
        <span className="mt-1 block truncate text-sm text-muted">Album · {album.artist}</span>
      </Link>
    </li>)}
  </ul>;
}
