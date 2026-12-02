from dataclasses import replace
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from catalog import albums
from catalog.api import create_app
from catalog.public_sources import parse

TOKEN = "t" * 40
ALBUM = "deezer:global:album:12"


def deezer(task="deezer-lookup", page=0):
    return {"source": "deezer", "task": task, "kind": "album", "provider_id": "12", "page": page}


def observe(store, discovery, *, listing=True):
    with store.transaction() as conn:
        store.ingest(conn, discovery.entities, schedule=False)
        if not listing:
            discovery.track_orders = []
        store.public_observations(conn, discovery, schedule=False)


def first_page():
    return parse(
        deezer(),
        {
            "id": 12, "title": "Ordered", "artist": {"id": 9, "name": "Example Artist"},
            "nb_tracks": 3,
            "tracks": {"data": [{"id": 2, "title": "Zed"}, {"id": 1, "title": "Alpha"}]},
        },
    )


@pytest.mark.integration
def test_album_tracklist_keeps_source_order_and_completes_with_later_pages(store):
    store.settings = replace(store.settings, public_sources=("deezer",))
    observe(store, first_page())
    result = albums.hydrate(store, albums.Hydrate(keys=[ALBUM, "deezer:global:album:404"]))
    assert result["missing"] == ["deezer:global:album:404"]
    [album] = result["albums"]
    assert (album["expected"], album["observed"], album["status"]) == (3, 2, "partial")
    assert [(t["title"], t["position"]) for t in album["tracks"]] == [("Zed", 1), ("Alpha", 2)]
    observe(store, parse(deezer("deezer-tracks", 2), {"data": [{"id": 3, "title": "Middle"}]}))
    [album] = albums.hydrate(store, albums.Hydrate(keys=[ALBUM]))["albums"]
    assert album["status"] == "complete"
    assert [t["title"] for t in album["tracks"]] == ["Zed", "Alpha", "Middle"]


@pytest.mark.integration
def test_viewed_album_without_a_listing_is_refreshed_once_at_top_priority(store):
    store.settings = replace(store.settings, public_sources=("deezer",))
    observe(store, first_page(), listing=False)
    with store.transaction() as conn:
        store.enqueue(conn, "deezer-lookup", "global", "album", "12", 5)
        conn.execute("UPDATE jobs SET ready=false,due_at=now()+interval '7 days'")
    [album] = albums.hydrate(store, albums.Hydrate(keys=[ALBUM]))["albums"]
    # Songs known only through album edges are still returned, without invented positions.
    assert album["status"] == "hydrating" and album["expected"] is None
    assert sorted(t["title"] for t in album["tracks"]) == ["Alpha", "Zed"]
    assert {t["position"] for t in album["tracks"]} == {None}
    with store.transaction() as conn:
        job = conn.execute("SELECT priority,demand_priority,ready FROM jobs").fetchone()
    assert job == {"priority": 100, "demand_priority": 100, "ready": True}
    observe(store, first_page())
    with store.transaction() as conn:
        conn.execute("UPDATE jobs SET ready=false,due_at=now()+interval '7 days'")
    albums.hydrate(store, albums.Hydrate(keys=[ALBUM]))
    with store.transaction() as conn:
        assert conn.execute("SELECT ready FROM jobs").fetchone()["ready"] is False


def client(settings, token=""):
    store = MagicMock()
    store.settings = replace(settings, demand_token=token)
    return TestClient(create_app(store.settings, store, MagicMock(), MagicMock()))


def test_hydrate_endpoint_requires_the_demand_token_and_bounds_requests(settings):
    body = {"keys": [ALBUM], "wait_ms": 0}
    with client(settings) as disabled:
        assert disabled.post("/v1/albums/hydrate", json=body).status_code == 404
    with client(settings, TOKEN) as app, patch.object(
        albums, "hydrate", return_value={"albums": [], "missing": []}
    ) as hydrate:
        assert app.post("/v1/albums/hydrate", json=body).status_code == 401
        headers = {"Authorization": f"Bearer {TOKEN}"}
        assert app.post("/v1/albums/hydrate", json=body, headers=headers).json() == {
            "albums": [], "missing": [],
        }
        too_many = {"keys": [ALBUM] * 5}
        assert app.post("/v1/albums/hydrate", json=too_many, headers=headers).status_code == 422
        slow = {"keys": [ALBUM], "wait_ms": 60000}
        assert app.post("/v1/albums/hydrate", json=slow, headers=headers).status_code == 422
        hydrate.assert_called_once()
