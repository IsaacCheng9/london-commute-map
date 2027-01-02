import { cellToLatLng } from "h3-js";
import { sha256, sha256Hex } from "./compactFiles";
import {
  haversineMetres,
  isSouthOfThames,
  walkingDistanceMetres,
} from "./thames";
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
  haversineMetres(lat, lng, to.lat, to.lng);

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

interface ParsedPlacesColumns {
  readonly names: readonly string[];
  readonly lats: Float64Array;
  readonly lngs: Float64Array;
  readonly details: Uint8Array;
  readonly indexCol: Uint16Array;
}

function buildPlace(
  { names, lats, lngs, details }: ParsedPlacesColumns,
  placeIdx: number,
): NearbyPlace {
  const detail = details[placeIdx]!;
  const phase = PHASES[detail >> 2];
  const rating = RATINGS[detail & 3];
  return {
    name: names[placeIdx]!,
    lat: lats[placeIdx]!,
    lng: lngs[placeIdx]!,
    ...(phase ? { phase } : {}),
    ...(rating ? { rating } : {}),
  };
}

/**
 * Build the v1/v2 lookup outside `parsePlaces` so the returned closure never
 * captures the raw binary buffer or its DataView.
 */
function makeColumnLookup(
  h3Indexes: readonly string[],
  numHexes: number,
  columns: readonly PlaceKey[],
  data: ParsedPlacesColumns,
): PlaceLookup {
  const { indexCol, names } = data;
  return (h3Index) => {
    const row = h3Indexes.indexOf(h3Index);
    if (row < 0) return {};
    return Object.fromEntries(
      columns.flatMap((key, column) => {
        const rawIdx = indexCol[column * numHexes + row]!;
        return rawIdx > 0 && rawIdx <= names.length
          ? [[key, buildPlace(data, rawIdx - 1)]]
          : [];
      }),
    );
  };
}

/**
 * Build the v3 lookup outside `parsePlaces` so the returned closure never
 * captures the raw binary buffer or its DataView, and only materialises
 * NearbyPlace objects for places within 5 km of the requested area.
 */
function makeNearestLookup(
  h3Indexes: readonly string[],
  data: ParsedPlacesColumns,
  parkMinsCol: Uint8Array,
  placeKinds: Uint16Array,
): PlaceLookup {
  const { indexCol, names, lats, lngs } = data;
  const numPlaces = names.length;
  return (h3Index) => {
    const row = h3Indexes.indexOf(h3Index);
    if (row < 0) return {};
    const parks: NearbyPlace[] = [];
    for (let i = row * NUM_NEAREST; i < (row + 1) * NUM_NEAREST; i += 1) {
      const rawIdx = indexCol[i]!;
      if (rawIdx > 0 && rawIdx <= numPlaces) {
        parks.push({ ...buildPlace(data, rawIdx - 1), mins: parkMinsCol[i]! });
      }
    }

    const [lat, lng] = cellToLatLng(h3Index);
    const homeSouth = isSouthOfThames(lat, lng);
    const near: { place: NearbyPlace; kind: number; metres: number }[] = [];
    for (let i = 0; i < numPlaces; i += 1) {
      const kind = placeKinds[i]!;
      if (!kind) continue;
      const placeLat = lats[i]!;
      // Leave out most places first, as 5 km is under 0.05 degrees of latitude.
      if (Math.abs(placeLat - lat) >= 0.05) continue;
      const placeLng = lngs[i]!;
      const straight = haversineMetres(lat, lng, placeLat, placeLng);
      if (straight > MAX_METRES) continue;
      const placeSouth = isSouthOfThames(placeLat, placeLng);
      const metres =
        placeSouth === homeSouth
          ? straight
          : walkingDistanceMetres(
              lat,
              lng,
              placeLat,
              placeLng,
              homeSouth,
              placeSouth,
            );
      if (metres > MAX_METRES) continue;
      near.push({ place: buildPlace(data, i), kind, metres });
    }
    // Sorting keeps the file's order for places at one point.
    near.sort((a, b) => a.metres - b.metres);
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
  const latsOffset = parkMins + (isLatest ? numIndexes : 0);
  const kindsOffset = latsOffset + 9 * numPlaces;
  const scale = isLatest ? 10_000_000 : 100_000;
  const decoder = new TextDecoder();
  const names: string[] = new Array(numPlaces);
  const lats = new Float64Array(numPlaces);
  const lngs = new Float64Array(numPlaces);
  let offset = kindsOffset + (isLatest ? 2 * numPlaces : 0);
  for (let i = 0; i < numPlaces; i += 1) {
    const end = offset + 1 + view.getUint8(offset);
    names[i] = decoder.decode(bytes.subarray(offset + 1, end));
    lats[i] = view.getInt32(latsOffset + 4 * i, true) / scale;
    lngs[i] = view.getInt32(latsOffset + 4 * (numPlaces + i), true) / scale;
    offset = end;
  }
  if (offset !== bytes.byteLength) {
    throw new Error("places.bin has the wrong length.");
  }

  // Copy needed typed columns out of `bytes` so the raw buffer can be freed.
  const details = bytes.slice(
    latsOffset + 8 * numPlaces,
    latsOffset + 9 * numPlaces,
  );
  const indexCol = new Uint16Array(numIndexes);
  for (let i = 0; i < numIndexes; i += 1) {
    indexCol[i] = view.getUint16(HEADER_BYTES + 2 * i, true);
  }
  const data: ParsedPlacesColumns = { names, lats, lngs, details, indexCol };

  if (columns) {
    return makeColumnLookup(h3Indexes, numHexes, columns, data);
  }
  const parkMinsCol = bytes.slice(parkMins, parkMins + numIndexes);
  const placeKinds = new Uint16Array(numPlaces);
  for (let i = 0; i < numPlaces; i += 1) {
    placeKinds[i] = view.getUint16(kindsOffset + 2 * i, true);
  }
  return makeNearestLookup(h3Indexes, data, parkMinsCol, placeKinds);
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
    neighbourhoodDigest,
  }: Pick<
    RemoteSnapshotBundle,
    "manifest" | "neighbourhood" | "neighbourhoodBytes"
  > & { readonly neighbourhoodDigest?: Uint8Array | Promise<Uint8Array> },
  fetchImpl: typeof fetch = fetch,
): Promise<PlaceLookup> {
  const noPlaces: PlaceLookup = () => ({});
  if (
    !manifest?.placesSha256 ||
    !neighbourhood ||
    (!neighbourhoodDigest && !neighbourhoodBytes)
  ) {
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
    const digest = neighbourhoodDigest
      ? await neighbourhoodDigest
      : await sha256(neighbourhoodBytes!);
    return parsePlaces(
      new Uint8Array(await new Response(unpacked).arrayBuffer()),
      neighbourhood.hexH3Indices,
      digest,
    );
  } catch {
    return noPlaces;
  }
}
