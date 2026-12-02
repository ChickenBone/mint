import { useCallback, useState } from "react";
import { Text } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { collectionIdentity } from "@mint/client";
import { useApi } from "../../api";
import { useAuth } from "../../auth";
import { CatalogCollectionRow, CatalogCollectionRows, CatalogCollectionStatus, useCatalogCollection } from "../../components/music/CatalogCollectionSection";
import { CollectionDetail } from "../../components/music/CollectionDetail";
import { Button, Notice } from "../../components/ui/primitives";
import { useResource } from "../../hooks/useResource";
import { colors } from "../../theme/tokens";
import { albumSelection, loadAlbumDetail } from "./album-model";
import { CatalogAlbumScreen, CatalogAlbumRecordings } from "./CatalogAlbumScreen";

export function AlbumScreen() {
  const { serverUrl, user } = useAuth();
  return <AlbumRoute key={JSON.stringify([serverUrl, user?.id])} />;
}

function AlbumRoute() {
  const params = useLocalSearchParams<{ id: string; title?: string; artist?: string }>();
  const id = typeof params.id === "string" ? params.id : "";
  if (/^mbal_[0-9a-f-]{36}$/.test(id)) return <CatalogAlbumScreen key={id} id={id.slice(5)}
    title={typeof params.title === "string" ? params.title : "Catalog album"}
    artist={typeof params.artist === "string" ? params.artist : "MusicBrainz"} />;
  return <LibraryAlbumScreen key={id} id={id} />;
}

function LibraryAlbumScreen({ id }: { id: string }) {
  const api = useApi();
  const [start, setStart] = useState(0);
  const detail = useResource((signal) => loadAlbumDetail(api, id, start, signal), [api, id, start]);
  const catalog = useCatalogCollection(id, detail.reload);
  const first = detail.data?.page.items[0];
  const title = detail.data?.page.title || collectionIdentity(id)?.album || "Album";
  const catalogStatus = catalog.data?.catalog.status;
  const catalogUnavailable = catalogStatus === "unavailable" || catalogStatus === "not_configured";
  // A fully loaded album reads as one list in the source's track order, owned songs among those not imported yet.
  const page = detail.data?.page;
  const order = catalog.data?.order;
  const merged = !!order?.length && !!page && start === 0 && page.items.length >= page.total;
  return <CollectionDetail detail={detail} selection={albumSelection(id)}
    title={title} artwork={first?.thumb} artistLink={first}
    start={start} onStart={setStart} emptyTitle="Nothing imported yet"
    emptyMessage="This album has no songs in the catalog yet."
    actions={<SaveAlbumButton id={id} onSaved={catalog.reload} />}
    annotation={catalog.items.length ? ` · ${catalog.items.length} more not imported yet` : ""}
    hideEmpty={catalog.loading || !!catalog.error || catalog.items.length > 0 || catalogUnavailable}
    interleave={merged && order ? { order, rows: catalog.items.map((recording) => ({ id: recording.id,
      node: <CatalogCollectionRow catalog={catalog} recording={recording} /> })) } : undefined}
    afterTracks={<>
      {merged ? <CatalogCollectionStatus catalog={catalog} /> : <CatalogCollectionRows catalog={catalog} />}
      {catalogStatus === "unavailable" ? <Notice title="More catalog music is unavailable"
        message="Your library remains available. Try again shortly." retry={catalog.reload} /> :
        catalogStatus === "not_configured" ? <Notice title="Catalog search is not configured"
          message="Your library and any connected catalog editions remain available." /> : null}
      <CatalogAlbumRecordings key={id} id={id} local collectionItems={catalog.items} />
    </>} />;
}

/** Saves the album to Your Library and queues its songs for import, without liking any song. */
function SaveAlbumButton({ id, onSaved }: { id: string; onSaved(): void }) {
  const api = useApi();
  const state = useResource((signal) => api ? api.albumSaved(id, signal) : Promise.resolve(null), [api, id]);
  const [override, setOverride] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const saved = override ?? state.data?.saved ?? false;
  const toggle = useCallback(async () => {
    if (!api) return;
    const next = !saved;
    setBusy(true); setOverride(next); setMessage("");
    try {
      const result = await api.setAlbumSaved(id, next);
      const adding = (result.queued ?? 0) + (result.importing ?? 0);
      setMessage(next ? adding ? `Added to Your Library · importing ${adding} ${adding === 1 ? "song" : "songs"}` : "Added to Your Library" : "Removed from Your Library");
      if (next) onSaved();
    } catch (error) {
      setOverride(!next);
      setMessage(error instanceof Error ? error.message : "Your library could not be updated.");
    } finally { setBusy(false); }
  }, [api, id, onSaved, saved]);
  return <>
    <Button label={saved ? "Saved" : "Save"} icon={saved ? "heart" : "heart-outline"} quiet busy={busy}
      disabled={!api || state.loading} onPress={() => void toggle()} />
    {message ? <Text accessibilityLiveRegion="polite" style={{ color: colors.muted, alignSelf: "center" }}>{message}</Text> : null}
  </>;
}