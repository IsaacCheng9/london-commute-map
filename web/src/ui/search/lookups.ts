/**
 * Look places up online: postcodes and postcode areas with postcodes.io, and
 * everything else with OpenStreetMap's search. Nothing here draws.
 */
import {
  isWithinLondonBounds,
  normalizeRemoteText,
  noteStreet,
  type SearchPlace,
} from "./places";

export type RemoteQueryKind = "postcode" | "outcode" | "place";

const FULL_POSTCODE_RE = /^[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}$/i;
const OUTCODE_RE = /^[A-Z]{1,2}\d[A-Z\d]?$/i;

const DEFAULT_NOMINATIM_URL = "https://nominatim.openstreetmap.org/search";

// Share each service's limit of 1 request a second across all search boxes.
let sharedLastNominatimRequestAt: number | null = null;
let sharedLastPostcodeRequestAt: number | null = null;

/** Forget the last requests between unit tests. */
export function resetRateLimitsForTests(): void {
  sharedLastNominatimRequestAt = null;
  sharedLastPostcodeRequestAt = null;
}

function getRemainingWaitMs(
  lastRequestAt: number | null,
  minIntervalMs: number,
): number {
  return lastRequestAt === null
    ? 0
    : Math.max(0, minIntervalMs - (performance.now() - lastRequestAt));
}

/** Say how long to wait before any search box may ask OpenStreetMap again. */
export const getNominatimWaitMs = (minIntervalMs: number): number =>
  getRemainingWaitMs(sharedLastNominatimRequestAt, minIntervalMs);

export function noteNominatimRequest(): void {
  sharedLastNominatimRequestAt = performance.now();
}

/** Say how long to wait before any search box may ask postcodes.io again. */
export const getPostcodeWaitMs = (minIntervalMs: number): number =>
  getRemainingWaitMs(sharedLastPostcodeRequestAt, minIntervalMs);

export function notePostcodeRequest(): void {
  sharedLastPostcodeRequestAt = performance.now();
}

export function resolveDefaultNominatimUrl(): string {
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

export function classifyRemoteQuery(trimmed: string): RemoteQueryKind {
  if (FULL_POSTCODE_RE.test(trimmed)) return "postcode";
  if (OUTCODE_RE.test(trimmed)) return "outcode";
  return "place";
}

export function remoteCacheKey(kind: RemoteQueryKind, query: string): string {
  const trimmedLower = query
    .normalize("NFC")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  const normalized = trimmedLower.replace(/['\u2019]/g, "").trim();
  return `${kind}:${normalized || trimmedLower}`;
}

export function asNonEmptyString(value: unknown): string | null {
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
      noteStreet(place, streetLine);
    }
    places.push(place);
  }

  return places;
}
