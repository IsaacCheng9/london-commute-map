import { cellToLatLng } from "h3-js";
import { OFFICE_HUBS, type HexCommuteCell } from "../worker/types";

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

export interface LocationSearchHandlers {
  readonly onInspectPlace: (place: SearchPlace) => void;
  readonly onSetWorkplace: (slot: "A" | "B", place: SearchPlace) => void;
  readonly onAddPlace?: (place: SearchPlace) => void;
  readonly onSetHome?: (place: SearchPlace) => void;
  readonly onAddFlat?: (place: SearchPlace) => void;
}

export interface LocationSearchOptions {
  readonly debounceMs?: number;
  readonly nominatimMinIntervalMs?: number;
  readonly nominatimUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

/** What the next chosen result becomes, instead of opening its area. */
export type AddedPlace = "trip" | "home" | "flat" | "workplace";

type RemoteQueryKind = "postcode" | "outcode" | "place";

const FULL_POSTCODE_RE = /^[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}$/i;
const OUTCODE_RE = /^[A-Z]{1,2}\d[A-Z\d]?$/i;

const DEFAULT_PLACEHOLDER = "Search station, postcode, or place...";
const ADD_PLACEHOLDERS: Readonly<Record<AddedPlace, string>> = {
  trip: "Search for a place to add...",
  home: "Search for your current home...",
  flat: "Search for the flat's postcode...",
  workplace: "Station, postcode or place",
};

const DEFAULT_NOMINATIM_URL = "https://nominatim.openstreetmap.org/search";

// Match the basemap's box in scripts/build-pmtiles.sh, which covers the
// commuter towns within 60 km of Charing Cross as well as London.
const LONDON_LAT_MIN = 50.92;
const LONDON_LAT_MAX = 52.1;
const LONDON_LON_MIN = -1.05;
const LONDON_LON_MAX = 0.8;

const MAX_LOCAL_RESULTS = 6;
const POSTCODE_DEBOUNCE_MS = 220;
const NOMINATIM_MIN_INTERVAL_MS = 1000;
const POSTCODE_MIN_INTERVAL_MS = 1000;
const MAX_REMOTE_CACHE_ENTRIES = 64;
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

// Share the Nominatim 1 req/s rate limit across all LocationSearch instances.
let sharedLastNominatimRequestAt: number | null = null;

/** Reset the shared Nominatim rate-limit timestamp between unit tests. */
export function resetNominatimRateLimitForTests(): void {
  sharedLastNominatimRequestAt = null;
}

function getRemainingWaitMs(
  lastRequestAt: number | null,
  minIntervalMs: number,
): number {
  return lastRequestAt === null
    ? 0
    : Math.max(0, minIntervalMs - (performance.now() - lastRequestAt));
}

function resolveDefaultNominatimUrl(): string {
  return (
    asNonEmptyString(import.meta.env.VITE_NOMINATIM_URL) ??
    DEFAULT_NOMINATIM_URL
  );
}

interface PostcodeApiResult {
  readonly postcode?: unknown;
  readonly outcode?: unknown;
  readonly longitude?: unknown;
  readonly latitude?: unknown;
  readonly admin_district?: unknown;
  readonly admin_ward?: unknown;
}

interface PostcodeApiResponse {
  readonly result?: PostcodeApiResult | null;
}

interface NominatimAddress {
  readonly house_number?: unknown;
  readonly road?: unknown;
  readonly pedestrian?: unknown;
  readonly square?: unknown;
  readonly footway?: unknown;
  readonly neighbourhood?: unknown;
  readonly quarter?: unknown;
  readonly suburb?: unknown;
  readonly city_district?: unknown;
  readonly borough?: unknown;
  readonly city?: unknown;
  readonly town?: unknown;
  readonly village?: unknown;
  readonly county?: unknown;
  readonly postcode?: unknown;
}

interface NominatimResult {
  readonly place_id?: unknown;
  readonly osm_id?: unknown;
  readonly lat?: unknown;
  readonly lon?: unknown;
  readonly name?: unknown;
  readonly display_name?: unknown;
  readonly address?: NominatimAddress;
}

type JsonFetchResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly status: number | null };

export type OutcodeFetchResult =
  | { readonly status: "found"; readonly place: SearchPlace }
  | { readonly status: "not_found" }
  | { readonly status: "error" };

function classifyRemoteQuery(trimmed: string): RemoteQueryKind {
  if (FULL_POSTCODE_RE.test(trimmed)) return "postcode";
  if (OUTCODE_RE.test(trimmed)) return "outcode";
  return "place";
}

function remoteCacheKey(kind: RemoteQueryKind, query: string): string {
  const trimmedLower = query
    .normalize("NFC")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  const normalized = trimmedLower.replace(/['\u2019]/g, "").trim();
  return `${kind}:${normalized || trimmedLower}`;
}

function normalizeRemoteText(text: string): string {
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

function normalizeQuery(text: string): string {
  return text
    .toLowerCase()
    .replace(/['.]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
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

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function formatAdminField(value: unknown): string | null {
  if (typeof value === "string") {
    return asNonEmptyString(value);
  }
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => asNonEmptyString(item))
      .filter((item): item is string => item !== null);
    if (parts.length === 0) return null;
    return parts.slice(0, 2).join(", ");
  }
  return null;
}

function parseCoordinate(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function firstDisplaySegment(displayName: unknown): string | null {
  const full = asNonEmptyString(displayName);
  if (!full) return null;
  const first = full.split(",")[0]?.trim();
  return first && first.length > 0 ? first : null;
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

function isDuplicatePlace(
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
    seenNames.add(normalizeQuery(hub.timetableStation));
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

/** Match local preset hubs and loaded stations synchronously with zero network delay. */
export function matchLocalPlaces(
  query: string,
  localPlaces: readonly LocalPlace[],
): SearchPlace[] {
  const normalizedQuery = normalizeQuery(query);
  if (!normalizedQuery) {
    return [];
  }

  const scored: Array<{ place: SearchPlace; score: number }> = [];
  for (const item of localPlaces) {
    const candidates = [item.label, ...(item.aliases ?? [])]
      .map((value) => normalizeQuery(value))
      .filter((value) => value.length > 0);

    let bestScore = Number.POSITIVE_INFINITY;
    for (const candidate of candidates) {
      if (candidate === normalizedQuery) {
        bestScore = Math.min(bestScore, 0);
      } else if (candidate.startsWith(normalizedQuery)) {
        bestScore = Math.min(bestScore, 1);
      } else if (candidate.includes(` ${normalizedQuery}`)) {
        bestScore = Math.min(bestScore, 2);
      } else if (candidate.includes(normalizedQuery)) {
        bestScore = Math.min(bestScore, 3);
      }
    }

    if (bestScore < Number.POSITIVE_INFINITY) {
      const sourceBias = item.source === "hub" ? 0 : 0.25;
      scored.push({
        score: bestScore + sourceBias,
        place: {
          id: item.id,
          label: item.label,
          subtitle:
            item.subtitle ??
            (item.source === "hub" ? "Office hub" : "Station"),
          lng: item.lng,
          lat: item.lat,
          source: item.source,
          hubId: item.hubId,
        },
      });
    }
  }

  scored.sort(
    (a, b) => a.score - b.score || a.place.label.localeCompare(b.place.label),
  );
  return scored.slice(0, MAX_LOCAL_RESULTS).map((entry) => entry.place);
}

async function fetchJsonResult<T>(
  url: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<JsonFetchResult<T>> {
  if (signal?.aborted) {
    return { ok: false, status: null };
  }
  try {
    const response = await fetchImpl(url, signal ? { signal } : undefined);
    if (!response.ok) {
      return { ok: false, status: response.status };
    }
    return { ok: true, data: (await response.json()) as T };
  } catch {
    return { ok: false, status: null };
  }
}

export async function fetchPostcodePlace(
  query: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<SearchPlace[] | null> {
  const normalized = query.trim().replace(/\s+/g, " ").toUpperCase();
  const url = `https://api.postcodes.io/postcodes/${encodeURIComponent(normalized)}`;
  const res = await fetchJsonResult<PostcodeApiResponse>(
    url,
    fetchImpl,
    signal,
  );
  if (!res.ok) {
    return res.status === 404 ? [] : null;
  }

  const result = res.data?.result;
  if (!result) return [];

  const lat = result.latitude;
  const lng = result.longitude;
  if (
    typeof lat !== "number" ||
    typeof lng !== "number" ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng)
  ) {
    return [];
  }

  const label = asNonEmptyString(result.postcode) ?? normalized;
  const ward = formatAdminField(result.admin_ward);
  const district = formatAdminField(result.admin_district);
  const parts = [ward, district].filter(
    (part, index, arr): part is string =>
      part !== null && arr.indexOf(part) === index,
  );

  return [
    {
      id: `postcode:${label}`,
      label,
      subtitle: parts.length > 0 ? parts.join(", ") : "UK postcode",
      lng,
      lat,
      source: "postcode",
    },
  ];
}

export async function fetchOutcodePlace(
  query: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<OutcodeFetchResult> {
  const normalized = query.trim().toUpperCase();
  const url = `https://api.postcodes.io/outcodes/${encodeURIComponent(normalized)}`;
  const res = await fetchJsonResult<PostcodeApiResponse>(
    url,
    fetchImpl,
    signal,
  );
  if (!res.ok) {
    return res.status === 404 ? { status: "not_found" } : { status: "error" };
  }
  const result = res.data?.result;
  if (!result) return { status: "not_found" };

  const lat = result.latitude;
  const lng = result.longitude;
  if (
    typeof lat !== "number" ||
    typeof lng !== "number" ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng)
  ) {
    return { status: "not_found" };
  }

  const label = asNonEmptyString(result.outcode) ?? normalized;
  const district = formatAdminField(result.admin_district);

  return {
    status: "found",
    place: {
      id: `outcode:${label}`,
      label,
      subtitle: district ?? "Postcode area",
      lng,
      lat,
      source: "outcode",
    },
  };
}

export async function fetchNominatimPlaces(
  query: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
  nominatimUrl: string = resolveDefaultNominatimUrl(),
): Promise<SearchPlace[] | null> {
  const separator = nominatimUrl.includes("?") ? "&" : "?";
  const url =
    `${nominatimUrl}${separator}q=${encodeURIComponent(query)}` +
    "&format=jsonv2&addressdetails=1&limit=6&viewbox=-1.05,52.1,0.8,50.92&bounded=1&countrycodes=gb";
  const res = await fetchJsonResult<unknown>(url, fetchImpl, signal);
  if (!res.ok || !Array.isArray(res.data)) {
    return null;
  }

  const items = res.data as readonly NominatimResult[];
  const places: SearchPlace[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item || typeof item !== "object") continue;

    const lat = parseCoordinate(item.lat);
    const lng = parseCoordinate(item.lon);
    if (lat === null || lng === null || !isWithinLondonBounds(lat, lng)) {
      continue;
    }

    const addr = item.address;
    const name = asNonEmptyString(item.name);
    const street =
      asNonEmptyString(addr?.road) ??
      asNonEmptyString(addr?.pedestrian) ??
      asNonEmptyString(addr?.square) ??
      asNonEmptyString(addr?.footway);
    const house = asNonEmptyString(addr?.house_number);
    const streetLine =
      house && street ? `${house} ${street}` : (street ?? null);

    const area =
      asNonEmptyString(addr?.suburb) ??
      asNonEmptyString(addr?.quarter) ??
      asNonEmptyString(addr?.neighbourhood);
    const district =
      asNonEmptyString(addr?.city_district) ?? asNonEmptyString(addr?.borough);
    const city =
      asNonEmptyString(addr?.city) ??
      asNonEmptyString(addr?.town) ??
      asNonEmptyString(addr?.village);
    const county = asNonEmptyString(addr?.county);
    const postcode = asNonEmptyString(addr?.postcode);

    const label =
      name ??
      streetLine ??
      area ??
      firstDisplaySegment(item.display_name) ??
      postcode;
    if (!label) continue;

    const subtitleParts: string[] = [];
    const seen = new Set<string>([normalizeRemoteText(label)]);
    const pushPart = (candidate: string | null): void => {
      if (!candidate || subtitleParts.length >= 3) return;
      const norm = normalizeRemoteText(candidate);
      if (!norm || seen.has(norm)) return;
      seen.add(norm);
      subtitleParts.push(candidate);
    };

    pushPart(streetLine);
    pushPart(area);
    if (subtitleParts.length < 2) {
      pushPart(district);
    }
    pushPart(postcode);
    if (subtitleParts.length < 2) {
      pushPart(city);
    }
    if (subtitleParts.length < 2) {
      pushPart(county);
    }

    const placeId =
      item.place_id ?? item.osm_id ?? `${lat.toFixed(5)},${lng.toFixed(5)}:${i}`;
    const place: SearchPlace = {
      id: `area:${String(placeId)}`,
      label,
      subtitle: subtitleParts.join(", ") || "London",
      lng,
      lat,
      source: "area",
    };
    if (streetLine) {
      remoteStreetByPlace.set(place, normalizeRemoteText(streetLine));
    }
    places.push(place);
  }

  return places;
}

function isRemotePlace(place: SearchPlace): boolean {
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

/**
 * Unified location search bar with instant local suggestions, debounced
 * postcodes.io lookup, explicit-submit OpenStreetMap Nominatim search,
 * keyboard navigation, and direct inspect / set-workplace actions.
 */
export class LocationSearch {
  private readonly root: HTMLElement;
  private readonly handlers: LocationSearchHandlers;
  private readonly customDebounceMs?: number;
  private readonly nominatimMinIntervalMs: number;
  private readonly nominatimUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly remoteCache = new Map<string, readonly SearchPlace[]>();

  private readonly inputEl: HTMLInputElement;
  private readonly clearBtn: HTMLButtonElement;
  private readonly listEl: HTMLUListElement;
  private readonly feedbackEl: HTMLParagraphElement;

  private localPlaces: readonly LocalPlace[] = buildLocalPlaces();
  private coupleMode = false;
  private results: readonly SearchPlace[] = [];
  private activeIndex = -1;
  private isOpen = false;
  private searching = false;
  private suppressFocusOpen = false;
  private adding: AddedPlace | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private rateLimitTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPostcodeRequestAt: number | null = null;
  private abortController: AbortController | null = null;
  private inFlightQueryKind: RemoteQueryKind | null = null;
  private pendingOutcodeNominatimFallback = false;
  private requestSeq = 0;

  private readonly onRootKeyDown: (event: KeyboardEvent) => void;
  private readonly onDocumentPointerDown: (event: PointerEvent) => void;

  constructor(
    container: HTMLElement,
    handlers: LocationSearchHandlers,
    options: LocationSearchOptions = {},
  ) {
    this.root = container;
    this.handlers = handlers;
    this.customDebounceMs = options.debounceMs;
    this.nominatimMinIntervalMs =
      options.nominatimMinIntervalMs ?? NOMINATIM_MIN_INTERVAL_MS;
    this.nominatimUrl =
      asNonEmptyString(options.nominatimUrl) ?? resolveDefaultNominatimUrl();
    this.fetchImpl =
      options.fetchImpl ?? ((...args) => globalThis.fetch(...args));

    const box = document.createElement("div");
    box.className = "search-box";

    const inputWrap = document.createElement("div");
    inputWrap.className = "search-input-wrap";

    this.inputEl = document.createElement("input");
    this.inputEl.type = "text";
    this.inputEl.enterKeyHint = "search";
    this.inputEl.className = "search-input";
    this.inputEl.placeholder = DEFAULT_PLACEHOLDER;
    this.inputEl.autocomplete = "off";
    this.inputEl.spellcheck = false;
    this.inputEl.setAttribute("aria-label", "Search location");
    this.inputEl.setAttribute("role", "combobox");
    this.inputEl.setAttribute("aria-autocomplete", "list");
    this.inputEl.setAttribute("aria-expanded", "false");
    this.inputEl.setAttribute("aria-controls", "location-search-results");

    this.clearBtn = document.createElement("button");
    this.clearBtn.type = "button";
    this.clearBtn.className = "search-clear";
    this.clearBtn.setAttribute("aria-label", "Clear search");
    this.clearBtn.textContent = "\u00d7";
    this.clearBtn.hidden = true;
    this.clearBtn.addEventListener("click", () => {
      if (this.adding) this.startAddingPlace(this.adding);
      else this.clear();
      this.inputEl.focus();
    });

    inputWrap.append(this.inputEl, this.clearBtn);

    this.listEl = document.createElement("ul");
    this.listEl.id = "location-search-results";
    this.listEl.className = "search-results";
    this.listEl.setAttribute("role", "listbox");
    this.listEl.hidden = true;

    this.feedbackEl = document.createElement("p");
    this.feedbackEl.className = "search-feedback";
    this.feedbackEl.setAttribute("role", "status");
    this.feedbackEl.setAttribute("aria-live", "polite");
    this.feedbackEl.hidden = true;

    box.append(inputWrap, this.listEl, this.feedbackEl);
    this.root.replaceChildren(box);

    this.inputEl.addEventListener("input", () => this.handleInput());
    this.inputEl.addEventListener("focus", () => {
      if (this.suppressFocusOpen) {
        return;
      }
      const trimmed = this.inputEl.value.trim();
      if (
        trimmed.length > 0 &&
        (this.results.length > 0 ||
          this.searching ||
          this.canOfferNominatimAction(trimmed))
      ) {
        this.openDropdown();
      }
    });
    this.inputEl.addEventListener("keydown", (event) =>
      this.handleKeyDown(event),
    );

    // Catch Escape across the entire search subtree so focused result buttons
    // close the dropdown without bubbling to the global Escape handler.
    this.onRootKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && this.adding && this.adding !== "workplace") {
        event.preventDefault();
        event.stopPropagation();
        this.clear();
        return;
      }
      if (event.key === "Escape" && this.isOpen) {
        event.preventDefault();
        event.stopPropagation();
        const shouldRestoreFocus = event.target !== this.inputEl;
        this.closeDropdown();
        if (shouldRestoreFocus) {
          this.focusInputWithoutReopen();
        }
      }
    };
    this.root.addEventListener("keydown", this.onRootKeyDown, true);

    this.onDocumentPointerDown = (event: PointerEvent) => {
      if (!this.root.isConnected) {
        document.removeEventListener("pointerdown", this.onDocumentPointerDown);
        return;
      }
      if (
        event.target instanceof Node &&
        !this.root.contains(event.target)
      ) {
        if (this.adding && this.adding !== "workplace") {
          this.clear();
        } else if (this.isOpen) {
          this.closeDropdown();
        }
      }
    };
    document.addEventListener("pointerdown", this.onDocumentPointerDown);
    // Uncover the opening screen's other choices when Tab moves on to them.
    this.root.addEventListener("focusout", ({ relatedTarget }) => {
      if (this.adding !== "workplace" || !(relatedTarget instanceof Node)) return;
      if (!this.root.contains(relatedTarget)) this.closeDropdown();
    });
  }

  public updateContext(context: {
    readonly coupleMode: boolean;
    readonly localPlaces?: readonly LocalPlace[];
  }): void {
    const coupleChanged = this.coupleMode !== context.coupleMode;
    const placesChanged =
      context.localPlaces !== undefined &&
      context.localPlaces !== this.localPlaces;
    this.coupleMode = context.coupleMode;
    if (context.localPlaces) {
      this.localPlaces = context.localPlaces;
    }
    if (placesChanged) {
      const trimmed = this.inputEl.value.trim();
      if (trimmed) {
        const keepUnselected =
          this.searching || this.needsRemoteSubmit(trimmed);
        this.refreshMergedResults(trimmed, this.results, !keepUnselected);
      }
      if (this.isOpen) {
        this.renderResults();
      }
      return;
    }
    if (coupleChanged && this.isOpen) {
      this.renderResults();
    }
  }

  public setFeedback(message: string | null): void {
    this.feedbackEl.textContent = message ?? "";
    this.feedbackEl.hidden = !message;
  }

  /** Make the next chosen result a quick trip, the current home or a flat. */
  public startAddingPlace(kind: AddedPlace = "trip"): void {
    this.clear(kind);
    this.inputEl.focus();
  }

  /** Empty the search box, and say what the next chosen result becomes. */
  public clear(adding: AddedPlace | null = null): void {
    this.adding = adding;
    this.inputEl.placeholder = adding
      ? ADD_PLACEHOLDERS[adding]
      : DEFAULT_PLACEHOLDER;
    this.cancelPending();
    this.inputEl.value = "";
    this.clearBtn.hidden = true;
    this.results = [];
    this.activeIndex = -1;
    this.searching = false;
    this.setFeedback(null);
    this.closeDropdown();
  }

  public dispose(): void {
    this.cancelPending();
    this.root.removeEventListener("keydown", this.onRootKeyDown, true);
    document.removeEventListener("pointerdown", this.onDocumentPointerDown);
  }

  private focusInputWithoutReopen(): void {
    this.suppressFocusOpen = true;
    try {
      this.inputEl.focus();
    } finally {
      this.suppressFocusOpen = false;
    }
  }

  private cancelPending(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.rateLimitTimer !== null) {
      clearTimeout(this.rateLimitTimer);
      this.rateLimitTimer = null;
    }
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.inFlightQueryKind = null;
    this.pendingOutcodeNominatimFallback = false;
  }

  private startAbortController(): AbortController {
    if (this.abortController) {
      this.abortController.abort();
    }
    const controller = new AbortController();
    this.abortController = controller;
    return controller;
  }

  private hasNominatimCache(trimmed: string): boolean {
    return this.remoteCache.has(remoteCacheKey("place", trimmed));
  }

  private canOfferNominatimAction(trimmed: string): boolean {
    return (
      trimmed.length >= 2 &&
      classifyRemoteQuery(trimmed) !== "postcode" &&
      !this.hasNominatimCache(trimmed)
    );
  }

  // Only called when !this.searching and canOfferNominatimAction(trimmed) hold.
  private willEnterTriggerNominatim(trimmed: string): boolean {
    if (this.activeIndex >= 0) {
      return false;
    }
    const kind = classifyRemoteQuery(trimmed);
    if (kind === "place") {
      return true;
    }
    return (
      kind === "outcode" &&
      this.remoteCache.get(remoteCacheKey("outcode", trimmed))?.length === 0
    );
  }

  private getCachedRemote(key: string): readonly SearchPlace[] | undefined {
    const cached = this.remoteCache.get(key);
    if (cached === undefined) {
      return undefined;
    }
    // Refresh insertion order so eviction drops the least recently used query.
    this.remoteCache.delete(key);
    this.remoteCache.set(key, cached);
    return cached;
  }

  private setCachedRemote(key: string, places: readonly SearchPlace[]): void {
    if (this.remoteCache.has(key)) {
      this.remoteCache.delete(key);
    } else if (this.remoteCache.size >= MAX_REMOTE_CACHE_ENTRIES) {
      const oldestKey = this.remoteCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.remoteCache.delete(oldestKey);
      }
    }
    this.remoteCache.set(key, places);
  }

  private handleInput(): void {
    const query = this.inputEl.value;
    const trimmed = query.trim();
    this.clearBtn.hidden = query.length === 0;
    this.setFeedback(null);
    this.cancelPending();

    if (!trimmed) {
      this.results = [];
      this.activeIndex = -1;
      this.searching = false;
      this.closeDropdown();
      return;
    }

    const local = matchLocalPlaces(trimmed, this.localPlaces);
    if (trimmed.length < 2) {
      this.results = local;
      this.activeIndex = local.length > 0 ? 0 : -1;
      this.searching = false;
      this.openDropdown();
      return;
    }

    const kind = classifyRemoteQuery(trimmed);

    if (kind === "place") {
      const cached = this.getCachedRemote(remoteCacheKey("place", trimmed));
      if (cached !== undefined) {
        const merged = mergePlaces(local, cached);
        this.results = merged;
        this.activeIndex = merged.length > 0 ? 0 : -1;
        this.searching = false;
        this.openDropdown();
        return;
      }

      // Comply with Nominatim usage policy: never auto-query while typing.
      // Show local matches alongside an explicit OpenStreetMap search action.
      this.results = local;
      this.activeIndex = -1;
      this.searching = false;
      this.openDropdown();
      return;
    }

    if (kind === "postcode") {
      const cached = this.getCachedRemote(remoteCacheKey("postcode", trimmed));
      if (cached !== undefined) {
        const merged = mergePlaces(local, cached);
        this.results = merged;
        this.activeIndex = merged.length > 0 ? 0 : -1;
        this.searching = false;
        this.openDropdown();
        return;
      }

      this.results = local;
      this.activeIndex = -1;
      this.searching = true;
      this.openDropdown();
      this.schedulePostcodeLookup(trimmed, "postcode");
      return;
    }

    // kind === "outcode": debounce postcodes.io as-you-type, never Nominatim.
    const cachedOutcode = this.getCachedRemote(
      remoteCacheKey("outcode", trimmed),
    );
    const cachedPlace = this.getCachedRemote(remoteCacheKey("place", trimmed));
    if (cachedOutcode !== undefined) {
      const remote =
        cachedPlace !== undefined
          ? mergePlaces(cachedOutcode, cachedPlace)
          : cachedOutcode;
      const merged = mergePlaces(local, remote);
      const remoteResolved =
        cachedOutcode.length > 0 || cachedPlace !== undefined;
      this.results = merged;
      this.activeIndex = remoteResolved && merged.length > 0 ? 0 : -1;
      this.searching = false;
      this.openDropdown();
      return;
    }

    this.results =
      cachedPlace !== undefined ? mergePlaces(local, cachedPlace) : local;
    this.activeIndex = -1;
    this.searching = true;
    this.openDropdown();
    this.schedulePostcodeLookup(trimmed, "outcode");
  }

  private refreshMergedResults(
    query: string,
    remoteSource: readonly SearchPlace[],
    allowDefaultSelection: boolean,
  ): void {
    const activePlace =
      this.activeIndex >= 0 ? this.results[this.activeIndex] : undefined;
    const local = matchLocalPlaces(query, this.localPlaces);
    const merged = mergePlaces(local, remoteSource.filter(isRemotePlace));
    this.results = merged;
    let nextIndex = activePlace
      ? merged.findIndex((place) => place.id === activePlace.id)
      : -1;
    if (nextIndex < 0 && activePlace) {
      nextIndex = merged.findIndex((place) =>
        isDuplicatePlace(place, activePlace),
      );
    }
    this.activeIndex =
      nextIndex >= 0
        ? nextIndex
        : allowDefaultSelection && merged.length > 0
          ? 0
          : -1;
  }

  private schedulePostcodeLookup(
    query: string,
    kind: "postcode" | "outcode",
  ): void {
    const reqId = ++this.requestSeq;
    const delayMs = this.customDebounceMs ?? POSTCODE_DEBOUNCE_MS;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.runPostcodeLookup(query, kind, reqId, false);
    }, delayMs);
  }

  private async runPostcodeLookup(
    query: string,
    kind: "postcode" | "outcode",
    reqId: number,
    allowNominatimFallback: boolean,
  ): Promise<void> {
    const key = remoteCacheKey(kind, query);
    const cached = this.getCachedRemote(key);
    if (cached !== undefined) {
      if (kind === "outcode" && cached.length === 0 && allowNominatimFallback) {
        this.startNominatimSearch(query, reqId);
        return;
      }
      this.finishWithRemote(query, kind, cached);
      return;
    }

    // Set this before waiting so that Enter can still ask for the fallback.
    this.inFlightQueryKind = kind;

    // Cap postcodes.io at 1 req/s, as the debounce alone still allows several.
    const remainingMs = getRemainingWaitMs(
      this.lastPostcodeRequestAt,
      POSTCODE_MIN_INTERVAL_MS,
    );
    if (remainingMs > 0) {
      this.rateLimitTimer = setTimeout(() => {
        this.rateLimitTimer = null;
        void this.runPostcodeLookup(query, kind, reqId, allowNominatimFallback);
      }, remainingMs);
      return;
    }

    const controller = this.startAbortController();
    this.lastPostcodeRequestAt = performance.now();
    if (kind === "postcode") {
      const remote = await fetchPostcodePlace(
        query,
        this.fetchImpl,
        controller.signal,
      );
      if (controller.signal.aborted || reqId !== this.requestSeq) {
        return;
      }
      this.abortController = null;
      this.inFlightQueryKind = null;
      if (remote !== null) {
        this.setCachedRemote(key, remote);
      }
      this.finishWithRemote(query, "postcode", remote);
      return;
    }

    const outcodeResult = await fetchOutcodePlace(
      query,
      this.fetchImpl,
      controller.signal,
    );
    if (controller.signal.aborted || reqId !== this.requestSeq) {
      return;
    }
    const shouldFallbackToNominatim =
      allowNominatimFallback || this.pendingOutcodeNominatimFallback;
    this.abortController = null;
    this.inFlightQueryKind = null;
    this.pendingOutcodeNominatimFallback = false;

    if (outcodeResult.status === "found") {
      const found = [outcodeResult.place];
      this.setCachedRemote(key, found);
      this.finishWithRemote(query, "outcode", found);
      return;
    }

    if (outcodeResult.status === "error") {
      // Transient HTTP or network error: do not poison cache or fall through.
      this.finishWithRemote(query, "outcode", null);
      return;
    }

    // HTTP 404: genuine non-outcode (e.g. "O2"). Cache empty outcode result
    // and only fall through to Nominatim on explicit submit.
    this.setCachedRemote(key, []);
    if (shouldFallbackToNominatim) {
      this.startNominatimSearch(query, reqId);
      return;
    }
    this.finishWithRemote(query, "outcode", []);
  }

  private startNominatimSearch(query: string, reqId: number): void {
    this.setFeedback(null);
    void this.executeNominatimSearch(query, reqId);
  }

  private async executeNominatimSearch(
    query: string,
    reqId: number,
  ): Promise<void> {
    if (reqId !== this.requestSeq) {
      return;
    }
    const placeKey = remoteCacheKey("place", query);
    const cached = this.getCachedRemote(placeKey);
    if (cached !== undefined) {
      this.finishWithRemote(query, "place", cached);
      return;
    }

    this.searching = true;
    this.openDropdown();

    // Enforce shared 1 req/s spacing across all LocationSearch instances (and
    // re-check after waking in case another instance issued a request).
    const remainingMs = getRemainingWaitMs(
      sharedLastNominatimRequestAt,
      this.nominatimMinIntervalMs,
    );
    if (remainingMs > 0) {
      this.rateLimitTimer = setTimeout(() => {
        this.rateLimitTimer = null;
        void this.executeNominatimSearch(query, reqId);
      }, remainingMs);
      return;
    }

    const controller = this.startAbortController();
    this.inFlightQueryKind = "place";
    sharedLastNominatimRequestAt = performance.now();
    const remote = await fetchNominatimPlaces(
      query,
      this.fetchImpl,
      controller.signal,
      this.nominatimUrl,
    );

    if (controller.signal.aborted || reqId !== this.requestSeq) {
      return;
    }
    this.abortController = null;
    this.inFlightQueryKind = null;
    if (remote !== null) {
      this.setCachedRemote(placeKey, remote);
    }
    this.finishWithRemote(query, "place", remote);
  }

  private finishWithRemote(
    query: string,
    kind: RemoteQueryKind,
    remote: readonly SearchPlace[] | null,
  ): void {
    this.searching = false;
    if (!this.isOpen) {
      return;
    }
    let combinedRemote: readonly SearchPlace[] = remote ?? [];

    if (kind === "place" && classifyRemoteQuery(query) === "outcode") {
      const cachedOutcode = this.remoteCache.get(
        remoteCacheKey("outcode", query),
      );
      if (cachedOutcode && cachedOutcode.length > 0) {
        combinedRemote = mergePlaces(cachedOutcode, combinedRemote);
      }
    } else if (kind === "outcode") {
      const cachedPlace = this.getCachedRemote(remoteCacheKey("place", query));
      if (cachedPlace && cachedPlace.length > 0) {
        combinedRemote = mergePlaces(combinedRemote, cachedPlace);
      }
    }

    if (kind === "place" && remote === null) {
      this.setFeedback(
        this.adding === "workplace"
          ? "Search isn't working right now. Try a station or postcode."
          : "OpenStreetMap search is unavailable.",
      );
    } else if (remote !== null) {
      this.setFeedback(null);
    }

    const allowDefaultSelection =
      kind === "outcode"
        ? (remote?.length ?? 0) > 0 || this.hasNominatimCache(query)
        : kind === "place" || remote !== null;
    this.refreshMergedResults(query, combinedRemote, allowDefaultSelection);
    this.openDropdown();
  }

  private needsRemoteSubmit(trimmed: string): boolean {
    if (trimmed.length < 2) {
      return false;
    }
    const kind = classifyRemoteQuery(trimmed);
    if (kind === "postcode") {
      return !this.remoteCache.has(remoteCacheKey("postcode", trimmed));
    }
    if (kind === "outcode") {
      const cachedOutcode = this.remoteCache.get(
        remoteCacheKey("outcode", trimmed),
      );
      if (cachedOutcode === undefined) {
        return true;
      }
      if (cachedOutcode.length > 0) {
        return false;
      }
      return !this.hasNominatimCache(trimmed);
    }
    return !this.hasNominatimCache(trimmed);
  }

  private submitRemoteSearch(trimmed: string): void {
    this.cancelPending();
    this.setFeedback(null);
    const reqId = ++this.requestSeq;
    const kind = classifyRemoteQuery(trimmed);
    this.searching = true;
    this.openDropdown();

    if (kind === "place") {
      this.startNominatimSearch(trimmed, reqId);
      return;
    }

    void this.runPostcodeLookup(trimmed, kind, reqId, kind === "outcode");
  }

  private handleKeyDown(event: KeyboardEvent): void {
    if (event.isComposing) {
      return;
    }

    if (event.key === "ArrowDown") {
      if (this.results.length === 0) return;
      event.preventDefault();
      if (!this.isOpen) {
        this.openDropdown();
      }
      this.activeIndex = (this.activeIndex + 1) % this.results.length;
      this.renderResults();
      return;
    }

    if (event.key === "ArrowUp") {
      if (this.results.length === 0) return;
      event.preventDefault();
      if (!this.isOpen) {
        this.openDropdown();
      }
      this.activeIndex =
        this.activeIndex <= 0 ? this.results.length - 1 : this.activeIndex - 1;
      this.renderResults();
      return;
    }

    if (event.key === "Enter") {
      const trimmed = this.inputEl.value.trim();
      if (!trimmed) return;
      event.preventDefault();

      if (this.activeIndex < 0) {
        if (this.abortController || this.rateLimitTimer !== null) {
          if (this.inFlightQueryKind === "outcode") {
            this.pendingOutcodeNominatimFallback = true;
          }
          return;
        }
        if (this.needsRemoteSubmit(trimmed)) {
          this.submitRemoteSearch(trimmed);
          return;
        }
      }

      const chosen =
        (this.activeIndex >= 0 ? this.results[this.activeIndex] : undefined) ??
        this.results[0];
      if (chosen) {
        this.chooseInspect(chosen);
      } else {
        // Say again that nothing matched, in case the list was closed.
        this.openDropdown();
      }
    }
  }

  private chooseInspect(place: SearchPlace): void {
    const { adding } = this;
    if (adding) {
      this.clear();
      if (adding === "home") this.handlers.onSetHome?.(place);
      else if (adding === "flat") this.handlers.onAddFlat?.(place);
      else if (adding === "workplace") this.handlers.onSetWorkplace("A", place);
      else this.handlers.onAddPlace?.(place);
      return;
    }
    this.cancelPending();
    this.searching = false;
    this.inputEl.value = place.label;
    this.clearBtn.hidden = false;
    this.setFeedback(null);
    this.closeDropdown();
    this.handlers.onInspectPlace(place);
  }

  private chooseWorkplace(slot: "A" | "B", place: SearchPlace): void {
    this.cancelPending();
    this.searching = false;
    this.inputEl.value = place.label;
    this.clearBtn.hidden = false;
    this.setFeedback(null);
    this.closeDropdown();
    this.handlers.onSetWorkplace(slot, place);
  }

  private openDropdown(): void {
    this.isOpen = true;
    this.listEl.hidden = false;
    this.inputEl.setAttribute("aria-expanded", "true");
    this.renderResults();
  }

  private closeDropdown(): void {
    this.cancelPending();
    this.searching = false;
    this.isOpen = false;
    this.listEl.hidden = true;
    this.inputEl.setAttribute("aria-expanded", "false");
    this.inputEl.removeAttribute("aria-activedescendant");
  }

  private createNominatimActionRow(trimmed: string): HTMLLIElement {
    const li = document.createElement("li");
    li.className = "search-result search-result--remote";
    li.setAttribute("role", "option");
    li.setAttribute("aria-selected", "false");

    const actionBtn = document.createElement("button");
    actionBtn.type = "button";
    actionBtn.className = "search-result__main search-remote-action";
    actionBtn.dataset.searchRole = "remote-action";
    actionBtn.addEventListener("click", () => {
      this.cancelPending();
      this.startNominatimSearch(trimmed, ++this.requestSeq);
    });

    const labelEl = document.createElement("span");
    labelEl.className = "search-result__label";
    labelEl.textContent = `Search ${this.adding === "workplace" ? "all places" : "OpenStreetMap"} for "${trimmed}"`;

    const metaEl = document.createElement("span");
    metaEl.className = "search-result__meta";
    metaEl.textContent = "Addresses, neighbourhoods & landmarks";

    actionBtn.append(labelEl, metaEl);

    if (this.willEnterTriggerNominatim(trimmed)) {
      const hintWrap = document.createElement("div");
      hintWrap.className = "search-result__actions";
      const hintEl = document.createElement("span");
      hintEl.className = "search-result__meta";
      hintEl.textContent = "Enter";
      hintWrap.appendChild(hintEl);
      li.append(actionBtn, hintWrap);
    } else {
      li.append(actionBtn);
    }
    return li;
  }

  private renderResults(): void {
    let focusedButton:
      | { kind: "place"; placeId: string; role: string }
      | { kind: "remote-action" }
      | null = null;
    const activeEl = document.activeElement;
    if (
      activeEl instanceof HTMLButtonElement &&
      this.listEl.contains(activeEl)
    ) {
      const role = activeEl.dataset.searchRole;
      if (role === "remote-action") {
        focusedButton = { kind: "remote-action" };
      } else {
        const placeId = activeEl.closest<HTMLLIElement>("li")?.dataset.placeId;
        if (placeId && role) {
          focusedButton = { kind: "place", placeId, role };
        }
      }
    }

    this.listEl.replaceChildren();
    const trimmed = this.inputEl.value.trim();
    const showRemoteAction =
      !this.searching && this.canOfferNominatimAction(trimmed);

    if (this.results.length === 0) {
      let restoreRemoteBtn: HTMLButtonElement | null = null;
      if (this.searching) {
        const status = document.createElement("li");
        status.className = "search-status";
        status.setAttribute("role", "status");
        status.textContent = "Searching places...";
        this.listEl.appendChild(status);
      } else if (showRemoteAction) {
        const remoteRow = this.createNominatimActionRow(trimmed);
        if (focusedButton?.kind === "remote-action") {
          restoreRemoteBtn = remoteRow.querySelector<HTMLButtonElement>(
            ".search-remote-action",
          );
        }
        this.listEl.appendChild(remoteRow);
      } else {
        const status = document.createElement("li");
        status.className = "search-status";
        status.setAttribute("role", "status");
        status.textContent = "No matching places found.";
        this.listEl.appendChild(status);
      }
      this.inputEl.removeAttribute("aria-activedescendant");
      if (focusedButton) {
        if (restoreRemoteBtn) {
          restoreRemoteBtn.focus();
        } else {
          this.focusInputWithoutReopen();
        }
      }
      return;
    }

    let restoreFocusBtn: HTMLButtonElement | null = null;
    const trackFocusTarget = (
      btn: HTMLButtonElement,
      placeId: string,
      role: string,
    ): void => {
      btn.dataset.searchRole = role;
      if (
        focusedButton?.kind === "place" &&
        focusedButton.placeId === placeId &&
        focusedButton.role === role
      ) {
        restoreFocusBtn = btn;
      }
    };

    for (let index = 0; index < this.results.length; index += 1) {
      const place = this.results[index]!;
      const itemId = `search-option-${index}`;
      const isActive = index === this.activeIndex;

      const li = document.createElement("li");
      li.id = itemId;
      li.dataset.placeId = place.id;
      li.className = "search-result";
      li.classList.toggle("is-active", isActive);
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", String(isActive));

      const mainBtn = document.createElement("button");
      mainBtn.type = "button";
      mainBtn.className = "search-result__main";
      const action = !this.adding
        ? "Check commute"
        : this.adding === "home"
          ? "Set as current home"
          : this.adding === "flat"
            ? "Save a flat here"
            : this.adding === "workplace"
              ? "Set as workplace"
              : "Add to quick trips";
      mainBtn.title = this.adding
        ? `${action}: ${place.label}`
        : `Check commute from ${place.label}`;
      mainBtn.addEventListener("click", () => this.chooseInspect(place));
      trackFocusTarget(mainBtn, place.id, "inspect");

      const labelEl = document.createElement("span");
      labelEl.className = "search-result__label";
      labelEl.textContent = place.label;

      const metaEl = document.createElement("span");
      metaEl.className = "search-result__meta";
      metaEl.textContent = `${place.subtitle} \u00b7 ${action}`;

      mainBtn.append(labelEl, metaEl);

      const actions = document.createElement("div");
      actions.className = "search-result__actions";

      if (this.coupleMode) {
        const officeABtn = document.createElement("button");
        officeABtn.type = "button";
        officeABtn.className = "search-result__action";
        officeABtn.textContent = "Office A";
        officeABtn.title = `Set ${place.label} as Workplace A`;
        officeABtn.addEventListener("click", (event) => {
          event.stopPropagation();
          this.chooseWorkplace("A", place);
        });
        trackFocusTarget(officeABtn, place.id, "workplace-a");

        const officeBBtn = document.createElement("button");
        officeBBtn.type = "button";
        officeBBtn.className = "search-result__action search-result__action--b";
        officeBBtn.textContent = "Office B";
        officeBBtn.title = `Set ${place.label} as Workplace B`;
        officeBBtn.addEventListener("click", (event) => {
          event.stopPropagation();
          this.chooseWorkplace("B", place);
        });
        trackFocusTarget(officeBBtn, place.id, "workplace-b");

        actions.append(officeABtn, officeBBtn);
      } else {
        const setWorkplaceBtn = document.createElement("button");
        setWorkplaceBtn.type = "button";
        setWorkplaceBtn.className = "search-result__action";
        setWorkplaceBtn.textContent = "Set workplace";
        setWorkplaceBtn.title = `Set ${place.label} as your workplace`;
        setWorkplaceBtn.addEventListener("click", (event) => {
          event.stopPropagation();
          this.chooseWorkplace("A", place);
        });
        trackFocusTarget(setWorkplaceBtn, place.id, "workplace-a");
        actions.appendChild(setWorkplaceBtn);
      }

      li.append(mainBtn, ...(this.adding ? [] : [actions]));
      this.listEl.appendChild(li);
    }

    if (this.searching) {
      const status = document.createElement("li");
      status.className = "search-status";
      status.setAttribute("role", "status");
      status.textContent = "Searching places...";
      this.listEl.appendChild(status);
    } else if (showRemoteAction) {
      const remoteRow = this.createNominatimActionRow(trimmed);
      if (focusedButton?.kind === "remote-action") {
        restoreFocusBtn = remoteRow.querySelector<HTMLButtonElement>(
          ".search-remote-action",
        );
      }
      this.listEl.appendChild(remoteRow);
    }

    if (this.activeIndex >= 0 && this.activeIndex < this.results.length) {
      this.inputEl.setAttribute(
        "aria-activedescendant",
        `search-option-${this.activeIndex}`,
      );
    } else {
      this.inputEl.removeAttribute("aria-activedescendant");
    }

    if (focusedButton) {
      if (restoreFocusBtn) {
        (restoreFocusBtn as HTMLButtonElement).focus();
      } else {
        this.focusInputWithoutReopen();
      }
    }
  }
}
