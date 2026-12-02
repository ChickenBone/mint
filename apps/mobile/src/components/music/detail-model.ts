import type { MintApi, PlayerCollection } from "@mint/client";

export const detailPageSize = 100;

export type OrderedRow<L, C> = { kind: "library"; item: L } | { kind: "catalog"; item: C };

/** One album list: library and catalog rows merged by the catalog's source order; unlisted rows follow, library first. */
export function interleaveByOrder<L extends { id: string }, C extends { id: string }>(
  library: readonly L[], catalog: readonly C[], order: readonly string[],
): OrderedRow<L, C>[] {
  const rank = new Map(order.map((id, index) => [id, index]));
  const rows: OrderedRow<L, C>[] = [...library.map((item) => ({ kind: "library" as const, item })),
    ...catalog.map((item) => ({ kind: "catalog" as const, item }))];
  const position = (row: OrderedRow<L, C>) => rank.get(row.item.id) ?? Number.MAX_SAFE_INTEGER;
  return rows.map((row, index) => ({ row, index }))
    .sort((a, b) => position(a.row) - position(b.row) || a.index - b.index).map(({ row }) => row);
}

export async function loadCollectionTracks(api: Pick<MintApi, "catalog"> | null,
  selection: PlayerCollection, start: number, signal: AbortSignal) {
  if (!api) throw new Error("Sign in to load this music.");
  return api.catalog({ type: "track", kind: selection.kind, id: "id" in selection ? selection.id : undefined,
    size: detailPageSize, start }, signal);
}
