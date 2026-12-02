import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalRecordingTitle, uniqueRecordingResults } from "../src/search-identity";

const row = (id: string, title: string, extra = {}) => ({
  id, title, artist: "The Neighbourhood", album: null, durationSec: 200, ...extra,
});

test("upload tags do not change a recording title but version words do", () => {
  assert.equal(canonicalRecordingTitle("Paradise (Official Audio)"), "paradise");
  assert.equal(canonicalRecordingTitle("Paradise [Official Music Video]"), "paradise");
  assert.equal(canonicalRecordingTitle("Paradise (Live)"), "paradise live");
  assert.equal(canonicalRecordingTitle("(Official Audio)"), "official audio");
});

test("alternate-title recordings collapse unless duration or album conflict", () => {
  const plain = row("a", "Paradise"), tagged = row("b", "Paradise (Official Audio)", { durationSec: 201 });
  assert.deepEqual(uniqueRecordingResults([], [plain, tagged]).map((item) => item.id), ["a"]);
  const playable = { ...tagged, existing: { id: "t", playable: true } };
  assert.deepEqual(uniqueRecordingResults([], [plain, playable]).map((item) => item.id), ["b"]);
  assert.equal(uniqueRecordingResults([], [plain, { ...tagged, durationSec: 260 }]).length, 2);
  assert.equal(uniqueRecordingResults([], [{ ...plain, album: "I Love You." }, { ...tagged, album: "Other" }]).length, 2);
  assert.equal(uniqueRecordingResults([], [plain, row("c", "Paradise (Live)")]).length, 2);
});
