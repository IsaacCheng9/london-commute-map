/**
 * Places that a search can find: the ones the map already knows, how well they
 * match what was typed, and how to join them with those found online. These are
 * plain functions, so nothing here draws or asks another site for anything.
 */
import { cellToLatLng } from "h3-js";
import { OFFICE_HUBS, type HexCommuteCell } from "../../worker/types";
import {
  FIT,
  normalizeQuery,
  scoreMisspelling,
  scoreName,
  simplify,
  type TypedName,
} from "./stationNames";

export type PlaceSource = "hub" | "station" | "postcode" | "outcode" | "area";

export interface LocalPlace {
  readonly id: string;
  readonly label: string;
  readonly subtitle?: string;
  readonly lng: number;
  readonly lat: number;
  readonly source: "hub" | "station";
  readonly hubId?: string;
  readonly aliases?: readonly string[];
}

export interface SearchPlace {
  readonly id: string;
  readonly label: string;
  readonly subtitle: string;
  readonly lng: number;
  readonly lat: number;
  readonly source: PlaceSource;
  readonly hubId?: string;
}

/** What the next chosen result becomes, instead of opening its area. */
export type AddedPlace = "trip" | "home" | "flat" | "workplace";

// Match the basemap's box in scripts/build-pmtiles.sh, which covers the
// commuter towns within 60 km of Charing Cross as well as London.
const LONDON_LAT_MIN = 50.92;
const LONDON_LAT_MAX = 52.1;
const LONDON_LON_MIN = -1.05;
const LONDON_LON_MAX = 0.8;

const MAX_LOCAL_RESULTS = 6;
const BUS_CLUSTER_SUFFIX = " (Bus)";

const STATION_DEDUP_LAT_DELTA = 0.003;
const STATION_DEDUP_LNG_DELTA = 0.004;
const ENTITY_DEDUP_LAT_DELTA = 0.0014;
const ENTITY_DEDUP_LNG_DELTA = 0.0022;
const EXACT_POINT_DEDUP_LAT_DELTA = 0.0001;
const EXACT_POINT_DEDUP_LNG_DELTA = 0.00015;

// Track normalized street lines per Nominatim place without adding extra
// fields to the public SearchPlace shape.
const remoteStreetByPlace = new WeakMap<SearchPlace, string>();

/** Note a place's street, which tells apart places of the same name. */
export function noteStreet(place: SearchPlace, street: string): void {
  remoteStreetByPlace.set(place, normalizeRemoteText(street));
}

export function normalizeRemoteText(text: string): string {
  return text
    .normalize("NFC")
    .trim()
    .toLowerCase()
    .replace(/['.]/g, "")
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, " ")
    .trim();
}

function normalizedAddressParts(subtitle: string): string[] {
  return subtitle
    .split(",")
    .map((part) => normalizeRemoteText(part))
    .filter(
      (part) =>
        part.length > 0 && part !== "london" && part !== "greater london",
    );
}

function subtitlesConflict(
  partsA: readonly string[],
  partsB: readonly string[],
): boolean {
  if (partsA.length === 0 || partsB.length === 0) {
    return false;
  }
  const setA = new Set(partsA);
  const setB = new Set(partsB);
  const aInB = partsA.every((part) => setB.has(part));
  const bInA = partsB.every((part) => setA.has(part));
  return !aInB && !bInA;
}

export function isWithinLondonBounds(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= LONDON_LAT_MIN &&
    lat <= LONDON_LAT_MAX &&
    lng >= LONDON_LON_MIN &&
    lng <= LONDON_LON_MAX
  );
}

function withinCoords(
  a: Pick<SearchPlace, "lat" | "lng">,
  b: Pick<SearchPlace, "lat" | "lng">,
  maxLatDelta: number,
  maxLngDelta: number,
): boolean {
  return (
    Math.abs(a.lat - b.lat) < maxLatDelta &&
    Math.abs(a.lng - b.lng) < maxLngDelta
  );
}

function approxNear(
  a: Pick<SearchPlace, "lat" | "lng">,
  b: Pick<SearchPlace, "lat" | "lng">,
): boolean {
  return withinCoords(a, b, STATION_DEDUP_LAT_DELTA, STATION_DEDUP_LNG_DELTA);
}

export function isDuplicatePlace(
  existing: SearchPlace,
  candidate: SearchPlace,
): boolean {
  const labelA = normalizeRemoteText(existing.label);
  const labelB = normalizeRemoteText(candidate.label);
  if (!labelA || !labelB || labelA !== labelB) {
    return false;
  }

  // Collapse a remote match onto an already-matched local hub or station of
  // the same name within about 300 m so station hexes do not repeat.
  if (
    (existing.source === "hub" || existing.source === "station") &&
    approxNear(existing, candidate)
  ) {
    return true;
  }

  const streetA = remoteStreetByPlace.get(existing) ?? "";
  const streetB = remoteStreetByPlace.get(candidate) ?? "";
  const partsA = normalizedAddressParts(existing.subtitle);
  const partsB = normalizedAddressParts(candidate.subtitle);
  const subA = partsA.join(" ");
  const subB = partsB.join(" ");

  // Never collapse same-name buildings with conflicting streets or address
  // subtitles (including postcodes), even when they sit close together.
  if (streetA && streetB && streetA !== streetB) {
    return false;
  }
  if (subtitlesConflict(partsA, partsB)) {
    return false;
  }

  // Collapse same-name remote entries within about 150 m when they share the
  // same normalized street/subtitle or one lacks a street address (and their
  // subtitles do not conflict).
  if (
    withinCoords(
      existing,
      candidate,
      ENTITY_DEDUP_LAT_DELTA,
      ENTITY_DEDUP_LNG_DELTA,
    ) &&
    ((streetA !== "" && streetA === streetB) ||
      (subA !== "" && subA === subB) ||
      (streetA !== "" && streetB === "") ||
      (streetA === "" && streetB !== ""))
  ) {
    return true;
  }

  // Collapse essentially identical coordinates (about 10 m) when addresses do
  // not conflict.
  return withinCoords(
    existing,
    candidate,
    EXACT_POINT_DEDUP_LAT_DELTA,
    EXACT_POINT_DEDUP_LNG_DELTA,
  );
}

/** Build instant local search targets from preset hubs and loaded hex cells. */
export function buildLocalPlaces(
  cells: readonly HexCommuteCell[] = [],
): LocalPlace[] {
  const places: LocalPlace[] = [];
  const seenNames = new Set<string>();

  for (const hub of OFFICE_HUBS) {
    const aliases: string[] = [];
    if (hub.shortName !== hub.name) {
      aliases.push(hub.shortName);
    }
    if (hub.timetableStation !== hub.name) {
      aliases.push(hub.timetableStation);
    }
    const subtitle =
      hub.timetableStation !== hub.name
        ? `Office hub (${hub.timetableStation})`
        : "Office hub";
    places.push({
      id: `hub:${hub.id}`,
      label: hub.name,
      subtitle,
      lng: hub.lng,
      lat: hub.lat,
      source: "hub",
      hubId: hub.id,
      aliases,
    });
    seenNames.add(normalizeQuery(hub.name));
    // Leave out a station that the button is named after, but let Oxford Circus
    // find its station as well as Mayfair.
    if (hub.timetableStation.startsWith(hub.name)) {
      seenNames.add(normalizeQuery(hub.timetableStation));
    }
  }

  // Pick the canonical entrance hex (coLocatedStations) when present, falling
  // back to the closest mapped cell ranked strictly by station-entrance access
  // time with a deterministic H3 tie-breaker (never by workplace commute).
  const bestByStation = new Map<
    string,
    {
      cell: HexCommuteCell;
      stationName: string;
      isCanonical: boolean;
      accessMins: number;
    }
  >();
  const considerStation = (
    cell: HexCommuteCell,
    rawId: string | undefined,
    rawName: string | undefined,
    accessMins: number,
    isCanonical: boolean,
  ): void => {
    const stationId = rawId?.trim();
    const stationName = rawName?.trim();
    if (!stationId || !stationName) return;
    if (stationName.endsWith(BUS_CLUSTER_SUFFIX)) return;
    const prev = bestByStation.get(stationId);
    if (
      !prev ||
      (isCanonical && !prev.isCanonical) ||
      (isCanonical === prev.isCanonical &&
        (accessMins < prev.accessMins ||
          (accessMins === prev.accessMins && cell.h3Index < prev.cell.h3Index)))
    ) {
      bestByStation.set(stationId, {
        cell,
        stationName,
        isCanonical,
        accessMins,
      });
    }
  };

  for (const cell of cells) {
    const nearestId = cell.nearestStationId?.trim();
    const nearestName = cell.nearestStationName?.trim();
    if (nearestId && nearestName) {
      considerStation(
        cell,
        nearestId,
        nearestName,
        cell.nearestStationMins ?? Number.POSITIVE_INFINITY,
        false,
      );
    } else {
      const routedId = cell.bestStationId?.trim();
      const routedName = cell.bestStationName?.trim();
      if (routedId && routedName) {
        considerStation(
          cell,
          routedId,
          routedName,
          cell.walkMins ?? Number.POSITIVE_INFINITY,
          false,
        );
      }
    }

    if (cell.coLocatedStations) {
      for (const station of cell.coLocatedStations) {
        considerStation(cell, station.id, station.name, station.mins, true);
      }
    }
  }

  for (const [key, entry] of bestByStation.entries()) {
    const name = entry.stationName;
    const normalized = normalizeQuery(name);
    if (seenNames.has(normalized)) continue;
    seenNames.add(normalized);
    const [lat, lng] = cellToLatLng(entry.cell.h3Index);
    places.push({
      id: `station:${key}`,
      label: name,
      subtitle: "Station",
      lng,
      lat,
      source: "station",
    });
  }

  return places;
}

export interface LocalMatches {
  readonly places: readonly SearchPlace[];
  /** Whether the first is clearly the one meant, so that Enter can take it. */
  readonly isClear: boolean;
  /** Whether any is likely, rather than only having the same letters in it. */
  readonly isLikely: boolean;
}

/** Match known stations and office areas at once, with no network delay. */
export function matchLocalPlaces(
  query: string,
  localPlaces: readonly LocalPlace[],
): LocalMatches {
  const typed = { written: normalizeQuery(query), simplified: simplify(query) };
  if (!typed.written) return { places: [], isClear: false, isLikely: false };

  const rank = (score: typeof scoreName) =>
    localPlaces
      .map((place) => {
        const { label, aliases = [], source } = place;
        // Put an office area before its station, unless the station was named.
        const fit = Math.min(
          score(typed, label),
          ...aliases.map((alias) => score(typed, alias) + 0.3),
        );
        return { place, fit: source === "hub" ? fit : fit + 0.2 };
      })
      .filter(({ fit }) => fit < Infinity)
      .sort(
        (a, b) =>
          a.fit - b.fit || a.place.label.localeCompare(b.place.label),
      );
  let matches = rank(scoreName);
  // Try other spellings only if nothing matches, as they take longer.
  if (matches.length === 0) matches = rank(scoreMisspelling);

  return {
    places: matches.slice(0, MAX_LOCAL_RESULTS).map(({ place }) => ({
      id: place.id,
      label: place.label,
      subtitle:
        place.subtitle ?? (place.source === "hub" ? "Office hub" : "Station"),
      lng: place.lng,
      lat: place.lat,
      source: place.source,
      hubId: place.hubId,
    })),
    isClear: isClearMatch(typed, matches),
    isLikely: matches.some(({ fit }) => Math.floor(fit) !== FIT.inside),
  };
}

// Streets that are better known than the small stop so named.
const BETTER_KNOWN_STREET =
  /^((abbey|avenue) road|(church|george|park|wood) street)$/;

/**
 * Take a whole name, or the only one that is unfinished or has a slip in it,
 * but ask about anything else. 'Imperial' could be a college, not a wharf.
 */
function isClearMatch(
  { simplified: typed }: TypedName,
  matches: readonly { readonly place: LocalPlace; readonly fit: number }[],
): boolean {
  const [first, ...others] = matches;
  if (!first || BETTER_KNOWN_STREET.test(typed)) return false;
  const fit = Math.floor(first.fit);
  if (fit === FIT.exact) return true;
  // 'Banks' is more likely to be a slip than the start of Bankside Pier.
  const isStart = fit === FIT.unfinished && !first.place.label.endsWith(" Pier");
  if ((!isStart && fit !== FIT.misspelt) || typed.length < 3) return false;
  // An office area only uses the station, rather than being named after it.
  return others.every(({ place }) => place.source === "hub");
}

export function isRemotePlace(place: SearchPlace): boolean {
  return place.source !== "hub" && place.source !== "station";
}

export function mergePlaces(
  localMatches: readonly SearchPlace[],
  remoteMatches: readonly SearchPlace[],
): SearchPlace[] {
  const merged: SearchPlace[] = [...localMatches];
  for (const remote of remoteMatches) {
    const duplicate = merged.some((existing) =>
      isDuplicatePlace(existing, remote),
    );
    if (!duplicate) {
      merged.push(remote);
    }
  }
  return merged;
}
