"""Album tracklists on demand: a viewed album is hydrated first (P0) and read back in source order.

Hydration only schedules the album's normal source lookup at the top priority. Jobs still pass source
enablement, pauses and shared host budgets when claimed, and no track identity is inferred here.
"""

import threading
import time
from typing import Annotated

from pydantic import BaseModel, Field

from catalog.providers import lookup_task

HYDRATE_PRIORITY = 100
MAX_ALBUMS = 4
MAX_TRACKS = 200
MAX_WAIT_MS = 5000
POLL_SECONDS = 0.25
# Sources whose album lookup reports an ordered listing and its track count.
LISTED_SOURCES = ("deezer", "ytmusic")
AlbumKey = Annotated[str, Field(min_length=1, max_length=150, pattern=r"^[^\s/?#]+$")]
PENDING = "NOT dead AND (ready OR due_at<=now() OR lease_until>now())"
# One wait slot per concurrent album page; extra callers get the current answer immediately.
waiting = threading.BoundedSemaphore(4)


class Hydrate(BaseModel):
    keys: Annotated[list[AlbumKey], Field(min_length=1, max_length=MAX_ALBUMS)]
    wait_ms: Annotated[int, Field(ge=0, le=MAX_WAIT_MS)] = 0


def schedule(conn, store, album) -> None:
    source = album["source"]
    if not store.settings.enabled(source):
        return
    try:
        task = lookup_task(source, "album")
    except ValueError:
        return
    store.enqueue(
        conn, task, album["country"], "album", album["provider_id"], HYDRATE_PRIORITY,
        demand_priority=HYDRATE_PRIORITY,
    )
    if source in LISTED_SOURCES:
        # Albums looked up before tracklists were recorded have no listing: refresh once now.
        conn.execute(
            f"""UPDATE jobs SET due_at=now(),ready=true
                WHERE key=%s AND NOT ({PENDING}) AND NOT dead AND attempts=0
                  AND NOT EXISTS (SELECT 1 FROM album_tracklists WHERE album_key=%s)""",
            (f"{task}:{album['key']}:0", album["key"]),
        )


def read(conn, key: str) -> dict | None:
    album = conn.execute(
        """SELECT key,source,country,kind,provider_id,title,artist,url FROM entities
           WHERE key=%s AND kind='album'""",
        (key,),
    ).fetchone()
    if album is None:
        return None
    listing = conn.execute(
        "SELECT expected FROM album_tracklists WHERE album_key=%s", (key,)
    ).fetchone()
    # Listed songs first in source order, then songs only known through album edges.
    tracks = conn.execute(
        """SELECT e.key,e.source,e.provider_id,e.title,e.artist,e.album,e.url,
                  t.disc,t.position,(a.metadata->>'duration_ms')::bigint AS duration_ms
           FROM (
             SELECT song_key,disc,position FROM album_tracks WHERE album_key=%s
             UNION ALL
             SELECT g.source,NULL,NULL FROM edges g
             WHERE g.target=%s AND g.relation='album'
               AND NOT EXISTS (
                 SELECT 1 FROM album_tracks x WHERE x.album_key=%s AND x.song_key=g.source)
           ) t
           JOIN entities e ON e.key=t.song_key AND e.kind='song'
           LEFT JOIN entity_annotations a ON a.key=e.key
           ORDER BY t.position IS NULL,coalesce(t.disc,1),t.position,e.title,e.key
           LIMIT %s""",
        (key, key, key, MAX_TRACKS + 1),
    ).fetchall()
    pending = conn.execute(
        f"SELECT count(*) AS count FROM jobs WHERE entity_key=%s AND {PENDING}", (key,)
    ).fetchone()["count"]
    expected = listing["expected"] if listing else None
    listed = sum(1 for track in tracks if track["position"] is not None)
    observed = listed or len(tracks)
    if expected is not None and observed >= expected:
        status = "complete"
    elif pending:
        status = "hydrating"
    elif not tracks:
        status = "empty"
    elif expected is not None and observed < expected:
        status = "partial"
    else:
        status = "complete"
    return {
        "key": album["key"], "source": album["source"], "title": album["title"],
        "artist": album["artist"], "url": album["url"], "expected": expected,
        "observed": observed, "status": status, "tracks": tracks[:MAX_TRACKS],
        "tracks_truncated": len(tracks) > MAX_TRACKS,
    }


def hydrate(store, request: Hydrate) -> dict:
    keys = list(dict.fromkeys(request.keys))
    with store.transaction() as conn:
        conn.execute("SET LOCAL statement_timeout='5000ms'")
        for key in keys:
            album = conn.execute(
                """SELECT key,source,country,provider_id FROM entities
                   WHERE key=%s AND kind='album'""",
                (key,),
            ).fetchone()
            if album is not None:
                current = read(conn, key)
                if current["status"] not in ("complete", "partial") or (
                    album["source"] in LISTED_SOURCES and current["expected"] is None
                ):
                    schedule(conn, store, album)
    deadline = time.monotonic() + request.wait_ms / 1000
    held = request.wait_ms > 0 and waiting.acquire(blocking=False)
    try:
        while True:
            with store.transaction() as conn:
                albums = [read(conn, key) for key in keys]
            settled = all(album is None or album["status"] != "hydrating" for album in albums)
            if not held or settled or time.monotonic() >= deadline:
                break
            time.sleep(POLL_SECONDS)
    finally:
        if held:
            waiting.release()
    return {
        "albums": [album for album in albums if album is not None],
        "missing": [key for key, album in zip(keys, albums) if album is None],
    }
