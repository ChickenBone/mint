import assert from "node:assert/strict";
import test from "node:test";
import { matchRecording as cachedMatchRecording, musicBrainzJson as cachedMusicBrainzJson } from "./services/musicbrainz";
const matchRecording: typeof cachedMatchRecording = (query) => cachedMatchRecording(query, { env: { MINT_CATALOG_URL: "http://catalog.fixture" } });
const musicBrainzJson: typeof cachedMusicBrainzJson = (url, query, options) => cachedMusicBrainzJson(url, query, { ...options, cache: null });
import { importedFile } from "./services/lidarr";

type FixtureRecording = {
  id: string;
  title: string;
  length?: number | null;
  video?: boolean;
  disambiguation?: string;
  "artist-credit"?: Array<{ name: string; artist?: { id: string; name: string; aliases?: Array<{ name: string }> } }>;
  releases?: Array<{ title: string; "release-group"?: { id: string; "primary-type"?: string; "secondary-types"?: string[] } }>;
};
const entityKey = (kind: "song" | "artist" | "album", id: string) => `musicbrainz:global:${kind}:${id}`;
function catalogReplies(recordings: FixtureRecording[]) {
  const rows: Record<string, unknown>[] = [], details = new Map<string, { entity: Record<string, unknown>; annotations: Record<string, unknown>; edges: unknown[] }>();
  for (const recording of recordings) {
    const songKey = entityKey("song", recording.id);
    const credits = recording["artist-credit"] ?? [];
    const albumGroups = recording.releases ?? [];
    const song = {
      key: songKey, source: "musicbrainz", origin: "musicbrainz", country: "global", kind: "song",
      provider_id: recording.id, title: recording.title, artist: credits.map((credit) => credit.name).join(" and "),
      album: "", genres: [], url: null, popularity: null, observed_at: null, updated_at: null,
    };
    rows.push(song);
    const edges: unknown[] = [];
    for (const credit of credits) {
      if (!credit.artist) continue;
      const key = entityKey("artist", credit.artist.id);
      edges.push({ source: songKey, target: key, relation: "artist" });
      details.set(key, { entity: {
        key, source: "musicbrainz", origin: "musicbrainz", country: "global", kind: "artist",
        provider_id: credit.artist.id, title: credit.artist.name, artist: credit.artist.name, album: "",
        genres: [], url: null, popularity: null, observed_at: null, updated_at: null,
      }, annotations: { aliases: credit.artist.aliases?.map((alias) => alias.name) ?? [] }, edges: [] });
    }
    for (const release of albumGroups) {
      const group = release["release-group"];
      if (!group) continue;
      const key = entityKey("album", group.id);
      edges.push({ source: songKey, target: key, relation: "album" });
      details.set(key, { entity: {
        key, source: "musicbrainz", origin: "musicbrainz", country: "global", kind: "album",
        provider_id: group.id, title: release.title, artist: song.artist, album: "",
        genres: [], url: null, popularity: null, observed_at: null, updated_at: null,
      }, annotations: {
        primary_type: group["primary-type"], secondary_types: group["secondary-types"],
      }, edges: [] });
    }
    details.set(songKey, {
      entity: song,
      annotations: {
        duration_ms: recording.length, video: recording.video, disambiguation: recording.disambiguation,
      },
      edges,
    });
  }
  return async (input: string | URL | Request, _init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    assert.equal(url.origin, "http://catalog.fixture", "acquisition matching must never query MusicBrainz directly");
    if (url.pathname === "/v1/search") return Response.json({ mode: "hybrid", results: rows });
    const key = decodeURIComponent(url.pathname.slice("/v1/entities/".length));
    const detail = details.get(key);
    return detail ? Response.json(detail) : new Response(null, { status: 404 });
  };
}

test("an explicit catalog recording is looked up by identity and cannot be replaced by a fuzzy result", async (t) => {
  const id = "b00b6c22-98cd-4ce0-84bb-d8dd07146b45";
  const artistId = "00000000-0000-4000-8000-000000000011";
  const albumId = "00000000-0000-4000-8000-000000000021";
  let title = "Distant Window", duration = 180000;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) =>
    catalogReplies([{
      id, title, length: duration, "artist-credit": [{ name: "The Paper Moons", artist: { id: artistId, name: "The Paper Moons" } }],
      releases: [{ title: "Night Letters", "release-group": { id: albumId, "primary-type": "Album" } }],
    }])(input, init));
  const query = { mbRecordingId: id, title, artist: "The Paper Moons", album: "Night Letters", durationSec: 180 };
  const matched = await matchRecording(query);
  assert.equal(matched?.recordingId, id);
  assert.equal(matched?.durationSec, 180);
  title = "Distant Window (Live)";
  assert.equal(await matchRecording(query), null);
  title = query.title; duration = 184000;
  assert.equal(await matchRecording(query), null);
});
test("only one identified catalog recording can supply a missing expected duration", async (t) => {
  const recording = { id: "00000000-0000-4000-8000-000000000001", title: "First Light", length: 181200,
    "artist-credit": [{ name: "Mint Fixture", artist: { id: "00000000-0000-4000-8000-000000000011", name: "Mint Fixture" } }],
    releases: [{ title: "Fixtures", "release-group": { id: "00000000-0000-4000-8000-000000000021", "primary-type": "Album" } }] };
  let duplicate = false;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) =>
    catalogReplies(duplicate ? [recording, { ...recording, id: "00000000-0000-4000-8000-000000000002" }] : [recording])(input, init));
  const wanted = { title: "First Light", artist: "Mint Fixture", durationSec: null };
  assert.equal((await matchRecording(wanted))?.durationSec, 181);
  assert.equal((await matchRecording(wanted))?.ambiguous, false);
  duplicate = true;
  assert.equal((await matchRecording(wanted))?.durationSec, null);
  assert.equal((await matchRecording(wanted))?.ambiguous, true, "equal lengths do not prove a unique recording ID");
});
test("ambiguous catalog recording IDs never supply guessed lengths, and mismatched versions are excluded", async (t) => {
  const base = { title: "First Light", length: 267000,
    "artist-credit": [{ name: "Mint Fixture", artist: { id: "00000000-0000-4000-8000-000000000011", name: "Mint Fixture" } }],
    releases: [{ title: "Fixtures", "release-group": { id: "00000000-0000-4000-8000-000000000021", "primary-type": "Album" } }] };
  t.mock.method(globalThis, "fetch", catalogReplies([
    { ...base, id: "00000000-0000-4000-8000-000000000001" },
    { ...base, id: "00000000-0000-4000-8000-000000000002", length: 229040 },
    { ...base, id: "00000000-0000-4000-8000-000000000003", length: 274000,
      releases: [{ title: "Fixture Comp", "release-group": { id: "00000000-0000-4000-8000-000000000022",
        "primary-type": "Album", "secondary-types": ["Compilation"] } }] },
    { ...base, id: "00000000-0000-4000-8000-000000000004", video: true, length: 244000 },
    { ...base, id: "00000000-0000-4000-8000-000000000005", disambiguation: "live at the fixture hall", length: 306000 },
    { ...base, id: "00000000-0000-4000-8000-000000000006", disambiguation: "cover", length: 307000 },
    { ...base, id: "00000000-0000-4000-8000-000000000007", disambiguation: "remastered", length: 308000 },
  ]));
  const match = await matchRecording({ title: "First Light", artist: "Mint Fixture", durationSec: null });
  assert.equal(match?.durationSec, null, "multiple recording IDs still cannot supply a unique duration");
  assert.deepEqual(match?.officialDurationsSec, []);
});
test("catalog credits preserve whole band names and accept known credit aliases and featured artists", async (t) => {
  let title = "First Light", artist = "Mint Fixture", second: string | null = "Amber Example", video = false;
  const recording = () => ({
    id: "00000000-0000-4000-8000-000000000001", title, length: 181000, video,
    "artist-credit": [
      { name: artist, artist: { id: "00000000-0000-4000-8000-000000000011", name: artist, aliases: [{ name: "Mint" }] } },
      ...(second ? [{ name: second, artist: { id: "00000000-0000-4000-8000-000000000012", name: second } }] : []),
    ],
    releases: [{ title: "Fixture", "release-group": { id: "00000000-0000-4000-8000-000000000021", "primary-type": "Album" } }],
  });
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) =>
    catalogReplies([recording()])(input, init));
  for (const credit of ["Mint Fixture and Amber Example", "Mint Fixture / Amber Example", "Mint Fixture featuring Amber Example"]) {
    assert.equal((await matchRecording({ title, artist: credit }))?.durationSec, 181, credit);
  }
  title = "First Light feat. Amber Example";
  assert.equal((await matchRecording({ title, artist: "Mint Fixture" }))?.durationSec, 181);
  title = "First Light";
  assert.equal(await matchRecording({ title, artist: "Mint Fixture and Wrong Guest" }), null);
  second = null; artist = "Florence and the Machine";
  assert.equal((await matchRecording({ title, artist }))?.durationSec, 181);
  artist = "Earth, Wind & Fire";
  assert.equal((await matchRecording({ title, artist }))?.durationSec, 181);
  artist = "Mint Fixture";
  assert.equal((await matchRecording({ title, artist: "Mint" }))?.durationSec, 181);
  video = true;
  assert.equal(await matchRecording({ title, artist }), null, "an Official release never makes video:true clean-audio evidence");
});
test("Lidarr cannot fall back to another same-name recording when a recording identity was selected", async (t) => {
  const oldUrl = process.env.LIDARR_URL, oldKey = process.env.LIDARR_API_KEY;
  process.env.LIDARR_URL = "http://lidarr.fixture"; process.env.LIDARR_API_KEY = "fixture-only";
  let exact = false, duplicate = false, fileCalls = 0;
  t.mock.method(globalThis, "fetch", async (input: string) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/track")) {
      const row = { title: "Distant Window", foreignRecordingId: exact ? "wanted" : "another", hasFile: true, trackFileId: 1 };
      return Response.json(duplicate ? [row, row] : [row]);
    }
    fileCalls++; return Response.json({ path: "/mint-fixture/download.flac", size: 128 });
  });
  try {
    assert.equal(await importedFile(1, { recordingId: "wanted", title: "Distant Window" }), null); assert.equal(fileCalls, 0);
    exact = true; assert.equal((await importedFile(1, { recordingId: "wanted", title: "Distant Window" }))?.size, 128);
    duplicate = true; await assert.rejects(importedFile(1, { recordingId: "wanted", title: "Distant Window" }), /multiple editions/);
  } finally {
    if (oldUrl === undefined) delete process.env.LIDARR_URL; else process.env.LIDARR_URL = oldUrl;
    if (oldKey === undefined) delete process.env.LIDARR_API_KEY; else process.env.LIDARR_API_KEY = oldKey;
  }
});

test("optional MusicBrainz mirror keeps public fallback and conservative matching", async (t) => {
  const original = process.env.MUSICBRAINZ_MIRROR_URL;
  const APIForTest = "https://musicbrainz.org/ws/2";
  const publicUrl = "https://musicbrainz.org/ws/2/recording";
  try {
    await t.test("disabled mirror retains the public request", async (t) => {
      delete process.env.MUSICBRAINZ_MIRROR_URL;
      t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
        assert.equal(new URL(input).hostname, "musicbrainz.org");
        assert.ok((init?.headers as Record<string, string>)["user-agent"]);
        return Response.json({ recordings: [] });
      });
      assert.deepEqual(await musicBrainzJson(publicUrl), { recordings: [] });
    });

    await t.test("mirror receives the same query and respects a shorter caller timeout", async (t) => {
      process.env.MUSICBRAINZ_MIRROR_URL = "http://musicbrainz.fixture:5000/catalog/ws/2/";
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      t.mock.method(AbortSignal, "timeout", (ms: number) => {
        assert.equal(ms, 750);
        return timeout(ms);
      });
      t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
        const url = new URL(input);
        assert.equal(url.origin, "http://musicbrainz.fixture:5000");
        assert.equal(url.pathname, "/catalog/ws/2/recording");
        assert.equal(url.searchParams.get("query"), 'recording:"Distant Window"');
        assert.equal(url.searchParams.get("fmt"), "json");
        assert.equal(url.searchParams.get("limit"), "15");
        assert.equal(init?.redirect, "error");
        assert.ok((init?.headers as Record<string, string>)["user-agent"]);
        return Response.json({ recordings: [] });
      });
      // A valid empty result is not an outage or permission to mix catalog editions.
      assert.deepEqual(await musicBrainzJson(publicUrl,
        { query: 'recording:"Distant Window"', fmt: "json", limit: 15 }, { timeoutMs: 750 }),
      { recordings: [] });
    });

    for (const failure of ["timeout", "404", "429", "503", "invalid-json", "invalid-shape"]) {
      await t.test(`${failure} falls back once without retrying the mirror`, async (t) => {
        process.env.MUSICBRAINZ_MIRROR_URL = "http://musicbrainz.fixture:5000/ws/2";
        const hosts: string[] = [];
        t.mock.method(globalThis, "fetch", async (input: string) => {
          const url = new URL(input);
          hosts.push(url.hostname);
          assert.equal(url.searchParams.get("fmt"), "json");
          if (url.hostname === "musicbrainz.org") return Response.json({ recordings: [{ id: "public" }] });
          if (failure === "timeout") throw new DOMException("Timed out", "TimeoutError");
          if (failure === "invalid-json") return new Response("<html>not ready</html>");
          if (failure === "invalid-shape") return Response.json(null);
          return new Response("not ready", { status: Number(failure) });
        });
        assert.deepEqual(await musicBrainzJson(publicUrl, { fmt: "json" }, { retries: 0 }),
          { recordings: [{ id: "public" }] });
        assert.deepEqual(hosts, ["musicbrainz.fixture", "musicbrainz.org"]);
      });
    }

    await t.test("mirror ceiling preserves the total timeout and public failures are not retried in a tight loop", async (t) => {
      process.env.MUSICBRAINZ_MIRROR_URL = "http://musicbrainz.fixture:5000/ws/2";
      const timeouts: number[] = [], hosts: string[] = [];
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      t.mock.method(AbortSignal, "timeout", (ms: number) => {
        timeouts.push(ms);
        return timeout(ms);
      });
      t.mock.method(globalThis, "fetch", async (input: string) => {
        hosts.push(new URL(input).hostname);
        return new Response("unavailable", { status: 503, headers: { "retry-after": "120" } });
      });
      await assert.rejects(musicBrainzJson(publicUrl, undefined, { timeoutMs: 7000, retries: 1 }), /503/);
      assert.deepEqual(hosts, ["musicbrainz.fixture", "musicbrainz.org"]);
      assert.deepEqual(timeouts, [7000, 3000]);
    });

    await t.test("public errors remain visible after mirror failure", async (t) => {
      process.env.MUSICBRAINZ_MIRROR_URL = "http://musicbrainz.fixture:5000/ws/2";
      t.mock.method(globalThis, "fetch", async () => new Response("unavailable", { status: 503 }));
      await assert.rejects(musicBrainzJson(publicUrl, undefined, { retries: 0 }), /503/);
    });

    await t.test("invalid configuration falls back without fetching an unsafe URL", async (t) => {
      process.env.MUSICBRAINZ_MIRROR_URL = "file:///ws/2";
      t.mock.method(globalThis, "fetch", async (input: string) => {
        assert.equal(new URL(input).hostname, "musicbrainz.org");
        return Response.json({ recordings: [] });
      });
      assert.deepEqual(await musicBrainzJson(publicUrl), { recordings: [] });
    });

    await t.test("public API configured as a mirror does not cause duplicate public attempts", async (t) => {
      process.env.MUSICBRAINZ_MIRROR_URL = "https://musicbrainz.org/ws/2";
      let calls = 0;
      t.mock.method(globalThis, "fetch", async () => {
        calls++;
        return new Response("unavailable", { status: 503 });
      });
      await assert.rejects(musicBrainzJson(publicUrl, undefined, { retries: 0 }), /503/);
      assert.equal(calls, 1);
    });

    await t.test("pinned mirror recording cannot silently select another edition", async (t) => {
      process.env.MUSICBRAINZ_MIRROR_URL = "http://musicbrainz.fixture:5000/ws/2";
      t.mock.method(globalThis, "fetch", async (input: string) => {
        const url = new URL(input);
        assert.equal(url.hostname, "musicbrainz.fixture");
        assert.equal(url.pathname, "/ws/2/recording/wanted");
        return Response.json({
          id: "another", title: "Distant Window", length: 180000,
          "artist-credit": [{ name: "The Paper Moons", artist: { id: "artist", name: "The Paper Moons" } }],
          releases: [{ id: "release", title: "Night Letters", "release-group": { id: "group" } }],
        });
      });
      assert.equal(await matchRecording({
        mbRecordingId: "wanted", title: "Distant Window", artist: "The Paper Moons", durationSec: 180,
      }), null);
    });

    for (const [endpoint, field] of [["recording", "recordings"], ["artist", "artists"], ["release-group", "release-groups"]]) {
      await t.test(`${endpoint} search validates its response envelope, including legitimate emptiness`, async (t) => {
        process.env.MUSICBRAINZ_MIRROR_URL = "http://musicbrainz.fixture:5000/ws/2";
        let mirrorBody: unknown = {};
        const hosts: string[] = [];
        t.mock.method(globalThis, "fetch", async (input: string) => {
          const host = new URL(input).hostname;
          hosts.push(host);
          return Response.json(host === "musicbrainz.org" ? { [field!]: [] } : mirrorBody);
        });
        for (const malformed of [{}, { [field!]: {} }, { [field!]: [null] },
          { [field!]: [{ id: "id", title: 4, name: 4 }] }]) {
          mirrorBody = malformed;
          hosts.length = 0;
          assert.deepEqual(await musicBrainzJson(`${APIForTest}/${endpoint}`, { fmt: "json" }, { retries: 0 }), { [field!]: [] });
          assert.deepEqual(hosts, ["musicbrainz.fixture", "musicbrainz.org"]);
        }
        mirrorBody = { [field!]: [] };
        hosts.length = 0;
        assert.deepEqual(await musicBrainzJson(`${APIForTest}/${endpoint}`, { fmt: "json" }), { [field!]: [] });
        assert.deepEqual(hosts, ["musicbrainz.fixture"]);
        mirrorBody = { [field!]: [{ id: "fixture", score: 100, [endpoint === "artist" ? "name" : "title"]: "Fixture" }] };
        hosts.length = 0;
        assert.deepEqual(await musicBrainzJson(`${APIForTest}/${endpoint}`, { fmt: "json" }), mirrorBody);
        assert.deepEqual(hosts, ["musicbrainz.fixture"]);
      });
      await t.test(`${endpoint} lookup rejects missing identity/name but accepts a valid entity`, async (t) => {
        process.env.MUSICBRAINZ_MIRROR_URL = "http://musicbrainz.fixture:5000/ws/2";
        const valid = { id: "wanted", [endpoint === "artist" ? "name" : "title"]: "Fixture" };
        let body: unknown = {};
        const hosts: string[] = [];
        t.mock.method(globalThis, "fetch", async (input: string) => {
          const host = new URL(input).hostname;
          hosts.push(host);
          return Response.json(host === "musicbrainz.org" ? valid : body);
        });
        assert.deepEqual(await musicBrainzJson(`${APIForTest}/${endpoint}/wanted`, undefined, { retries: 0 }), valid);
        assert.deepEqual(hosts, ["musicbrainz.fixture", "musicbrainz.org"]);
        body = valid;
        hosts.length = 0;
        assert.deepEqual(await musicBrainzJson(`${APIForTest}/${endpoint}/wanted`), valid);
        assert.deepEqual(hosts, ["musicbrainz.fixture"]);
      });
    }
  } finally {
    if (original === undefined) delete process.env.MUSICBRAINZ_MIRROR_URL;
    else process.env.MUSICBRAINZ_MIRROR_URL = original;
  }
});
