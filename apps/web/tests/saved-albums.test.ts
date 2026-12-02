import assert from "node:assert/strict";
import test from "node:test";
import { MusicError } from "@mint/core/music";
import type { CatalogCollectionResponse } from "../src/lib/music-requests";
import { followSavedAlbum, importAlbumSongs, type AlbumImportDeps } from "../src/lib/saved-albums";

const song = (token: string, existing: { playable: boolean } | null = null) => ({ token, existing });
const album = (items: ReturnType<typeof song>[], songs: ReturnType<typeof song>[] = [], status = "complete") =>
  ({ items, songs, completeness: { status } }) as unknown as CatalogCollectionResponse;

function deps(found: CatalogCollectionResponse, request: AlbumImportDeps["request"]) {
  const enqueued: string[] = [];
  return { enqueued, deps: { collection: async () => found, request, enqueue: async (trackId: string) => { enqueued.push(trackId); } } };
}

test("saving an album requests every song that is not playable and keeps going past a failed song", async () => {
  const requested: string[] = [];
  const { deps: injected, enqueued } = deps(album([song("a"), song("b", { playable: true }), song("c"), song("d", { playable: false })], [song("e")], "hydrating"),
    async (_user, token) => {
      requested.push(token);
      if (token === "c") throw new MusicError("Conflicting library metadata", 409);
      return { trackId: `t-${token}`, needsQueue: token !== "d" };
    });
  const result = await importAlbumSongs("user", "al_x", injected);
  assert.deepEqual(requested, ["a", "c", "d", "e"]);
  assert.deepEqual(enqueued, ["t-a", "t-e"]);
  assert.deepEqual(result, { queued: 2, importing: 1, failed: 1, hydrating: true });
});

test("reopening a saved album only requests songs the catalog listed since", async () => {
  const requested: string[] = [];
  const { deps: injected } = deps(album([song("old", { playable: false }), song("new")]), async (_user, token) => {
    requested.push(token);
    return { trackId: token, needsQueue: true };
  });
  assert.deepEqual(await importAlbumSongs("user", "al_x", injected, { onlyNew: true }), { queued: 1, importing: 0, failed: 0, hydrating: false });
  assert.deepEqual(requested, ["new"]);
});

test("a saved album keeps queueing songs until the catalog finishes its tracklist", async () => {
  const listings = [
    album([song("a", { playable: false }), song("b")], [], "hydrating"),
    album([song("a", { playable: false }), song("b", { playable: false }), song("c")], [], "complete"),
    album([song("d")]),
  ];
  const requested: string[] = [];
  let calls = 0;
  const injected: AlbumImportDeps = {
    collection: async () => listings[calls++]!,
    request: async (_user, token) => { requested.push(token); return { trackId: token, needsQueue: true }; },
    enqueue: async () => {},
  };
  await followSavedAlbum("user", "al_x", injected, { sleep: async () => {}, saved: async () => true });
  assert.equal(calls, 2);
  assert.deepEqual(requested, ["b", "c"]);
});

test("unsaving an album stops its follow-up", async () => {
  let calls = 0;
  const injected: AlbumImportDeps = {
    collection: async () => { calls++; return album([song("a")], [], "hydrating"); },
    request: async () => ({ trackId: "a", needsQueue: true }), enqueue: async () => {},
  };
  await followSavedAlbum("user", "al_y", injected, { sleep: async () => {}, saved: async () => calls < 1 });
  assert.equal(calls, 1);
});
