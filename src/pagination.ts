/**
 * Walks an MplusKASSA `syncMarker` / `syncMarkerLimit` endpoint page by page.
 *
 * MplusKASSA filters `syncMarker` inclusively (`>=`), so each subsequent page
 * starts at `maxSyncMarker + 1`. Stops on an empty page or a page shorter than
 * `pageSize`, and throws if `syncMarker` fails to advance (preventing infinite loops).
 */
export async function* paginateBySyncMarker<T extends { syncMarker?: number }>(
  fetchPage: (syncMarker: number, syncMarkerLimit: number) => Promise<T[]>,
  startMarker = 0,
  pageSize = 1000,
): AsyncGenerator<T, void, undefined> {
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new Error(`syncMarkerLimit must be a positive integer (got ${pageSize})`);
  }
  let marker = startMarker;
  while (true) {
    const page = await fetchPage(marker, pageSize);
    if (page.length === 0) return;
    let maxMarker = -Infinity;
    for (const item of page) {
      if (item.syncMarker !== undefined && item.syncMarker > maxMarker) {
        maxMarker = item.syncMarker;
      }
      yield item;
    }
    if (page.length < pageSize) return;
    if (maxMarker === -Infinity || maxMarker + 1 <= marker) {
      throw new Error(`Pagination did not advance: syncMarker stayed at ${marker}`);
    }
    marker = maxMarker + 1;
  }
}
