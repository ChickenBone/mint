from dataclasses import replace
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from catalog import demand
from catalog.api import create_app
from catalog.sources import lucene_text, request_url
from catalog.store import search_text
from catalog.youtube import parse_ytmusic

CHANNEL = "UC" + "a" * 22
VIDEO = "abcdefghijk"
OTHER = "lmnopqrstuv"
ALBUM = "MPRE" + "b" * 16
TOKEN = "t" * 40
MBID = "00000000-0000-4000-8000-000000000009"
SONG = "00000000-0000-4000-8000-000000000010"


@pytest.fixture
def every_source(settings):
    return replace(settings, ytmusic_enabled=True)


def test_ytmusic_search_and_related_shelves_become_bounded_entities():
    result = parse_ytmusic(
        {"task": "ytm-search", "provider_id": "rnp cordae"},
        {
            "songs": [
                {
                    "resultType": "song",
                    "videoId": VIDEO,
                    "title": "RNP",
                    "artists": [{"id": CHANNEL, "name": "Cordae"}],
                    "album": {"id": ALBUM, "name": "The Lost Boy"},
                },
                {"resultType": "song", "title": "No video"},
                {"resultType": "song", "videoId": "bad", "title": "Bad"},
            ],
            "top": [
                {"resultType": "artist", "browseId": CHANNEL, "artist": "Cordae"},
                {"resultType": "album", "browseId": ALBUM, "title": "The Lost Boy"},
                {"resultType": "podcast", "browseId": "x"},
                {"resultType": "song", "videoId": VIDEO, "title": "RNP"},
            ],
        },
    )
    kinds = sorted((entity.kind, entity.provider_id) for entity in result.entities)
    assert kinds == [("album", ALBUM), ("artist", CHANNEL), ("song", VIDEO)]
    song = next(entity for entity in result.entities if entity.kind == "song")
    assert song.album_keys == (f"ytmusic:global:album:{ALBUM}",)
    related = parse_ytmusic(
        {"task": "ytm-related", "provider_id": VIDEO},
        {"tracks": [{"videoId": OTHER, "title": "Related", "artists": []}]},
    )
    assert [entity.provider_id for entity in related.entities] == [OTHER]
    with pytest.raises(ValueError, match="budget"):
        parse_ytmusic({"task": "ytm-related"}, {"tracks": [{"videoId": VIDEO}] * 51})


def test_search_jobs_use_fixed_endpoints_and_escaped_queries(settings):
    url, params = request_url(
        {"task": "apple-search", "country": "us", "kind": "song", "provider_id": "rnp cordae"},
        settings,
    )
    assert url == "https://itunes.apple.com/search"
    assert params["term"] == "rnp cordae" and params["entity"] == "song"
    url, params = request_url(
        {"task": "mb-search", "country": "global", "kind": "song", "provider_id": 'a:b "c"'},
        settings,
    )
    assert url == "https://musicbrainz.org/ws/2/recording"
    assert params["query"] == lucene_text('a:b "c"') == 'a\\:b \\"c\\"'
    assert search_text("  RNP   Cordae ") == "rnp cordae"
    for bad in ("", "x", "y" * 201):
        with pytest.raises(ValueError):
            search_text(bad)


def test_search_demand_targets_enabled_high_quality_sources(every_source, settings):
    signal = demand.Signal(type="search", query="RNP  Cordae")
    jobs = demand.plan(every_source, signal, lambda *_: [])
    assert {job[0] for job in jobs} == {"ytm-search", "mb-search", "apple-search"}
    assert all(job[3] == "rnp cordae" and job[4] == demand.SEARCH_PRIORITY for job in jobs)
    disabled = replace(settings, apple_enabled=False, musicbrainz_enabled=False)
    assert demand.plan(disabled, signal, lambda *_: []) == []


def test_recording_import_demand_uses_only_shared_musicbrainz_crawl_jobs(every_source):
    song = {"source": "musicbrainz", "country": "global", "kind": "song", "provider_id": SONG}
    signal = demand.Signal(type="recording", title="First Light", artist="Mint Fixture")
    jobs = demand.plan(every_source, signal, lambda *_: [song])
    assert jobs == [
        ("mb-search", "global", "song", "first light mint fixture", demand.SEARCH_PRIORITY),
        ("mb-lookup", "global", "song", SONG, demand.SEARCH_PRIORITY),
    ]
    assert demand.plan(replace(every_source, musicbrainz_enabled=False), signal, lambda *_: [song]) == []
    assert demand.plan(every_source, demand.Signal(type="recording", title="First"), lambda *_: []) == []


def test_artist_and_album_pages_fill_out_known_catalog_entities(every_source):
    artists = [
        {"source": "musicbrainz", "country": "global", "kind": "artist", "provider_id": MBID},
        {"source": "ytmusic", "country": "global", "kind": "artist", "provider_id": CHANNEL},
    ]
    jobs = demand.plan(
        every_source, demand.Signal(type="artist", artist="Cordae"), lambda *_: artists
    )
    tasks = {job[0] for job in jobs}
    assert {"mb-lookup", "mb-albums", "mb-songs", "ytm-artist", "ytm-search"} <= tasks
    assert all(job[4] == demand.PAGE_PRIORITY for job in jobs)
    album = [{"source": "ytmusic", "country": "global", "kind": "album", "provider_id": ALBUM}]
    jobs = demand.plan(
        every_source,
        demand.Signal(type="album", title="The Lost Boy", artist="Cordae"),
        lambda kind, *_: album if kind == "album" else [],
    )
    assert ("ytm-album", "global", "album", ALBUM, demand.PAGE_PRIORITY) in jobs
    assert ("ytm-search", "global", "song", "the lost boy cordae", demand.PAGE_PRIORITY) in jobs


def test_plays_expand_related_songs_and_scale_by_listening_volume(every_source):
    song = [{"source": "ytmusic", "country": "global", "kind": "song", "provider_id": VIDEO}]
    jobs = demand.plan(
        every_source,
        demand.Signal(type="play", title="RNP", artist="Cordae", count=8),
        lambda kind, *_: song if kind == "song" else [],
    )
    assert ("ytm-related", "global", "song", VIDEO) in {job[:4] for job in jobs}
    assert not any(job[0].endswith("-search") for job in jobs)
    fallback = demand.plan(
        every_source, demand.Signal(type="play", title="RNP", artist="Cordae"), lambda *_: []
    )
    assert {job[0] for job in fallback} == {"ytm-search", "mb-search", "apple-search"}
    assert demand.DEMAND_FLOOR < demand.play_priority(1) < demand.play_priority(100)
    assert demand.play_priority(10**6) == demand.PAGE_PRIORITY


def test_demand_batches_are_bounded():
    with pytest.raises(ValidationError):
        demand.Batch(signals=[])
    with pytest.raises(ValidationError):
        demand.Batch(signals=[{"type": "search", "query": "x"}] * 51)
    with pytest.raises(ValidationError):
        demand.Signal(type="search", query="x" * 201)
    with pytest.raises(ValidationError):
        demand.Signal(type="user", query="x")


def test_demand_name_matching_requires_same_title_and_credit():
    conn = MagicMock()
    conn.execute.return_value.fetchall.return_value = [
        {"source": "ytmusic", "title": "RNP", "artist": "Cordae, Anderson .Paak"},
        {"source": "ytmusic", "title": "RNP (Remix)", "artist": "Cordae"},
        {"source": "ytmusic", "title": "RNP", "artist": "Somebody Else"},
        {"source": "musicbrainz", "title": "Beyoncé", "artist": ""},
    ]
    matches = demand.matcher(conn)
    assert [row["artist"] for row in matches("song", "RNP", "Cordae")] == [
        "Cordae, Anderson .Paak"
    ]
    assert len(matches("artist", "Beyonce", None)) == 1
    assert matches("song", "  ", None) == []


def client(settings, token=""):
    store = MagicMock()
    store.settings = replace(settings, demand_token=token)
    return TestClient(create_app(store.settings, store, MagicMock(), MagicMock()))


def test_demand_endpoint_is_disabled_without_a_token_and_rejects_bad_tokens(settings):
    body = {"signals": [{"type": "search", "query": "rnp"}]}
    with client(settings) as disabled:
        assert disabled.post("/v1/demand", json=body).status_code == 404
    with client(settings, TOKEN) as app, patch.object(demand, "record", return_value=3) as record:
        assert app.post("/v1/demand", json=body).status_code == 401
        wrong = {"Authorization": "Bearer " + "x" * 40}
        assert app.post("/v1/demand", json=body, headers=wrong).status_code == 401
        assert app.post("/v1/demand", json=body, headers={"Authorization": TOKEN}).status_code == 401
        headers = {"Authorization": f"Bearer {TOKEN}"}
        response = app.post("/v1/demand", json=body, headers=headers)
        assert response.status_code == 202 and response.json() == {"queued": 3}
        assert app.post("/v1/demand", json={"signals": []}, headers=headers).status_code == 422
        large = {"signals": [{"type": "search", "query": "x" * 200}] * 200}
        assert app.post("/v1/demand", json=large, headers=headers).status_code == 413
        record.assert_called_once()


def test_demand_rate_limit_is_bounded():
    limit = demand.RateLimit(limit=2, window=60)
    assert limit.allow() and limit.allow() and not limit.allow()


def test_demand_is_recorded_as_priority_jobs(store):
    queued = demand.record(
        replace_settings(store, ytmusic_enabled=True),
        demand.Batch(signals=[{"type": "search", "query": "RNP Cordae"}] * 2),
    )
    assert queued == 3
    with store.transaction() as conn:
        rows = conn.execute(
            """SELECT task,provider_id,priority,demand_priority
               FROM jobs WHERE task LIKE '%search' ORDER BY task"""
        ).fetchall()
    assert [row["task"] for row in rows] == ["apple-search", "mb-search", "ytm-search"]
    assert all(row["provider_id"] == "rnp cordae" for row in rows)
    assert all(row["priority"] == demand.SEARCH_PRIORITY for row in rows)
    assert all(row["demand_priority"] == demand.SEARCH_PRIORITY for row in rows)


def replace_settings(store, **changes):
    store.settings = replace(store.settings, **changes)
    return store


def test_served_search_demand_ingests_results_then_decays(store):
    from catalog.crawler import process

    demand.record(store, demand.Batch(signals=[{"type": "search", "query": "First"}]))
    job = next(job for job in store.claim(count=10) if job["task"] == "mb-search")
    sources = MagicMock()
    sources.fetch.return_value = {
        "recordings": [
            {
                "id": SONG,
                "title": "First",
                "artist-credit": [{"name": "Example Artist", "artist": {"id": MBID}}],
            },
            {"title": "Malformed row without an id"},
        ]
    }
    process(store, sources, job)
    with store.transaction() as conn:
        assert conn.execute(
            "SELECT title,quality FROM entities WHERE provider_id=%s", (SONG,)
        ).fetchone() == {"title": "First", "quality": 0}
        served = conn.execute(
            "SELECT priority,due_at>now()+interval '29 days' AS later FROM jobs WHERE key=%s",
            (job["key"],),
        ).fetchone()
    assert served == {"priority": 0, "later": True}
    with store.transaction() as conn:
        lookup = conn.execute(
            "SELECT task FROM jobs WHERE task='mb-lookup' AND provider_id=%s", (SONG,)
        ).fetchone()
    assert lookup == {"task": "mb-lookup"}


def test_recording_lookup_retains_version_video_and_duration_evidence(store):
    from catalog.crawler import process

    with store.transaction() as conn:
        store.enqueue(conn, "mb-lookup", "global", "song", SONG, 100)
    job = next(job for job in store.claim(count=10) if job["provider_id"] == SONG)
    sources = MagicMock()
    sources.fetch.return_value = {
        "id": SONG, "title": "First", "length": 181000, "video": False,
        "disambiguation": "studio recording",
        "artist-credit": [{"name": "Mint Fixture", "artist": {"id": MBID}}],
    }
    process(store, sources, job)
    with store.transaction() as conn:
        metadata = conn.execute(
            "SELECT metadata FROM entity_annotations WHERE key=%s",
            (f"musicbrainz:global:song:{SONG}",),
        ).fetchone()["metadata"]
    assert metadata == {"duration_ms": 181000, "video": False, "disambiguation": "studio recording"}


@pytest.mark.parametrize("state", ["stale", "fresh", "leased", "retry", "deferred", "dead"])
@pytest.mark.parametrize("task", ["mb-search", "mb-lookup"])
def test_recording_import_refresh_preserves_success_cache_leases_and_backoff(store, state, task):
    from catalog.store import DETAIL_REFRESH_SECONDS, SEARCH_REFRESH_SECONDS
    from catalog.model import musicbrainz_entity

    batch = demand.Batch(signals=[{
        "type": "recording", "title": "First Light", "artist": "Mint Fixture"
    }])
    if task == "mb-lookup":
        with store.transaction() as conn:
            store.ingest(conn, [musicbrainz_entity("song", {
                "id": SONG, "title": "First Light",
                "artist-credit": [{"name": "Mint Fixture", "artist": {"id": MBID}}],
            })], schedule=False)
    demand.record(store, batch)
    interval = SEARCH_REFRESH_SECONDS if task == "mb-search" else DETAIL_REFRESH_SECONDS
    with store.transaction() as conn:
        conn.execute(
            """UPDATE jobs SET ready=false,due_at=now()+make_interval(secs=>%s),
                 attempts=%s,last_error=%s,dead=%s,
                 lease_until=CASE WHEN %s THEN now()+interval '1 minute' ELSE '-infinity' END
               WHERE task=%s""",
            (
                interval - (300 if state == "fresh" else 7200),
                1 if state == "retry" else 0,
                "provider backoff" if state in ("retry", "deferred") else None,
                state == "dead", state == "leased", task,
            ),
        )
        before = conn.execute("SELECT due_at FROM jobs WHERE task=%s", (task,)).fetchone()
    demand.record(store, batch)
    with store.transaction() as conn:
        after = conn.execute(
            "SELECT due_at,ready,due_at<=now() AS due FROM jobs WHERE task=%s", (task,)
        ).fetchone()
    if state == "stale":
        assert after["due"] and after["ready"]
    else:
        assert after["due_at"] == before["due_at"] and not after["ready"]


def test_album_demand_survives_ranking_and_propagates_through_repair(store):
    from catalog.crawler import process
    from catalog.model import musicbrainz_entity
    from catalog.ranker import refresh_batch
    from conftest import ALBUM_ID, ARTIST_ID, SONG_ID

    release_id = "00000000-0000-4000-8000-000000000004"
    credit = [{"artist": {"id": ARTIST_ID, "name": "Example Artist"}}]
    artist = musicbrainz_entity("artist", {"id": ARTIST_ID, "name": "Example Artist"})
    album = musicbrainz_entity(
        "album", {"id": ALBUM_ID, "title": "Example Album", "artist-credit": credit}
    )
    with store.transaction() as conn:
        store.ingest(conn, [artist, album], schedule=False)
        store.priority_artist(conn, ARTIST_ID, "mint-library")
        store.enqueue(conn, "mb-lookup", "global", "album", ALBUM_ID, 10)

    def claim(task, kind=None):
        jobs = store.claim(count=100)
        selected = next(
            row for row in jobs if row["task"] == task and (kind is None or row["kind"] == kind)
        )
        with store.transaction() as conn:
            for other in jobs:
                if other["key"] != selected["key"]:
                    conn.execute(
                        "UPDATE jobs SET lease_token=NULL,lease_until='-infinity' WHERE key=%s",
                        (other["key"],),
                    )
        return selected

    lookup = claim("mb-lookup", "album")
    assert lookup["demand_priority"] == 0
    demand.record(
        store,
        demand.Batch(signals=[{
            "type": "album", "title": "Example Album", "artist": "Example Artist"
        }]),
    )
    refresh_batch(store)
    with store.transaction() as conn:
        assert conn.execute(
            "SELECT priority,demand_priority FROM jobs WHERE key=%s", (lookup["key"],)
        ).fetchone() == {"priority": demand.PAGE_PRIORITY, "demand_priority": demand.PAGE_PRIORITY}

    sources = MagicMock()
    sources.fetch.return_value = {"id": ALBUM_ID, "title": "Example Album", "artist-credit": credit}
    process(store, sources, lookup)
    refresh_batch(store)
    with store.transaction() as conn:
        assert conn.execute(
            "SELECT priority,demand_priority FROM jobs WHERE key=%s", (lookup["key"],)
        ).fetchone() == {"priority": 10, "demand_priority": 0}
        assert conn.execute(
            "SELECT priority,demand_priority FROM jobs WHERE task='mb-releases' AND entity_key=%s",
            (album.key,),
        ).fetchone() == {"priority": demand.PAGE_PRIORITY, "demand_priority": demand.PAGE_PRIORITY}

    sources.fetch.return_value = {"releases": [{"id": release_id}]}
    process(store, sources, claim("mb-releases"))
    with store.transaction() as conn:
        store.priority_artist(conn, ARTIST_ID, "mint-library", remove=True)
    refresh_batch(store)
    with store.transaction() as conn:
        assert conn.execute(
            "SELECT priority,demand_priority FROM jobs WHERE task='mb-release' AND page=0"
        ).fetchone() == {"priority": demand.PAGE_PRIORITY, "demand_priority": demand.PAGE_PRIORITY}
        assert conn.execute(
            "SELECT priority FROM jobs WHERE key=%s", (lookup["key"],)
        ).fetchone()["priority"] == 0

    sources.fetch.return_value = {
        "recording-count": 2,
        "recordings": [{"id": SONG_ID, "title": "First", "artist-credit": credit}],
    }
    process(store, sources, claim("mb-release"))
    refresh_batch(store)
    with store.transaction() as conn:
        assert conn.execute(
            "SELECT priority,demand_priority FROM jobs WHERE task='mb-release' AND page=1"
        ).fetchone() == {"priority": demand.PAGE_PRIORITY, "demand_priority": demand.PAGE_PRIORITY}
        assert conn.execute(
            "SELECT 1 FROM edges WHERE target=%s AND relation='album'", (album.key,)
        ).fetchone()


def test_non_demand_high_priority_does_not_decay_on_completion(store):
    from catalog.crawler import process
    from conftest import ARTIST_ID

    with store.transaction() as conn:
        store.enqueue(conn, "mb-lookup", "global", "artist", ARTIST_ID, 100)
    job = store.claim()[0]
    sources = MagicMock()
    sources.fetch.return_value = {"id": ARTIST_ID, "name": "Popular Artist"}
    process(store, sources, job)
    with store.transaction() as conn:
        assert conn.execute(
            "SELECT priority,demand_priority FROM jobs WHERE key=%s", (job["key"],)
        ).fetchone() == {"priority": 100, "demand_priority": 0}
