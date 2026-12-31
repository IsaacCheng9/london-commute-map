import { sha256, sha256Hex } from "./compactFiles";
import {
  fetchBinaryAssetWithTimeout,
  LCMN_V3_SCHOOL_COLUMNS,
  type RemoteSnapshotBundle,
} from "./snapshotClient";
import type { NearbyPlace, NearestPlaces, PlaceKey } from "./types";

const PLACES_TIMEOUT_MS = 20_000;
const HEADER_BYTES = 48;
// Follow PLACE_COLUMNS, SCHOOL_PHASES and Place.detail in etl's places.py.
const COLUMNS: readonly PlaceKey[] = [
  "park",
  "shop",
  "gym",
  "good_any",
  "gp",
  "hospital",
  ...LCMN_V3_SCHOOL_COLUMNS,
  "convenience",
];
/** Later versions only add columns, so each version has the first few. */
const COLUMNS_BY_VERSION: Readonly<Record<number, readonly PlaceKey[]>> = {
  1: COLUMNS.slice(0, -1),
  2: COLUMNS,
};
const PHASES = [
  "",
  "Primary",
  "Secondary",
  "All-through",
  "Sixth form",
  "Nursery",
  "Special",
  "Alternative provision",
];
const RATINGS = [undefined, "expected", "good", "outstanding"] as const;

export type PlaceLookup = (h3Index: string) => NearestPlaces;

/**
 * Read an unpacked places.bin (LCMP v1 or v2), whose areas follow the order of
 * the neighbourhood.bin with this SHA-256. Throw if the two don't belong
 * together.
 */
export function parsePlaces(
  bytes: Uint8Array,
  h3Indexes: readonly string[],
  digest: Uint8Array,
): PlaceLookup {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const numHexes = view.getUint32(8, true);
  const numPlaces = view.getUint32(12, true);
  const columns = COLUMNS_BY_VERSION[view.getUint16(4, true)];
  if (
    new TextDecoder().decode(bytes.subarray(0, 4)) !== "LCMP" ||
    !columns ||
    view.getUint16(6, true) !== 0 ||
    numHexes !== h3Indexes.length ||
    digest.length !== 32 ||
    digest.some((byte, i) => byte !== bytes[16 + i])
  ) {
    throw new Error("places.bin does not match neighbourhood.bin.");
  }

  const lats = HEADER_BYTES + 2 * numHexes * columns.length;
  const places: NearbyPlace[] = [];
  let offset = lats + 9 * numPlaces;
  for (let i = 0; i < numPlaces; i += 1) {
    const end = offset + 1 + view.getUint8(offset);
    const detail = view.getUint8(lats + 8 * numPlaces + i);
    const phase = PHASES[detail >> 2];
    const rating = RATINGS[detail & 3];
    places.push({
      name: new TextDecoder().decode(bytes.subarray(offset + 1, end)),
      lat: view.getInt32(lats + 4 * i, true) / 100_000,
      lng: view.getInt32(lats + 4 * (numPlaces + i), true) / 100_000,
      ...(phase ? { phase } : {}),
      ...(rating ? { rating } : {}),
    });
    offset = end;
  }
  if (offset !== bytes.byteLength) {
    throw new Error("places.bin has the wrong length.");
  }

  return (h3Index) => {
    const row = h3Indexes.indexOf(h3Index);
    if (row < 0) return {};
    return Object.fromEntries(
      columns.flatMap((key, column) => {
        const at = HEADER_BYTES + 2 * (column * numHexes + row);
        const place = places[view.getUint16(at, true) - 1];
        return place ? [[key, place]] : [];
      }),
    );
  };
}

/**
 * Download the names behind the walking times. Give none if the snapshot has
 * no usable file, and throw only if the download fails, so it can be retried.
 */
export async function loadNearestPlaces(
  baseUrl: string,
  { manifest, neighbourhood, neighbourhoodBytes }: RemoteSnapshotBundle,
  fetchImpl: typeof fetch = fetch,
): Promise<PlaceLookup> {
  const noPlaces: PlaceLookup = () => ({});
  if (!manifest?.placesSha256 || !neighbourhood || !neighbourhoodBytes) {
    return noPlaces;
  }
  const url = `${baseUrl.replace(/\/+$/, "")}/places.bin`;
  const packed = await fetchBinaryAssetWithTimeout(
    url,
    fetchImpl,
    PLACES_TIMEOUT_MS,
  );
  try {
    // Two builds can have the same neighbourhood.bin but different names.
    if ((await sha256Hex(packed)) !== manifest.placesSha256) return noPlaces;
    // Unpack here, because R2 doesn't mark the file as compressed.
    const unpacked = new Blob([packed as BlobPart])
      .stream()
      .pipeThrough(new DecompressionStream("gzip"));
    return parsePlaces(
      new Uint8Array(await new Response(unpacked).arrayBuffer()),
      neighbourhood.hexH3Indices,
      await sha256(neighbourhoodBytes),
    );
  } catch {
    return noPlaces;
  }
}
