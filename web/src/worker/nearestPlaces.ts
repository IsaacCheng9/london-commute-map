import { cellToLatLng } from "h3-js";
import { sha256, sha256Hex } from "./compactFiles";
import { haversineKm } from "./directWalk";
import {
  fetchPinnedBinary,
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
/** The first versions have one place for each area and column. */
const COLUMNS_BY_VERSION: Readonly<Record<number, readonly PlaceKey[]>> = {
  1: COLUMNS.slice(0, -1),
  2: COLUMNS,
};
// Follow etl's NUM_NEAREST, OSM_MAX_DIST_M, WALK_DETOUR_FACTOR and
// WALK_SPEED_MPM, so that the minutes match the ones in neighbourhood.bin.
const NUM_NEAREST = 3;
const MAX_METRES = 5_000;
const WALK_MINS_PER_METRE = 1.25 / 75;
// The builder's Earth has a slightly longer radius than haversineKm's.
const METRES_PER_KM = 1_000 * (6_371.0088 / 6_371);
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

const metresBetween = (lat: number, lng: number, to: NearbyPlace) =>
  haversineKm(lat, lng, to.lat, to.lng) * METRES_PER_KM;

/** Give a name's words in lower case without accents, with spaces around. */
function plainWords(name: string): string {
  const letters = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[\u0300-\u036f'\u2019]/g, "")
    .replaceAll("&", " and ");
  const words = letters.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  // One shop can have both spellings, as on Oxford Street.
  return ` ${words.replace("marks and spencer", "m and s")} `;
}

/**
 * Tell whether two places are one that is mapped twice, such as a shop's point
 * and its building, or two of a hospital's entrances.
 */
function isSamePlace(key: PlaceKey, a: NearbyPlace, b: NearbyPlace): boolean {
  // Ofsted lists each school once, and two can share a site and most of a name.
  if (a.rating) return false;
  // Big sites can be 135 metres from themselves, but some chains have two small
  // shops within 80. Without a name, only trust places that almost touch.
  const maxMetres = !a.name || !b.name ? 25 : key === "convenience" ? 50 : 150;
  if (metresBetween(a.lat, a.lng, b) > maxMetres) return false;
  const [first, second] = [plainWords(a.name), plainWords(b.name)];
  return (
    !a.name || !b.name || first.includes(second) || second.includes(first)
  );
}

/** Name an unnamed place after the closest one that is probably the same. */
function borrowName(
  key: PlaceKey,
  to: NearbyPlace,
  places: readonly { readonly place: NearbyPlace }[],
): string {
  const metres = (place: NearbyPlace) => metresBetween(to.lat, to.lng, place);
  const [closest] = places
    .map(({ place }) => place)
    .filter((place) => place.name && isSamePlace(key, to, place))
    .sort((a, b) => metres(a) - metres(b));
  return closest?.name ?? "";
}

/** Put the nearest place first, with the others inside it. */
function withAlternatives(places: readonly NearbyPlace[]) {
  const [nearest, ...alternatives] = places;
  return nearest && { ...nearest, alternatives };
}

/**
 * Read an unpacked places.bin (LCMP v1 to v3), whose areas follow the order of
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
  const version = view.getUint16(4, true);
  const columns = COLUMNS_BY_VERSION[version];
  const isLatest = version === 3;
  if (
    new TextDecoder().decode(bytes.subarray(0, 4)) !== "LCMP" ||
    !(columns || isLatest) ||
    view.getUint16(6, true) !== 0 ||
    numHexes !== h3Indexes.length ||
    digest.length !== 32 ||
    digest.some((byte, i) => byte !== bytes[16 + i])
  ) {
    throw new Error("places.bin does not match neighbourhood.bin.");
  }

  // Version 3 starts with three parks for each area, and the minutes to each.
  const numIndexes = numHexes * (columns?.length ?? NUM_NEAREST);
  const parkMins = HEADER_BYTES + 2 * numIndexes;
  const lats = parkMins + (isLatest ? numIndexes : 0);
  const kinds = lats + 9 * numPlaces;
  const scale = isLatest ? 10_000_000 : 100_000;
  const decoder = new TextDecoder();
  const places: NearbyPlace[] = [];
  let offset = kinds + (isLatest ? 2 * numPlaces : 0);
  for (let i = 0; i < numPlaces; i += 1) {
    const end = offset + 1 + view.getUint8(offset);
    const detail = view.getUint8(lats + 8 * numPlaces + i);
    const phase = PHASES[detail >> 2];
    const rating = RATINGS[detail & 3];
    places.push({
      name: decoder.decode(bytes.subarray(offset + 1, end)),
      lat: view.getInt32(lats + 4 * i, true) / scale,
      lng: view.getInt32(lats + 4 * (numPlaces + i), true) / scale,
      ...(phase ? { phase } : {}),
      ...(rating ? { rating } : {}),
    });
    offset = end;
  }
  if (offset !== bytes.byteLength) {
    throw new Error("places.bin has the wrong length.");
  }
  const placeAt = (index: number) =>
    places[view.getUint16(HEADER_BYTES + 2 * index, true) - 1];

  if (columns) {
    return (h3Index) => {
      const row = h3Indexes.indexOf(h3Index);
      if (row < 0) return {};
      return Object.fromEntries(
        columns.flatMap((key, column) => {
          const place = placeAt(column * numHexes + row);
          return place ? [[key, place]] : [];
        }),
      );
    };
  }

  return (h3Index) => {
    const row = h3Indexes.indexOf(h3Index);
    if (row < 0) return {};
    const parks: NearbyPlace[] = [];
    for (let i = row * NUM_NEAREST; i < (row + 1) * NUM_NEAREST; i += 1) {
      const park = placeAt(i);
      if (park) parks.push({ ...park, mins: view.getUint8(parkMins + i) });
    }

    const [lat, lng] = cellToLatLng(h3Index);
    const near = places
      .map((place, i) => ({ place, kind: view.getUint16(kinds + 2 * i, true) }))
      // Leave out most places first, as 5 km is under 0.05 degrees of latitude.
      .filter(({ place, kind }) => kind && Math.abs(place.lat - lat) < 0.05)
      .map((item) => ({ ...item, metres: metresBetween(lat, lng, item.place) }))
      .filter(({ metres }) => metres <= MAX_METRES)
      // Sorting keeps the file's order for places at one point.
      .sort((a, b) => a.metres - b.metres);
    const nearest = COLUMNS.map((key, column) => {
      const chosen: NearbyPlace[] = key === "park" ? parks : [];
      const ofKind = near.filter(({ kind }) => (kind >> column) & 1);
      for (const { place, metres } of ofKind) {
        if (chosen.length === NUM_NEAREST) break;
        if (chosen.some((other) => isSamePlace(key, place, other))) continue;
        chosen.push({
          ...place,
          name: place.name || borrowName(key, place, ofKind),
          mins: Math.round(metres * WALK_MINS_PER_METRE),
        });
      }
      return [key, withAlternatives(chosen)] as const;
    });
    return Object.fromEntries(nearest.filter(([, place]) => place));
  };
}

/**
 * Download the names behind the walking times. Give none if the snapshot has
 * no usable file, and throw only if the download fails, so it can be retried.
 */
export async function loadNearestPlaces(
  baseUrl: string,
  {
    manifest,
    neighbourhood,
    neighbourhoodBytes,
  }: Pick<
    RemoteSnapshotBundle,
    "manifest" | "neighbourhood" | "neighbourhoodBytes"
  >,
  fetchImpl: typeof fetch = fetch,
): Promise<PlaceLookup> {
  const noPlaces: PlaceLookup = () => ({});
  if (!manifest?.placesSha256 || !neighbourhood || !neighbourhoodBytes) {
    return noPlaces;
  }
  // Fetch from the manifest's immutable directory when available, falling back
  // to the base URL if that directory was pruned.
  const packed = await fetchPinnedBinary(
    baseUrl,
    "places.bin",
    manifest,
    fetchImpl,
    performance.now() + PLACES_TIMEOUT_MS,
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
