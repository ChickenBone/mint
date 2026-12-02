import assert from "node:assert/strict";
import test from "node:test";
import type { CatalogQuery, CollectionList } from "@mint/client";
import { loadLibrary } from "../src/features/your-music/library-model";
import { catalogPage, collectionDetail } from "./helpers/music-fixtures";

test("Your Music retains every library facet, collaborative invitations, folders and pins", async () => {
  const signal = new AbortController().signal;
  const native: CollectionList = {
    collections: [{ ...collectionDetail, role: "editor", pinned: true, folderId: "folder" }],
    folders: [{ id: "folder", userId: collectionDetail.ownerId, title: "Fixture folder" }],
    invitations: [{ id: "invitation", title: "Fixture invitation", owner: "Fixture owner" }],
  };
  const catalog = { ...catalogPage, items: [{ id: "import", type: "playlist" as const, title: "Fixture import", playlistSource: "spotify" as const }] };
  for (const type of ["playlist", "album", "artist", "track"] as const) {
    const calls: CatalogQuery[] = [];
    const result = await loadLibrary({
      collections: async (passed) => { assert.equal(passed, signal); return native; },
      catalog: async (query, passed) => { assert.equal(passed, signal); calls.push(query!); return catalog; },
      savedAlbums: async () => { throw new Error("saved albums are only loaded on the first Albums page"); },
    }, type, 100, signal);
    assert.deepEqual(calls, [{ type, size: 100, start: 100 }]);
    assert.equal(result.native, native);
    assert.equal(result.catalog, catalog);
  }
  await assert.rejects(loadLibrary(null, "playlist", 0, signal), /Sign in/);
});

test("Your Library lists saved albums first and tolerates servers without them", async () => {
  const signal = new AbortController().signal;
  const native: CollectionList = { collections: [], folders: [], invitations: [] };
  const album = { id: "al_fixture", title: "Fixture album", artist: "Fixture artist", artworkUrl: null, savedAt: "2026-01-01T00:00:00.000Z" };
  const api = (savedAlbums: () => Promise<{ albums: typeof album[] }>) => ({
    collections: async () => native, catalog: async () => catalogPage, savedAlbums,
  });
  assert.deepEqual((await loadLibrary(api(async () => ({ albums: [album] })), "album", 0, signal)).savedAlbums, [album]);
  assert.deepEqual((await loadLibrary(api(async () => { throw new Error("404"); }), "album", 0, signal)).savedAlbums, []);
});