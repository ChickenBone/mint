import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { and, eq } from "drizzle-orm";
import { schema } from "@mint/core/db";
import { signToken } from "@mint/core/crypto";
import { catalogCollectionRecordings, catalogRecordingMetadata, groupRecordingVersions, readRequestCatalogSong, readRequestRecording, requestRecording,
  searchCatalogRecordings, searchRecordings, youtubeSource, type RecordingVersionCandidate } from "../src/lib/music-requests";
import { albumPlayerId, artistPlayerId } from "../src/lib/player-protocol";

const catalogSong = (id: string, title = "First Light", artist = "Mint Fixture", album: string | null = "Browser Sessions") => ({
  key: `musicbrainz:global:song:${id}`, source: "musicbrainz", kind: "song", provider_id: id, title, artist, album,
});
function makeCatalogFetcher(rows: ReturnType<typeof catalogSong>[], durationMs = 90_000): typeof fetch {
  return async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/search") return Response.json({ mode: "hybrid",
      results: url.searchParams.get("kind") === "artist" ? [] : rows });
    const key = decodeURIComponent(url.pathname.slice("/v1/entities/".length));
    const entity = rows.find((row) => row.key === key);
    return Response.json({ entity, annotations: { duration_ms: durationMs }, edges: [] });
  };
}

test("recording tokens validate owner, signature, purpose, expiry and signed metadata without a database", () => {
  const secret = process.env.MINT_SIGNING_SECRET;
  process.env.MINT_SIGNING_SECRET = "music-request-fixture-secret-at-least-32-characters";
  try {
    const item = { id: randomUUID(), title: "First Light", artist: "Mint Fixture", album: null, durationSec: 90 };
    const token = signToken("music-request", { userId: "owner", recording: item }, 60000);
    assert.deepEqual(readRequestRecording("owner", token), item);
    assert.throws(() => readRequestRecording("other", token), /expired/);
    assert.throws(() => readRequestRecording("owner", `${token}broken`), /expired/);
    assert.throws(() => readRequestRecording("owner", signToken("other-purpose", { userId: "owner", recording: item }, 60000)), /expired/);
    assert.throws(() => readRequestRecording("owner", signToken("music-request", { userId: "owner", recording: item }, -1000)), /expired/);
    assert.throws(() => readRequestRecording("owner", signToken("music-request", { userId: "owner", recording: { ...item, id: "invalid" } }, 60000)));
  } finally {
    if (secret === undefined) delete process.env.MINT_SIGNING_SECRET; else process.env.MINT_SIGNING_SECRET = secret;
  }
});

test("recording search uses the catalog only and surfaces catalog availability", async () => {
  const id = randomUUID(), env = { MINT_CATALOG_URL: "http://catalog.test" };
  const row = catalogSong(id, "Red Lipstick", "Rihanna", "Talk That Talk"), seen: URL[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input)); seen.push(url);
    if (url.pathname === "/v1/search") return Response.json({ mode: "hybrid", results: [row, row,
      { ...row, provider_id: "not-a-uuid" }, { ...row, provider_id: randomUUID(), artist: "" }] });
    return Response.json({ entity: row, annotations: { duration_ms: 217_400 } });
  };
  const items = await catalogRecordingMetadata("rhianna", { catalog: { env, fetcher } });
  assert.deepEqual(items, [{ id, title: "Red Lipstick", artist: "Rihanna", album: "Talk That Talk", durationSec: 217 }]);
  assert.ok(seen.length > 0 && seen.every((url) => url.origin === env.MINT_CATALOG_URL));
  assert.equal(await catalogRecordingMetadata("rhianna", { catalog: { env: {}, fetcher } }), null,
    "an unconfigured catalog does not trigger an upstream search");
  const empty = async () => Response.json({ mode: "hybrid", results: [] });
  const answer = await searchCatalogRecordings("owner", "rhianna", { catalog: { env, fetcher: empty } });
  assert.deepEqual({ items: answer.items, artists: answer.artists }, { items: [], artists: [] });
  assert.equal(answer.catalog.relevance, "empty");
  const unavailable = await searchCatalogRecordings("owner", "rhianna", {
    catalog: { env, fetcher: async () => new Response(null, { status: 503 }) },
  });
  assert.equal(unavailable.catalog.status, "unavailable");
  assert.deepEqual(unavailable.items, []);
});

test("listener search includes deduplicated catalog-only songs and albums", async () => {
  const env = { MINT_CATALOG_URL: "http://catalog.test" };
  const row = (key: string, source: string, kind: "artist" | "album" | "song", provider_id: string,
    title: string, artist: string, album: string | null = null) =>
    ({ key, source, kind, provider_id, title, artist, album });
  const songs = [
    row("deezer:song:1", "deezer", "song", "1", "Hotline Bling", "Drake", "Views"),
    row("ytmusic:song:1", "ytmusic", "song", "video-1", "Hotline Bling", "Drake", "Views"),
    row("deezer:song:2", "deezer", "song", "2", "POPSTAR (feat. Drake)", "DJ Khaled", "POPSTAR"),
    row("deezer:song:3", "deezer", "song", "3", "POPSTAR (feat. Drake)", "DJ Khaled", "POPSTAR"),
  ];
  const albums = [
    row("ytmusic:album:1", "ytmusic", "album", "album-1", "ICEMAN", "Drake"),
    row("deezer:album:1", "deezer", "album", "album-2", "Care Package", "Drake"),
    row("ytmusic:album:2", "ytmusic", "album", "album-3", "Care Package", "Drake"),
  ];
  const artists = [
    row("ytmusic:artist:1", "ytmusic", "artist", "channel-1", "Drake", "Drake"),
    row("deezer:artist:1", "deezer", "artist", "artist-1", "Drake", ""),
  ];
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const kind = url.searchParams.get("kind");
    const results = kind === "song" ? songs : kind === "album" ? albums : kind === "artist" ? artists : [];
    return Response.json({ mode: "hybrid", has_more: false, results });
  };
  const globalDb = globalThis as unknown as { __mintDb?: unknown }, previousDb = globalDb.__mintDb;
  const secret = process.env.MINT_SIGNING_SECRET;
  globalDb.__mintDb = { db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) } };
  process.env.MINT_SIGNING_SECRET = "music-request-fixture-secret-at-least-32-characters";
  try {
  const answer = await searchCatalogRecordings("owner", "Drake", { catalog: { env, fetcher } });
  assert.deepEqual(answer.songs.map(({ title, artist }) => [title, artist]), [
    ["Hotline Bling", "Drake"], ["POPSTAR (feat. Drake)", "DJ Khaled"],
  ]);
  assert.deepEqual(answer.albums.map(({ title, artist }) => [title, artist]), [
    ["ICEMAN", "Drake"], ["Care Package", "Drake"],
  ]);
  assert.deepEqual(answer.artists.map((artist) => artist.name), ["Drake"]);
  const song = answer.songs[0]!;
  assert.equal(song.id, song.key);
  assert.deepEqual(readRequestCatalogSong("owner", song.token), {
    key: song.key, title: song.title, artist: song.artist, album: song.album, durationSec: null,
  });
  assert.throws(() => readRequestCatalogSong("other", song.token), /expired/);
  assert.throws(() => readRequestRecording("owner", song.token), /expired/, "a provisional song cannot authorize a canonical recording");
  assert.throws(() => readRequestCatalogSong("owner", `${song.token}broken`), /expired/);
  await assert.rejects(requestRecording("other", song.token), /expired/);
  } finally {
    globalDb.__mintDb = previousDb;
    if (secret === undefined) delete process.env.MINT_SIGNING_SECRET; else process.env.MINT_SIGNING_SECRET = secret;
  }
});

test("catalog search collapses duplicate recordings of one song onto its own-album version", async () => {
  const env = { MINT_CATALOG_URL: "http://catalog.test" };
  const [mix, album, single, introA, introB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const song = (id: string, title: string, artist: string) => ({ key: `musicbrainz:global:song:${id}`, source: "musicbrainz", kind: "song",
    provider_id: id, title, artist, album: "" });
  const albumRow = (key: string, title: string, artist: string) => ({ key, source: "musicbrainz", kind: "album", provider_id: key, title, artist, album: "" });
  const albums: Record<string, ReturnType<typeof albumRow>> = {
    "mb:album:mix": albumRow("mb:album:mix", "Big Tree Energy Radio, Vol. 1", "Disclosure"),
    "mb:album:lost": albumRow("mb:album:lost", "The Lost Boy", "YBN Cordae"),
    "mb:album:single": albumRow("mb:album:single", "RNP", "YBN Cordae feat. Anderson .Paak"),
    "mb:album:first": albumRow("mb:album:first", "First Album", "Mint Fixture"),
    "mb:album:second": albumRow("mb:album:second", "Second Album", "Mint Fixture"),
  };
  const songs = [song(mix, "RNP", "YBN Cordae feat. Anderson .Paak"), song(single, "RNP", "YBN Cordae feat. Anderson .Paak"),
    song(album, "RNP", "YBN Cordae feat. Anderson .Paak"), song(introA, "Intro", "Mint Fixture"), song(introB, "Intro", "Mint Fixture")];
  const links: Record<string, { artists: string[]; albums: string[]; ms?: number }> = {
    [mix]: { artists: ["a:cordae", "a:paak"], albums: [], ms: 176_000 },
    [single]: { artists: ["a:cordae", "a:paak"], albums: ["mb:album:single", "mb:album:lost"], ms: 176_000 },
    [album]: { artists: ["a:cordae", "a:paak"], albums: ["mb:album:lost"], ms: 176_000 },
    [introA]: { artists: ["a:mint"], albums: ["mb:album:first"] },
    [introB]: { artists: ["a:mint"], albums: ["mb:album:second"] },
  };
  const fetcher = (async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/search") return Response.json({ mode: "hybrid", results: songs });
    const key = decodeURIComponent(url.pathname.slice("/v1/entities/".length));
    if (albums[key]) return Response.json({ entity: albums[key] });
    const entity = songs.find((item) => item.key === key)!, link = links[entity.provider_id]!;
    return Response.json({ entity, annotations: link.ms ? { duration_ms: link.ms } : {}, edges: [
      ...link.artists.map((target) => ({ source: key, target, relation: "artist" })),
      ...link.albums.map((target) => ({ source: key, target, relation: "album" }))] });
  }) as typeof fetch;
  const items = await catalogRecordingMetadata("rnp", { catalog: { env, fetcher } });
  assert.deepEqual(items?.map((item) => [item.id, item.album]), [[single, "The Lost Boy"], [introA, "First Album"], [introB, "Second Album"]],
    "compatible recordings with a missing album fold into the own-album version; distinct albums stay apart");
  links[mix]!.ms = 166_000;
  const globalDb = globalThis as unknown as { __mintDb?: unknown }, previous = globalDb.__mintDb;
  const secret = process.env.MINT_SIGNING_SECRET;
  globalDb.__mintDb = { db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) } };
  process.env.MINT_SIGNING_SECRET = "music-request-fixture-secret-at-least-32-characters";
  try {
    const answer = await searchCatalogRecordings("owner", "rnp", { catalog: { env, fetcher } });
    assert.deepEqual(answer.items.map((item) => item.id), [mix, single, introA, introB]);
    assert.deepEqual(answer.results.map((row) => row.recording.id), [mix, single, introA, introB],
      "the relevant conflicting-length version remains visible through the search response");
  } finally {
    globalDb.__mintDb = previous;
    if (secret === undefined) delete process.env.MINT_SIGNING_SECRET; else process.env.MINT_SIGNING_SECRET = secret;
  }
});

test("recording groups preserve explicit version and duration conflicts without transitive unknown-length bridges", () => {
  const album = { key: "album:one", source: "musicbrainz", title: "First Album", artist: "Fixture Artist" };
  const otherAlbum = { key: "album:two", source: "musicbrainz", title: "First Album (Deluxe)", artist: "Fixture Artist" };
  const compilation = { key: "album:compilation", source: "musicbrainz", title: "Compilation", artist: "Various Artists" };
  const candidate = (id: string, durationSec: number | null, albums: typeof album[], title = "Song",
    artistKeys = ["artist:fixture"]): RecordingVersionCandidate => ({
    item: { id, title, artist: "Fixture Artist", album: null, durationSec }, artistKeys, albums,
  });
  const [original, unknown, compatible, long, bridge, edition, compilationCut, noAlbum, loose, live, remaster] =
    Array.from({ length: 11 }, () => randomUUID());
  const groups = groupRecordingVersions([
    candidate(original!, 180, [album]), candidate(unknown!, null, [album]), candidate(compatible!, 182.5, [album]),
    candidate(long!, 240, [album]), candidate(bridge!, 180, [album, otherAlbum]), candidate(edition!, 180, [otherAlbum]),
    candidate(compilationCut!, 180, [compilation]), candidate(noAlbum!, 180, []), candidate(loose!, null, []),
    candidate(live!, 180, [album], "Song (feat. Guest live)"),
    candidate(remaster!, 180, [album], "Song (feat. Guest remastered)"),
  ]).map((group) => group.map((item) => item.id));
  const originalGroup = groups.find((group) => group.includes(original!))!;
  assert.ok([compatible, bridge, noAlbum].every((id) => originalGroup.includes(id!)));
  assert.ok([unknown, long, edition, compilationCut, loose, live, remaster].every((id) => !originalGroup.includes(id!)));
  assert.ok(groups.find((group) => group.includes(long!))!.every((id) => id !== original && id !== compatible),
    "a missing duration cannot bridge known incompatible durations");
  assert.ok(!originalGroup.includes(edition!), "a multi-album candidate cannot merge distinct album identities");

  const sameTitle = [candidate(randomUUID(), 180, [], "Name only", []), candidate(randomUUID(), 180, [], "Name only", [])];
  assert.equal(groupRecordingVersions(sameTitle).length, 2, "names and equal durations without a graph identity are insufficient");
  const exactId = randomUUID();
  const exact = groupRecordingVersions([candidate(exactId, 180, [album]), candidate(exactId, null, [otherAlbum]),
    candidate(exactId, 240, [album])]);
  assert.deepEqual(exact.map((group) => group.length), [2, 1],
    "only an exact link permits incomplete duration or album metadata, never a known duration conflict");
  const first = candidate(randomUUID(), 180, []), second = candidate(randomUUID(), 180, []);
  first.item.album = "First Album"; second.item.album = "First Album (Deluxe)";
  assert.equal(groupRecordingVersions([first, second]).length, 2, "known album edition metadata cannot be disregarded");
  const labelled = candidate(randomUUID(), 180, [album]);
  labelled.item.album = "First Album (Live)";
  assert.equal(groupRecordingVersions([labelled])[0]![0]!.album, labelled.item.album,
    "a graph album must not overwrite an explicitly labelled edition");
  const credited = candidate(randomUUID(), 180, [album], "Song (feat. Guest)");
  const otherCredit = candidate(randomUUID(), 180, [album], "Song (feat. Other)");
  const wrongArtist = candidate(randomUUID(), 180, [album], "Song (feat. Guest)");
  wrongArtist.item.artist = "Different Artist";
  assert.equal(groupRecordingVersions([credited, otherCredit, wrongArtist]).length, 3,
    "matching artist keys cannot override explicit title or artist conflicts");
});

test("artist collection keeps unrelated recordings and omits unrepresentable album-name collisions", async () => {
  const env = { MINT_CATALOG_URL: "http://catalog.test" }, artist = "Fixture Artist";
  const [ownedAlbumId, sameNameId, liveId, uniqueId, twinAId, twinBId, unknownId] =
    Array.from({ length: 7 }, () => randomUUID());
  const album = (id: string, title: string) => ({ key: `musicbrainz:global:album:${id}`, source: "musicbrainz",
    kind: "album", provider_id: id, title, artist, album: null });
  const albums = [album(ownedAlbumId!, "Same Name"), album(sameNameId!, "Same Name"), album(liveId!, "Same Name (Live)"),
    album(uniqueId!, "Unique"), album(twinAId!, "Catalog Twin"), album(twinBId!, "Catalog Twin"), album(unknownId!, "Unknown Local")];
  const [playedId, alternateId, conflictId, orphanId] = Array.from({ length: 4 }, () => randomUUID());
  const song = (id: string, title: string, albumTitle: string | null) => ({ key: `musicbrainz:global:song:${id}`,
    source: "musicbrainz", kind: "song", provider_id: id, title, artist, album: albumTitle });
  const played = song(playedId!, "Shared Song", "Same Name"), alternate = song(alternateId!, "Shared Song", "Same Name");
  const conflict = song(conflictId!, "Conflict Song", null), orphan = song(orphanId!, "Orphan Song", null);
  const songs = [played, alternate, conflict, orphan];
  const unrelated = { key: "ytmusic:global:song:unrelated", source: "ytmusic", kind: "song", provider_id: "unrelated",
    title: "Orphan Song", artist, album: "Unrelated Album" };
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/search") return Response.json({ mode: "hybrid",
      results: url.searchParams.get("kind") === "album" ? albums : [...songs, unrelated] });
    const key = decodeURIComponent(url.pathname.slice("/v1/entities/".length));
    const selectedAlbum = albums.find((item) => item.key === key);
    if (selectedAlbum) return Response.json({ entity: selectedAlbum });
    const selected = songs.find((item) => item.key === key)!;
    return Response.json({ entity: selected, annotations: { duration_ms: 180_000 }, edges: [
      { source: key, target: "artist:fixture", relation: "artist" },
      ...([played.key, alternate.key].includes(key) ? [{ source: key, target: albums[0]!.key, relation: "album" }] : []),
    ] });
  };
  const globalDb = globalThis as unknown as { __mintDb?: unknown }, previous = globalDb.__mintDb;
  const secret = process.env.MINT_SIGNING_SECRET;
  const playable = { id: randomUUID(), recordingId: playedId!, title: "Shared Song", artist, durationSec: 180,
    stage: "ready", error: null, detail: null, playable: true };
  const mismatched = { ...playable, id: randomUUID(), recordingId: conflictId!, title: "Another Song" };
  globalDb.__mintDb = { db: { select: (selection: Record<string, unknown>) => ({ from: () => ({ where: () => ({
    limit: async () => "recordingId" in selection ? [playable, mismatched] :
      [{ album: "Same Name", releaseGroupId: ownedAlbumId }, { album: "Unknown Local", releaseGroupId: null }],
  }) }) }) } };
  process.env.MINT_SIGNING_SECRET = "music-request-fixture-secret-at-least-32-characters";
  try {
    const result = await catalogCollectionRecordings("owner", artistPlayerId(artist), { catalog: { env, fetcher } });
    assert.deepEqual(result.items.map((item) => item.id), [alternateId, conflictId, orphanId]);
    assert.equal(result.items.find((item) => item.id === conflictId)!.existing, null);
    assert.equal(result.items.find((item) => item.id === orphanId)!.album, null,
      "an unrelated same-title provider row must not supply album metadata");
    assert.deepEqual(result.albums.map((item) => [item.title, item.verifiedReleaseGroupId]), [
      ["Same Name (Live)", liveId], ["Unique", uniqueId],
    ]);
    assert.equal(new Set(result.albums.map((item) => item.id)).size, result.albums.length,
      "different same-name release groups cannot create duplicate legacy destinations");
  } finally {
    globalDb.__mintDb = previous;
    if (secret === undefined) delete process.env.MINT_SIGNING_SECRET; else process.env.MINT_SIGNING_SECRET = secret;
  }
});

test("album pages preserve edition labels and do not combine same-name release groups", async () => {
  const env = { MINT_CATALOG_URL: "http://catalog.test" }, artist = "Fixture Artist";
  const album = (id: string, title: string) => ({ key: `musicbrainz:global:album:${id}`, source: "musicbrainz",
    kind: "album", provider_id: id, title, artist, album: null });
  const song = (id: string, title: string, albumTitle: string) => ({ key: `musicbrainz:global:song:${id}`,
    source: "musicbrainz", kind: "song", provider_id: id, title, artist, album: albumTitle });
  const standard = album(randomUUID(), "Fixture Album"), live = album(randomUUID(), "Fixture Album (Live)");
  const otherLive = album(randomUUID(), "Fixture Album (Live)");
  const studioSong = song(randomUUID(), "Studio Cut", standard.title), liveSong = song(randomUUID(), "Live Cut", live.title);
  let ambiguous = false, searches = 0;
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/search") {
      searches++;
      return Response.json({ mode: "hybrid", results: url.searchParams.get("kind") === "album"
        ? [standard, live, ...(ambiguous ? [otherLive] : [])] : [studioSong, liveSong] });
    }
    const key = decodeURIComponent(url.pathname.slice("/v1/entities/".length));
    const selectedAlbum = [standard, live, otherLive].find((item) => item.key === key);
    if (selectedAlbum) return Response.json({ entity: selectedAlbum, edges: [{ source: selectedAlbum.key === standard.key
      ? studioSong.key : liveSong.key, target: key, relation: "album" }] });
    const selectedSong = [studioSong, liveSong].find((item) => item.key === key)!;
    return Response.json({ entity: selectedSong, annotations: { duration_ms: 180_000 }, edges: [
      { source: key, target: selectedSong.key === studioSong.key ? standard.key : live.key, relation: "album" },
    ] });
  };
  const globalDb = globalThis as unknown as { __mintDb?: unknown }, previous = globalDb.__mintDb;
  const secret = process.env.MINT_SIGNING_SECRET;
  let owned: Array<{ album: string; releaseGroupId: string | null }> = [], localIds: Array<{ id: string }> = [];
  globalDb.__mintDb = { db: {
    select: (selection: Record<string, unknown>) => ({ from: () => ({ where: () => ({
      limit: async () => "recordingId" in selection ? [] : owned,
    }) }) }),
    execute: async () => ({ rows: localIds }),
  } };
  process.env.MINT_SIGNING_SECRET = "music-request-fixture-secret-at-least-32-characters";
  try {
    const id = albumPlayerId(artist, live.title);
    const result = await catalogCollectionRecordings("owner", id, { catalog: { env, fetcher } });
    assert.deepEqual(result.items.map((item) => item.id), [liveSong.provider_id], "studio album songs do not leak into a live edition");
    ambiguous = true; searches = 0;
    const collision = await catalogCollectionRecordings("owner", id, { catalog: { env, fetcher } });
    assert.deepEqual(collision.items, [], "a name-only route cannot select either distinct release group safely");
    assert.equal(searches, 1, "an ambiguous album must not fall back to a name-only recording search");
    owned = [{ album: live.title, releaseGroupId: live.provider_id }];
    localIds = [{ id: live.provider_id }];
    const verified = await catalogCollectionRecordings("owner", id, { catalog: { env, fetcher } });
    assert.deepEqual(verified.items.map((item) => item.id), [liveSong.provider_id],
      "a verified local release group selects only its exact catalog identity");
    localIds = [];
    assert.deepEqual((await catalogCollectionRecordings("owner", id, { catalog: { env, fetcher } })).items, [],
      "a local album without a verified release group cannot borrow a name-matched catalog album");
    localIds = [{ id: live.provider_id }, { id: otherLive.provider_id }];
    assert.deepEqual((await catalogCollectionRecordings("owner", id, { catalog: { env, fetcher } })).items, [],
      "multiple local release groups remain ambiguous");
  } finally {
    globalDb.__mintDb = previous;
    if (secret === undefined) delete process.env.MINT_SIGNING_SECRET; else process.env.MINT_SIGNING_SECRET = secret;
  }
});

test("collections list catalog songs without MusicBrainz IDs, even beside owned songs lacking a release group", async () => {
  const env = { MINT_CATALOG_URL: "http://catalog.test" }, artist = "Fixture Artist", title = "Provider Album";
  const mbAlbum = { key: `musicbrainz:global:album:${randomUUID()}`, source: "musicbrainz", kind: "album",
    provider_id: "mb", title, artist, album: null };
  const listing = { key: "deezer:global:album:1", source: "deezer", kind: "album", provider_id: "1", title, artist, album: null };
  const song = (id: number, name: string) => ({ key: `deezer:global:song:${id}`, source: "deezer", kind: "song",
    provider_id: String(id), title: name, artist, album: title });
  const songs = [song(1, "Owned Song"), song(2, "Missing Song (feat. Guest)"), song(3, "Another Missing")];
  const elsewhere = { ...song(4, "Owned Song"), album: "Other Album" };
  const bootleg = { ...mbAlbum, key: `musicbrainz:global:album:${randomUUID()}`, title: "Bootleg Tape" };
  const explicit = { ...listing, key: "deezer:global:album:2", provider_id: "2", title: "Second Album" };
  const clean = { ...explicit, key: "deezer:global:album:3", provider_id: "3" };
  const lookedUp: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/search") return Response.json({ mode: "hybrid",
      results: url.searchParams.get("kind") === "album" ? [mbAlbum, listing, bootleg, explicit, clean] : [...songs, elsewhere] });
    const key = decodeURIComponent(url.pathname.slice("/v1/entities/".length));
    lookedUp.push(key);
    if (key === mbAlbum.key) return Response.json({ entity: mbAlbum });
    if (key === listing.key) return Response.json({ entity: listing,
      edges: songs.map((item) => ({ source: item.key, target: key, relation: "album" })) });
    if (key === elsewhere.key) return Response.json({ entity: elsewhere });
    return Response.json({ entity: songs.find((item) => item.key === key)!,
      edges: [{ source: key, target: listing.key, relation: "album" }] });
  };
  const globalDb = globalThis as unknown as { __mintDb?: unknown }, previous = globalDb.__mintDb;
  const secret = process.env.MINT_SIGNING_SECRET;
  globalDb.__mintDb = { db: {
    select: (selection: Record<string, unknown>) => ({ from: () => ({ where: () => ({
      limit: async () => "recordingId" in selection ? [] : [{ album: title, releaseGroupId: null, title: "Owned Song" }],
    }) }) }),
    execute: async () => ({ rows: [] }),
  } };
  process.env.MINT_SIGNING_SECRET = "music-request-fixture-secret-at-least-32-characters";
  try {
    const albumPage = await catalogCollectionRecordings("owner", albumPlayerId(artist, title), { catalog: { env, fetcher } });
    assert.deepEqual(albumPage.songs.map((item) => item.id), [songs[1]!.key, songs[2]!.key],
      "an owned song without a release group must not hide the rest of its album");
    assert.equal(readRequestCatalogSong("owner", albumPage.songs[0]!.token).key, songs[1]!.key);
    assert.ok(!lookedUp.includes(mbAlbum.key), "a streaming listing is used without consulting the MusicBrainz album");
    const artistPage = await catalogCollectionRecordings("owner", artistPlayerId(artist), { catalog: { env, fetcher } });
    assert.deepEqual(artistPage.songs.map((item) => item.id), [songs[1]!.key, songs[2]!.key, elsewhere.key],
      "only the owned album's copy is hidden; the same title on another album stays requestable");
    assert.deepEqual(artistPage.albums.map((item) => item.title), ["Second Album"],
      "artist pages list streaming albums once per title and hide MusicBrainz-only releases");
  } finally {
    globalDb.__mintDb = previous;
    if (secret === undefined) delete process.env.MINT_SIGNING_SECRET; else process.env.MINT_SIGNING_SECRET = secret;
  }
});

test("album pages hydrate the catalog listing and report source track order and completeness", async () => {
  const env = { MINT_CATALOG_URL: "http://catalog.test", CATALOG_DEMAND_TOKEN: "d".repeat(40) };
  const artist = "Fixture Artist", title = "Ordered Album";
  const listing = { key: "deezer:global:album:7", source: "deezer", kind: "album", provider_id: "7", title, artist, album: null };
  const song = (id: number, name: string) => ({ key: `deezer:global:song:${id}`, source: "deezer", kind: "song",
    provider_id: String(id), title: name, artist, album: title });
  // Keys sort differently from the album's track order.
  const tracks = [song(9, "Opening"), song(1, "Second"), song(5, "Closing")];
  const hydrateBodies: unknown[] = [];
  let sibling: "none" | "complete" | "editions" = "none";
  const other = { ...listing, key: "ytmusic:global:album:x", source: "ytmusic", provider_id: "x" };
  // A release-group listing spans editions: two recordings of "Opening" with different lengths.
  const editions = [randomUUID(), randomUUID()].map((id, index) => ({ key: `musicbrainz:global:song:${id}`, source: "musicbrainz",
    kind: "song", provider_id: id, title: "Opening", artist, album: title, duration_ms: 200_000 + index * 120_000 }));
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/search") return Response.json({ mode: "hybrid",
      results: url.searchParams.get("kind") === "album" ? sibling === "none" ? [listing] : [listing, other] : [] });
    if (url.pathname === "/v1/albums/hydrate") {
      hydrateBodies.push(JSON.parse(String(init?.body)));
      const hydrating = { key: listing.key, source: "deezer", title, artist, url: null,
        expected: 4, observed: 3, status: "hydrating", tracks_truncated: false,
        tracks: tracks.map((item, index) => ({ ...item, url: null, disc: 1, position: index + 1, duration_ms: 200_000 })) };
      // A complete listing of the same album with its own copies, listing "Closing" before "Opening".
      const complete = { ...hydrating, key: other.key, source: "ytmusic", expected: 2, observed: 2, status: "complete",
        tracks: [tracks[2]!, tracks[0]!].map((item, index) => ({ ...item, key: `ytmusic:global:song:${index}`, source: "ytmusic",
          url: null, disc: 1, position: index + 1, duration_ms: 200_000 })) };
      const releaseGroup = { ...hydrating, key: `musicbrainz:global:album:${randomUUID()}`, source: "musicbrainz", expected: null,
        observed: 2, status: "complete", tracks: editions.map((item) => ({ ...item, url: null, disc: 1, position: 1 })) };
      return Response.json({ missing: [], albums: sibling === "none" ? [hydrating] : sibling === "complete"
        ? [hydrating, complete] : [hydrating, releaseGroup] });
    }
    const key = decodeURIComponent(url.pathname.slice("/v1/entities/".length));
    const edition = editions.find((item) => item.key === key);
    if (edition) return Response.json({ entity: edition, annotations: { duration_ms: edition.duration_ms },
      edges: [{ source: key, target: listing.key, relation: "album" }] });
    return Response.json({ entity: tracks.find((item) => item.key === key)!,
      edges: [{ source: key, target: listing.key, relation: "album" }] });
  };
  const globalDb = globalThis as unknown as { __mintDb?: unknown }, previous = globalDb.__mintDb;
  const secret = process.env.MINT_SIGNING_SECRET;
  let owned: Array<{ id: string; album: string; releaseGroupId: string | null; title: string }> = [];
  globalDb.__mintDb = { db: {
    select: (selection: object) => ({ from: () => ({ where: () => ({ limit: async () => "releaseGroupId" in selection ? owned : [] }) }) }),
    execute: async () => ({ rows: [] }),
  } };
  process.env.MINT_SIGNING_SECRET = "music-request-fixture-secret-at-least-32-characters";
  try {
    const page = await catalogCollectionRecordings("owner", albumPlayerId(artist, title), { catalog: { env, fetcher }, hydrateWaitMs: 0 });
    assert.deepEqual(hydrateBodies, [{ keys: [listing.key], wait_ms: 0 }]);
    assert.deepEqual(page.order, tracks.map((item) => item.key), "rows follow the source's track positions");
    assert.deepEqual(page.completeness, { status: "hydrating", expected: 4, observed: 3 });
    owned = [{ id: "tr_owned_second", album: title, releaseGroupId: null, title: "Second" }];
    const withOwned = await catalogCollectionRecordings("owner", albumPlayerId(artist, title), { catalog: { env, fetcher }, hydrateWaitMs: 0 });
    assert.deepEqual(withOwned.order, [tracks[0]!.key, "tr_owned_second", tracks[2]!.key],
      "an owned song takes its catalog position, replacing the catalog row, so the album reads as one ordered list");
    owned = [];
    sibling = "complete";
    const settled = await catalogCollectionRecordings("owner", albumPlayerId(artist, title), { catalog: { env, fetcher }, hydrateWaitMs: 0 });
    assert.deepEqual(settled.completeness, { status: "complete", expected: 2, observed: 2 },
      "a complete listing settles the album even while another edition is still hydrating");
    assert.deepEqual(settled.order, [tracks[2]!.key, tracks[0]!.key, tracks[1]!.key],
      "the complete listing sets the order and copies of its songs share their rank");
    sibling = "editions";
    const merged = await catalogCollectionRecordings("owner", albumPlayerId(artist, title), { catalog: { env, fetcher }, hydrateWaitMs: 0 });
    assert.deepEqual([...merged.items, ...merged.songs].map((item) => item.title).sort(), ["Closing", "Opening", "Second"],
      "an album page lists each song once, not every edition's recording");
  } finally {
    globalDb.__mintDb = previous;
    if (secret === undefined) delete process.env.MINT_SIGNING_SECRET; else process.env.MINT_SIGNING_SECRET = secret;
  }
});

test("graph-only album tracks require shared release evidence before binding a recording", async () => {
  const env = { MINT_CATALOG_URL: "http://catalog.test" }, artist = "Fixture Artist";
  // Streaming listings stay keyed; recording binding applies only to other graph sources.
  const album = { key: "discogs:global:album:one", source: "discogs", kind: "album", provider_id: "one",
    title: "Fixture Album", artist, album: null };
  const otherAlbum = { ...album, key: "discogs:global:album:other", provider_id: "other", title: "Other Album" };
  const graphSong = { key: "discogs:global:song:one", source: "discogs", kind: "song", provider_id: "one",
    title: "Fixture Song", artist, album: album.title };
  const identified = Array.from({ length: 2 }, () => {
    const id = randomUUID();
    return { key: `musicbrainz:global:song:${id}`, source: "musicbrainz", kind: "song", provider_id: id,
      title: graphSong.title, artist, album: album.title };
  });
  const extraId = randomUUID(), extra = { ...identified[0]!, key: `musicbrainz:global:song:${extraId}`, provider_id: extraId };
  let mode: "match" | "unlinked" | "ambiguous" | "stale" | "missing" | "many" | "more" = "match";
  let candidateLookups = 0;
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/search") {
      if (url.searchParams.get("kind") === "album") return Response.json({ mode: "hybrid", results: [album] });
      const isArtistFallback = url.searchParams.get("q") === artist;
      return Response.json({ mode: "hybrid", has_more: mode === "more",
        results: isArtistFallback && mode !== "unlinked" ? [] : mode === "many" ? [...identified, extra] : identified });
    }
    const key = decodeURIComponent(url.pathname.slice("/v1/entities/".length));
    if (key === album.key) return Response.json({ entity: album, edges: [{ source: graphSong.key, target: key, relation: "album" }] });
    if (key === otherAlbum.key) return Response.json({ entity: otherAlbum });
    if (identified.some((item) => item.key === key) || key === extra.key) candidateLookups++;
    const original = [graphSong, ...identified].find((item) => item.key === key)!;
    const selected = mode === "stale" && key === identified[0]!.key ? { ...original, title: `${original.title} (Live)` } : original;
    const shared = selected.key === graphSong.key || mode !== "unlinked";
    const duration = selected.key === identified[1]!.key && mode !== "ambiguous" ? 240_000 : 180_000;
    return Response.json({ entity: selected, annotations: mode === "missing" && key === graphSong.key ? {} : { duration_ms: duration }, edges: [
      { source: key, target: shared ? album.key : otherAlbum.key, relation: "album" },
      ...(key === graphSong.key && mode === "unlinked" ? [{ source: key, target: otherAlbum.key, relation: "album" }] : []),
    ] });
  };
  const globalDb = globalThis as unknown as { __mintDb?: unknown }, previous = globalDb.__mintDb;
  const secret = process.env.MINT_SIGNING_SECRET;
  globalDb.__mintDb = { db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) } };
  process.env.MINT_SIGNING_SECRET = "music-request-fixture-secret-at-least-32-characters";
  try {
    const id = albumPlayerId(artist, album.title);
    const search = () => catalogCollectionRecordings("owner", id, { catalog: { env, fetcher } });
    assert.deepEqual((await search()).items.map((item) => item.id), [identified[0]!.provider_id],
      "a shared album edge and compatible duration identify the candidate");
    mode = "unlinked";
    assert.deepEqual((await search()).items, [], "a shared edge to a different album cannot bind a recording to this album");
    mode = "ambiguous";
    assert.deepEqual((await search()).items, [], "two compatible recording identities must not be arbitrarily attached");
    mode = "stale";
    assert.deepEqual((await search()).items, [], "conflicting detail metadata cannot validate a stale search row");
    mode = "missing";
    assert.deepEqual((await search()).items, [], "an unlinked provider row needs duration evidence");
    for (mode of ["many", "more"] as const) {
      candidateLookups = 0;
      assert.deepEqual((await search()).items, [], "large or incomplete candidate sets are not guessed");
      assert.equal(candidateLookups, 0, "ambiguous sets do not trigger unbounded detail lookups");
    }
  } finally {
    globalDb.__mintDb = previous;
    if (secret === undefined) delete process.env.MINT_SIGNING_SECRET; else process.env.MINT_SIGNING_SECRET = secret;
  }
});

test("pinned recording sources fail closed before any database write when metadata or audio safety is missing", async () => {
  const previous = process.env.MINT_SIGNING_SECRET, savedFlag = process.env.YOUTUBE_SCRAPE_AUTHORIZED;
  process.env.MINT_SIGNING_SECRET = "music-request-fixture-secret-at-least-32-characters";
  try {
    const item = { id: randomUUID(), title: "First Light", artist: "Mint Fixture", album: null, durationSec: 181 };
    const token = signToken("music-request", { userId: "owner", recording: item }, 60000);
    const video = { id: "fixture0001", title: "Mint Fixture - First Light (Official Audio)", channel: "Mint Fixture", durationSec: 176, rank: 0 };
    const run = (sourceReader: Parameters<typeof requestRecording>[4]) =>
      requestRecording("owner", token, "https://youtu.be/fixture0001", undefined, sourceReader);
    process.env.YOUTUBE_SCRAPE_AUTHORIZED = "false";
    await assert.rejects(run(async () => null), /Link YouTube/);
    process.env.YOUTUBE_SCRAPE_AUTHORIZED = "true";
    await assert.rejects(run(async () => null), (error: Error) =>
      /metadata is unavailable/.test(error.message) && !/Link YouTube/.test(error.message));
    await assert.rejects(run(async () => ({ ...video, title: "Mint Fixture - First Light (Official Music Video)", durationSec: 181 })), /music videos are not allowed/);
    await assert.rejects(run(async () => ({ ...video, durationSec: 242 })), /duration mismatch/);
    await assert.rejects(run(async () => ({ ...video, durationSec: null })), /missing length evidence/);
    await assert.rejects(run(async () => ({ ...video, title: "Mint Fixture - First Light", channel: "Unrelated Channel" })), /duration mismatch/);
    await assert.rejects(run(async () => ({ ...video, title: "Other Artist - Other Song (Official Audio)", channel: "Fictional Label" })), /identity mismatch/);
    await assert.rejects(run(async () => { throw new Error("YouTube transient provider failure"); }), /transient provider failure/);
  } finally {
    if (previous === undefined) delete process.env.MINT_SIGNING_SECRET; else process.env.MINT_SIGNING_SECRET = previous;
    if (savedFlag === undefined) delete process.env.YOUTUBE_SCRAPE_AUTHORIZED; else process.env.YOUTUBE_SCRAPE_AUTHORIZED = savedFlag;
  }
});

test("catalog metadata resolves local status and signs for each account without acquiring tracks", async () => {
  const id = randomUUID(), row = catalogSong(id), globalDb = globalThis as unknown as { __mintDb?: unknown };
  const previous = globalDb.__mintDb, secret = process.env.MINT_SIGNING_SECRET;
  let local: Array<{ id: string; recordingId: string; title: string; artist: string; durationSec: number | null;
    stage: "ready"; error: null; detail: null; playable: boolean }> = [];
  let reads = 0, fetches = 0;
  globalDb.__mintDb = { db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => { reads++; return local; } }) }) }),
  } };
  process.env.MINT_SIGNING_SECRET = "music-request-fixture-secret-at-least-32-characters";
  try {
    const fetcher: typeof fetch = async (input) => { fetches++; return makeCatalogFetcher([row])(input); };
    const options = { catalog: { env: { MINT_CATALOG_URL: "http://catalog.test" }, fetcher } };
    const first = await searchRecordings("owner", "fixture", options);
    assert.equal(first[0]!.existing, null);
    assert.equal(readRequestRecording("owner", first[0]!.token).id, id);
    local = [{ id: randomUUID(), recordingId: id, title: "First Light",
      artist: "Mint Fixture", durationSec: 90,
      stage: "ready", error: null, detail: null, playable: false }];
    const second = await searchRecordings("other", "fixture", options);
    assert.equal(second[0]!.existing?.playable, false);
    assert.equal(readRequestRecording("other", second[0]!.token).id, id);
    assert.throws(() => readRequestRecording("owner", second[0]!.token), /expired/);
    local = [{ ...local[0]!, playable: true }];
    assert.equal((await searchRecordings("owner", "fixture", options))[0]!.existing?.playable, true);
    for (const conflict of [{ title: "First Light (Live)" }, { artist: "Different Artist" }, { durationSec: 93 }]) {
      local = [{ ...local[0]!, title: "First Light", artist: "Mint Fixture", durationSec: 90, ...conflict }];
      assert.equal((await searchRecordings("owner", "fixture", options))[0]!.existing, null,
        "an exact MBID does not hide a known title, artist or duration conflict");
    }
    local = [{ ...local[0]!, title: "First Light", artist: "Mint Fixture", durationSec: null }];
    assert.equal((await searchRecordings("owner", "fixture", options))[0]!.existing?.playable, true,
      "missing duration does not veto an otherwise compatible exact link");
    assert.equal(fetches, 14); assert.equal(reads, 7);
  } finally {
    globalDb.__mintDb = previous;
    if (secret === undefined) delete process.env.MINT_SIGNING_SECRET; else process.env.MINT_SIGNING_SECRET = secret;
  }
});

test("manual sources accept only HTTPS video identities", () => {
  assert.equal(youtubeSource("https://music.youtube.com/watch?v=abcdefghijk&list=example"), "abcdefghijk");
  assert.equal(youtubeSource("https://youtu.be/abcdefghijk?t=12"), "abcdefghijk");
  assert.equal(youtubeSource(""), null);
  for (const value of ["http://youtube.com/watch?v=abcdefghijk", "https://youtube.com.evil.test/watch?v=abcdefghijk",
    "https://youtube.com@evil.test/watch?v=abcdefghijk", "https://youtube.com/playlist?list=abcdefghijk", "https://youtu.be/short"]) {
    assert.throws(() => youtubeSource(value), /YouTube/);
  }
});

const url = process.env.MUSIC_TEST_DATABASE_URL;
test("signed recording requests are account-bound, duplicate-safe, retriable and separate from YouTube likes", { skip: !url && "Set MUSIC_TEST_DATABASE_URL" }, async () => {
  const namespace = `requests_${randomUUID().replaceAll("-", "")}`, admin = new pg.Pool({ connectionString: url, max: 1 });
  await admin.query(`create schema "${namespace}"`);
  const pool = new pg.Pool({ connectionString: url, max: 4, options: `-c search_path=${namespace},public` });
  const db = drizzle(pool, { schema }), globalDb = globalThis as unknown as { __mintDb?: { db: typeof db; pool: pg.Pool } };
  const previous = globalDb.__mintDb, secret = process.env.MINT_SIGNING_SECRET;
  globalDb.__mintDb = { db, pool }; process.env.MINT_SIGNING_SECRET = "music-request-fixture-secret-at-least-32-characters";
  try {
    for (const name of ["0000_init", "0001_workers", "0002_drop_previews", "0003_track_artwork_url", "0004_existing_library", "0009_playback_scale", "0019_source_choices", "0021_catalog_song_requests"]) {
      const source = await readFile(new URL(`../../../packages/core/migrations/${name}.sql`, import.meta.url), "utf8");
      for (const statement of source.replaceAll('"public".', `"${namespace}".`).split("--> statement-breakpoint")) if (statement.trim()) await pool.query(statement);
    }
    const [owner, other] = await db.insert(schema.users).values(["owner", "other"].map((name) =>
      ({ email: `${name}@requests.test`, name, status: "active" as const, passwordHash: "fixture" }))).returning();
    const id = randomUUID(), item = { id, title: "First Light", artist: "Mint Fixture", album: "Browser Sessions", durationSec: 90 };
    const searchRow = catalogSong(id, item.title, item.artist, item.album);
    let catalogCalls = 0;
    const fetcher: typeof fetch = async (input) => {
      catalogCalls++;
      assert.equal(new URL(String(input)).origin, "http://catalog.test");
      return makeCatalogFetcher([searchRow])(input);
    };
    const searchOptions = { catalog: { env: { MINT_CATALOG_URL: "http://catalog.test" }, fetcher } };
    const results = await searchRecordings(owner!.id, "first light", searchOptions);
    assert.equal(results.length, 1); assert.equal(results[0]!.existing, null);
    assert.equal(await db.$count(schema.tracks), 0, "metadata search must not create library tracks");
    assert.equal(await db.$count(schema.userTracks), 0, "metadata search must not grant ownership");
    const token = results[0]!.token;
    await assert.rejects(requestRecording(other!.id, token), /expired/);
    await assert.rejects(requestRecording(owner!.id, `${token}broken`), /expired/);
    await assert.rejects(requestRecording(owner!.id, signToken("music-request", { userId: owner!.id, recording: item }, -1000)), /expired/);
    const requested = await Promise.all(Array.from({ length: 4 }, () => requestRecording(owner!.id, token)));
    assert.equal(new Set(requested.map((result) => result.trackId)).size, 1);
    assert.ok(requested.every((result) => result.stage === "queued" && result.needsQueue));
    const trackId = requested[0]!.trackId;
    assert.equal(await db.$count(schema.tracks), 1);
    assert.equal((await db.select().from(schema.userTracks))[0]!.origin, "request");
    await db.delete(schema.userTracks).where(and(eq(schema.userTracks.userId, owner!.id), eq(schema.userTracks.origin, "youtube")));
    assert.equal(await db.$count(schema.userTracks), 1, "YouTube reconciliation must not remove explicit requests");
    await db.update(schema.tracks).set({ stage: "failed", error: "No linked source" }).where(eq(schema.tracks.id, trackId));
    const sourceReader = async () => ({ id: "abcdefghijk", title: "Mint Fixture - First Light (Official Audio)", channel: "Mint Fixture", durationSec: 90, rank: 0 });
    await assert.rejects(requestRecording(owner!.id, token, "https://youtu.be/abcdefghijk", undefined, async () => null), /metadata is unavailable/);
    await assert.rejects(requestRecording(owner!.id, token, "https://youtu.be/abcdefghijk", undefined, async () =>
      ({ ...await sourceReader(), title: "Mint Fixture - First Light (Official Music Video)" })), /music videos are not allowed/);
    const retried = await requestRecording(owner!.id, token, "https://youtu.be/abcdefghijk", undefined, sourceReader);
    assert.equal(retried.stage, "queued"); assert.equal(retried.needsQueue, true);
    const [stored] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
    assert.equal(stored!.youtubeVideoId, "abcdefghijk"); assert.equal(stored!.error, null);
    await db.update(schema.tracks).set({ stage: "ready" }).where(eq(schema.tracks.id, trackId));
    const readyWithoutFile = await searchRecordings(other!.id, "first light", searchOptions);
    assert.equal(readyWithoutFile[0]!.existing?.playable, false, "a ready-looking stage is not proof of playable audio");
    assert.equal(readRequestRecording(other!.id, readyWithoutFile[0]!.token).id, id);
    assert.throws(() => readRequestRecording(owner!.id, readyWithoutFile[0]!.token), /expired/);
    assert.equal(await db.$count(schema.userTracks), 1, "cached metadata does not become owned by the searching account");
    await db.update(schema.tracks).set({ filePath: "/fixture/audio.flac" }).where(eq(schema.tracks.id, trackId));
    assert.equal((await searchRecordings(owner!.id, "first light", searchOptions))[0]!.existing?.playable, true);
    assert.equal(catalogCalls, 6, "each metadata search queries the catalog; local playability and signing are refreshed separately");
    const releaseId = randomUUID(), alternateId = randomUUID();
    await db.update(schema.tracks).set({ mbReleaseGroupId: releaseId }).where(eq(schema.tracks.id, trackId));
    const release = { key: `musicbrainz:global:album:${releaseId}`, source: "musicbrainz", kind: "album",
      provider_id: releaseId, title: item.album, artist: item.artist, album: null };
    const catalogSongs = [id, alternateId].map((recordingId) => ({ key: `musicbrainz:global:song:${recordingId}`,
      source: "musicbrainz", kind: "song", provider_id: recordingId, title: item.title, artist: item.artist, album: item.album }));
    // Reachable only through the album's graph edges, not text search.
    const albumOnlyId = randomUUID(), albumSongs = [...catalogSongs, { key: `musicbrainz:global:song:${albumOnlyId}`,
      source: "musicbrainz", kind: "song", provider_id: albumOnlyId, title: "Second Light", artist: item.artist, album: item.album }];
    const catalogFetcher: typeof fetch = async (input) => {
      const target = new URL(String(input));
      if (target.pathname === "/v1/search") return Response.json({ mode: "hybrid",
        results: target.searchParams.get("kind") === "album" ? [release] : catalogSongs });
      const key = decodeURIComponent(target.pathname.slice("/v1/entities/".length));
      if (key === release.key) return Response.json({ entity: release, edges: albumSongs.map((song) =>
        ({ source: song.key, target: key, relation: "album" })) });
      return Response.json({ entity: albumSongs.find((song) => song.key === key),
        annotations: { duration_ms: 90_000 }, edges: [{ source: key, target: release.key, relation: "album" }] });
    };
    const collection = await catalogCollectionRecordings(owner!.id, artistPlayerId(item.artist),
      { catalog: { env: { MINT_CATALOG_URL: "http://catalog.test" }, fetcher: catalogFetcher } });
    assert.deepEqual(collection.items.map((row) => row.id), [alternateId],
      "the real playable query suppresses only the exact recording, not its same-title alternative");
    assert.deepEqual(collection.albums, [], "the exact playable release-group identity is not presented as an unowned album");
    const albumCollection = () => catalogCollectionRecordings(owner!.id, albumPlayerId(item.artist, item.album),
      { catalog: { env: { MINT_CATALOG_URL: "http://catalog.test" }, fetcher: catalogFetcher } });
    assert.deepEqual((await albumCollection()).items.map((row) => row.id), [albumOnlyId],
      "the verified local album attaches its catalog songs, listing an owned title's other editions once");
    await db.update(schema.tracks).set({ mbReleaseGroupId: null }).where(eq(schema.tracks.id, trackId));
    assert.deepEqual((await albumCollection()).items.map((row) => row.id), [albumOnlyId],
      "a local album without a release group is identified by name, like an unowned album");
    await db.update(schema.tracks).set({ mbReleaseGroupId: randomUUID() }).where(eq(schema.tracks.id, trackId));
    assert.deepEqual((await albumCollection()).items, [], "a local album verified as another release group cannot borrow catalog recordings by name");
    await db.update(schema.tracks).set({ mbReleaseGroupId: releaseId }).where(eq(schema.tracks.id, trackId));
    const secondToken = signToken("music-request", { userId: other!.id, recording: item }, 60000);
    assert.equal((await requestRecording(other!.id, secondToken)).needsQueue, false);
    const wrongRecording = signToken("music-request", { userId: owner!.id, recording: { ...item, id: randomUUID(), title: "Other Recording" } }, 60000);
    await assert.rejects(requestRecording(owner!.id, wrongRecording, "https://youtu.be/abcdefghijk", undefined, sourceReader), /identity mismatch/);
    await assert.rejects(searchRecordings(owner!.id, "fixture", {
      catalog: { env: { MINT_CATALOG_URL: "http://catalog.test" }, fetcher: async () => new Response(null, { status: 503 }) },
    }), /search catalog is unavailable/);
    await assert.rejects(searchRecordings(owner!.id, "fixture", {
      catalog: { env: { MINT_CATALOG_URL: "http://catalog.test" }, fetcher: async () => new Response("x".repeat(1_000_001)) },
    }), /search catalog is unavailable/);
    const song = { key: "deezer:global:song:123", title: "Another Light", artist: "Mint Fixture", album: "Browser Sessions", durationSec: null };
    const provisionalToken = signToken("catalog-song-request", { userId: owner!.id, song }, 60000);
    const pending = await Promise.all(Array.from({ length: 4 }, () => requestRecording(owner!.id, provisionalToken)));
    assert.equal(new Set(pending.map((entry) => entry.trackId)).size, 1, "concurrent provisional requests share one pending track");
    const pendingId = pending[0]!.trackId;
    const getPending = () => db.query.tracks.findFirst({ where: eq(schema.tracks.id, pendingId) });
    assert.equal((await getPending())?.mbRecordingId, null, "requesting catalog metadata never invents a canonical recording");
    assert.equal((await getPending())?.catalogSongKey, song.key);
    await assert.rejects(requestRecording(other!.id, provisionalToken), /expired/);
    await db.update(schema.tracks).set({ stage: "failed", error: "Recording needs review" }).where(eq(schema.tracks.id, pendingId));
    assert.equal((await requestRecording(owner!.id, provisionalToken)).stage, "queued");
    assert.equal((await getPending())?.error, null);
    assert.equal((await getPending())?.catalogSongKey, song.key, "retry preserves the durable identity gate");
    const otherToken = signToken("catalog-song-request", { userId: other!.id, song }, 60000);
    assert.equal((await requestRecording(other!.id, otherToken)).trackId, pendingId);
    assert.equal(await db.$count(schema.userTracks, eq(schema.userTracks.trackId, pendingId)), 2);
  } finally {
    globalDb.__mintDb = previous;
    if (secret === undefined) delete process.env.MINT_SIGNING_SECRET; else process.env.MINT_SIGNING_SECRET = secret;
    await pool.end(); await admin.query(`drop schema "${namespace}" cascade`); await admin.end();
  }
});
