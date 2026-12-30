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
}

export interface LocationSearchOptions {
  readonly debounceMs?: number;
  readonly fetchImpl?: typeof fetch;
}

const FULL_POSTCODE_RE = /^[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}$/i;
const OUTCODE_RE = /^[A-Z]{1,2}\d[A-Z\d]?$/i;

const LONDON_LAT_MIN = 51.0;
const LONDON_LAT_MAX = 52.0;
const LONDON_LON_MIN = -1.0;
const LONDON_LON_MAX = 0.7;

const MAX_LOCAL_RESULTS = 6;
const DEFAULT_DEBOUNCE_MS = 220;
const BUS_CLUSTER_SUFFIX = " (Bus)";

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

interface PhotonFeature {
  readonly geometry?: {
    readonly coordinates?: readonly unknown[];
  };
  readonly properties?: {
    readonly name?: unknown;
    readonly street?: unknown;
    readonly housenumber?: unknown;
    readonly district?: unknown;
    readonly city?: unknown;
    readonly county?: unknown;
    readonly postcode?: unknown;
    readonly osm_id?: unknown;
  };
}

interface PhotonApiResponse {
  readonly features?: readonly PhotonFeature[];
}

function normalizeQuery(text: string): string {
  return text
    .toLowerCase()
    .replace(/['.]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function isWithinLondonBounds(lat: number, lng: number): boolean {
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

function approxNear(
  a: Pick<SearchPlace, "lat" | "lng">,
  b: Pick<SearchPlace, "lat" | "lng">,
): boolean {
  return Math.abs(a.lat - b.lat) < 0.003 && Math.abs(a.lng - b.lng) < 0.004;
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

async function fetchJson<T>(
  url: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<T | null> {
  if (signal?.aborted) {
    return null;
  }
  const response = await fetchImpl(url, signal ? { signal } : undefined);
  if (!response.ok) {
    return null;
  }
  return (await response.json()) as T;
}

async function fetchPostcodePlace(
  query: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<SearchPlace | null> {
  const normalized = query.trim().replace(/\s+/g, " ").toUpperCase();
  const url = `https://api.postcodes.io/postcodes/${encodeURIComponent(normalized)}`;
  const data = await fetchJson<PostcodeApiResponse>(url, fetchImpl, signal);
  const result = data?.result;
  if (!result) return null;

  const lat = result.latitude;
  const lng = result.longitude;
  if (
    typeof lat !== "number" ||
    typeof lng !== "number" ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng)
  ) {
    return null;
  }

  const label = asNonEmptyString(result.postcode) ?? normalized;
  const ward = formatAdminField(result.admin_ward);
  const district = formatAdminField(result.admin_district);
  const parts = [ward, district].filter(
    (part, index, arr): part is string =>
      part !== null && arr.indexOf(part) === index,
  );

  return {
    id: `postcode:${label}`,
    label,
    subtitle: parts.length > 0 ? parts.join(", ") : "UK postcode",
    lng,
    lat,
    source: "postcode",
  };
}

async function fetchOutcodePlace(
  query: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<SearchPlace | null> {
  const normalized = query.trim().toUpperCase();
  const url = `https://api.postcodes.io/outcodes/${encodeURIComponent(normalized)}`;
  const data = await fetchJson<PostcodeApiResponse>(url, fetchImpl, signal);
  const result = data?.result;
  if (!result) return null;

  const lat = result.latitude;
  const lng = result.longitude;
  if (
    typeof lat !== "number" ||
    typeof lng !== "number" ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng)
  ) {
    return null;
  }

  const label = asNonEmptyString(result.outcode) ?? normalized;
  const district = formatAdminField(result.admin_district);

  return {
    id: `outcode:${label}`,
    label,
    subtitle: district ?? "Postcode area",
    lng,
    lat,
    source: "outcode",
  };
}

async function fetchPhotonPlaces(
  query: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<SearchPlace[]> {
  const url =
    `https://photon.komoot.io/api/?q=${encodeURIComponent(query)}` +
    "&lat=51.509&lon=-0.118&bbox=-1.0,51.0,0.7,52.0&limit=5";
  const data = await fetchJson<PhotonApiResponse>(url, fetchImpl, signal);
  const features = data?.features;
  if (!Array.isArray(features)) {
    return [];
  }

  const places: SearchPlace[] = [];
  for (let i = 0; i < features.length; i += 1) {
    const feature = features[i];
    const coords = feature?.geometry?.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) continue;

    const lng = coords[0];
    const lat = coords[1];
    if (
      typeof lat !== "number" ||
      typeof lng !== "number" ||
      !isWithinLondonBounds(lat, lng)
    ) {
      continue;
    }

    const props = feature?.properties;
    const name = asNonEmptyString(props?.name);
    const street = asNonEmptyString(props?.street);
    const house = asNonEmptyString(props?.housenumber);
    const district = asNonEmptyString(props?.district);
    const city = asNonEmptyString(props?.city);
    const county = asNonEmptyString(props?.county);
    const postcode = asNonEmptyString(props?.postcode);

    const streetLine =
      house && street ? `${house} ${street}` : (street ?? null);
    const label = name ?? streetLine ?? postcode;
    if (!label) continue;

    const subtitleParts: string[] = [];
    const seen = new Set<string>([normalizeQuery(label)]);
    for (const candidate of [streetLine, district, city, county, postcode]) {
      if (!candidate) continue;
      const norm = normalizeQuery(candidate);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      subtitleParts.push(candidate);
      if (subtitleParts.length >= 2) break;
    }

    const osmId = props?.osm_id ?? `${lat.toFixed(5)},${lng.toFixed(5)}:${i}`;
    places.push({
      id: `area:${String(osmId)}`,
      label,
      subtitle: subtitleParts.join(", ") || "London",
      lng,
      lat,
      source: "area",
    });
  }

  return places;
}

function isRemotePlace(place: SearchPlace): boolean {
  return place.source !== "hub" && place.source !== "station";
}

function mergePlaces(
  localMatches: readonly SearchPlace[],
  remoteMatches: readonly SearchPlace[],
): SearchPlace[] {
  const merged: SearchPlace[] = [...localMatches];
  for (const remote of remoteMatches) {
    const remoteNorm = normalizeQuery(remote.label);
    const duplicate = merged.some(
      (existing) =>
        normalizeQuery(existing.label) === remoteNorm &&
        approxNear(existing, remote),
    );
    if (!duplicate) {
      merged.push(remote);
    }
  }
  return merged;
}

/**
 * Resolve a search query against instant local places, UK postcodes/outcodes
 * via postcodes.io, and London neighbourhoods/addresses via Photon.
 * Network and abort failures fall back cleanly to local matches.
 */
export async function searchPlaces(
  query: string,
  localPlaces: readonly LocalPlace[],
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
  signal?: AbortSignal,
): Promise<SearchPlace[]> {
  const trimmed = query.trim();
  if (!trimmed) {
    return [];
  }

  const localMatches = matchLocalPlaces(trimmed, localPlaces);
  if (signal?.aborted || trimmed.length < 2) {
    return localMatches;
  }

  try {
    if (FULL_POSTCODE_RE.test(trimmed)) {
      const postcode = await fetchPostcodePlace(trimmed, fetchImpl, signal);
      return postcode ? mergePlaces(localMatches, [postcode]) : localMatches;
    }

    if (OUTCODE_RE.test(trimmed)) {
      const outcode = await fetchOutcodePlace(trimmed, fetchImpl, signal);
      if (outcode) {
        return mergePlaces(localMatches, [outcode]);
      }
      if (signal?.aborted) {
        return localMatches;
      }
    }

    const areas = await fetchPhotonPlaces(trimmed, fetchImpl, signal);
    return mergePlaces(localMatches, areas);
  } catch {
    return localMatches;
  }
}

/**
 * Unified location search bar with instant local suggestions, debounced remote
 * geocoding, keyboard navigation, and direct inspect / set-workplace actions.
 */
export class LocationSearch {
  private readonly root: HTMLElement;
  private readonly handlers: LocationSearchHandlers;
  private readonly debounceMs: number;
  private readonly fetchImpl: typeof fetch;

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
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private abortController: AbortController | null = null;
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
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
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
    this.inputEl.placeholder = "Search postcode, station or area...";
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
      this.clear();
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
      if (
        this.inputEl.value.trim().length > 0 &&
        (this.results.length > 0 || this.searching)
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
        this.isOpen &&
        event.target instanceof Node &&
        !this.root.contains(event.target)
      ) {
        this.closeDropdown();
      }
    };
    document.addEventListener("pointerdown", this.onDocumentPointerDown);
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
    if (!this.isOpen) {
      return;
    }
    if (placesChanged) {
      const trimmed = this.inputEl.value.trim();
      if (trimmed) {
        const activeId =
          this.activeIndex >= 0
            ? this.results[this.activeIndex]?.id
            : undefined;
        const local = matchLocalPlaces(trimmed, this.localPlaces);
        const existingRemote = this.results.filter(isRemotePlace);
        const refreshed = mergePlaces(local, existingRemote);
        this.results = refreshed;
        if (activeId) {
          const nextIndex = refreshed.findIndex(
            (place) => place.id === activeId,
          );
          this.activeIndex =
            nextIndex >= 0 ? nextIndex : refreshed.length > 0 ? 0 : -1;
        } else {
          this.activeIndex = refreshed.length > 0 ? 0 : -1;
        }
      }
      this.renderResults();
      return;
    }
    if (coupleChanged) {
      this.renderResults();
    }
  }

  public setFeedback(message: string | null): void {
    this.feedbackEl.textContent = message ?? "";
    this.feedbackEl.hidden = !message;
  }

  public clear(): void {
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
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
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
    this.results = local;
    this.activeIndex = local.length > 0 ? 0 : -1;
    this.searching = trimmed.length >= 2;
    this.openDropdown();

    if (trimmed.length < 2) {
      return;
    }

    const reqId = ++this.requestSeq;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.runRemoteSearch(trimmed, reqId);
    }, this.debounceMs);
  }

  private async runRemoteSearch(query: string, reqId: number): Promise<void> {
    if (this.abortController) {
      this.abortController.abort();
    }
    const controller = new AbortController();
    this.abortController = controller;

    const resolved = await searchPlaces(
      query,
      this.localPlaces,
      this.fetchImpl,
      controller.signal,
    );

    if (controller.signal.aborted || reqId !== this.requestSeq) {
      return;
    }

    this.abortController = null;
    this.searching = false;
    if (!this.isOpen) {
      return;
    }
    const activeId =
      this.activeIndex >= 0 ? this.results[this.activeIndex]?.id : undefined;
    const local = matchLocalPlaces(query, this.localPlaces);
    const remoteOnly = resolved.filter(isRemotePlace);
    const merged = mergePlaces(local, remoteOnly);
    this.results = merged;
    if (activeId) {
      const nextIndex = merged.findIndex((place) => place.id === activeId);
      this.activeIndex =
        nextIndex >= 0 ? nextIndex : merged.length > 0 ? 0 : -1;
    } else {
      this.activeIndex = merged.length > 0 ? 0 : -1;
    }
    this.openDropdown();
  }

  private handleKeyDown(event: KeyboardEvent): void {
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

      const chosen =
        (this.activeIndex >= 0 ? this.results[this.activeIndex] : undefined) ??
        this.results[0];
      if (chosen) {
        this.chooseInspect(chosen);
        return;
      }

      if (!this.abortController && trimmed.length >= 2) {
        if (this.debounceTimer !== null) {
          clearTimeout(this.debounceTimer);
          this.debounceTimer = null;
        }
        this.searching = true;
        this.openDropdown();
        void this.runRemoteSearch(trimmed, ++this.requestSeq);
      }
    }
  }

  private chooseInspect(place: SearchPlace): void {
    this.cancelPending();
    this.searching = false;
    this.inputEl.value = place.label;
    this.clearBtn.hidden = false;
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

  private renderResults(): void {
    let focusedButton: { placeId: string; role: string } | null = null;
    const activeEl = document.activeElement;
    if (
      activeEl instanceof HTMLButtonElement &&
      this.listEl.contains(activeEl)
    ) {
      const placeId = activeEl.closest<HTMLLIElement>("li")?.dataset.placeId;
      const role = activeEl.dataset.searchRole;
      if (placeId && role) {
        focusedButton = { placeId, role };
      }
    }

    this.listEl.replaceChildren();

    if (this.results.length === 0) {
      const status = document.createElement("li");
      status.className = "search-status";
      status.setAttribute("role", "status");
      status.textContent = this.searching
        ? "Searching London locations..."
        : "No matching London locations found.";
      this.listEl.appendChild(status);
      this.inputEl.removeAttribute("aria-activedescendant");
      if (focusedButton) {
        this.focusInputWithoutReopen();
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
        focusedButton &&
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
      mainBtn.title = `Check commute from ${place.label}`;
      mainBtn.addEventListener("click", () => this.chooseInspect(place));
      trackFocusTarget(mainBtn, place.id, "inspect");

      const labelEl = document.createElement("span");
      labelEl.className = "search-result__label";
      labelEl.textContent = place.label;

      const metaEl = document.createElement("span");
      metaEl.className = "search-result__meta";
      metaEl.textContent = `${place.subtitle} \u00b7 Check commute`;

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

      li.append(mainBtn, actions);
      this.listEl.appendChild(li);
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
