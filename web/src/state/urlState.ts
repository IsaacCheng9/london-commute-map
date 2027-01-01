import { getResolution, isValidCell } from "h3-js";
import { ASPECT_KEYS, type AspectKey } from "../map/areaAspects";
import {
  AREA_LIMIT_CHOICES,
  AREA_LIMIT_KEYS,
  MENU_LIMIT_KEYS,
  type AreaLimits,
} from "../map/areaLimits";
import { MAX_RENT_UNCAPPED_GBP, type MapOverlayMode } from "../map/hexLayer";
import { parseOfficeDays } from "../ui/officeDays";
import { withOfficeWalk } from "../ui/officeWalk";
import { parseParkingGbp } from "../ui/parkingPrice";
import { parseRailcard } from "../ui/railcard";
import { SORT_CHOICES, type ShortlistSortBy } from "../ui/topAreas/ranking";
import {
  SHORTLIST_WEIGHT_PRESETS,
  getShortlistWeightPresetId,
  isDefaultShortlistWeights,
  sanitizeShortlistWeights,
  type ShortlistWeights,
} from "../ui/topAreas/weights";
import { isWithinLondonBounds } from "../ui/search/places";
import {
  ACCESS_MODES,
  EVENING_DEPART_OPTIONS,
  MAX_CHANGES_OPTIONS,
  MIN_ACCESS_MINS,
  MORNING_ARRIVE_OPTIONS,
  OFFICE_HUBS,
  RELIABILITY_MODES,
  SCHOOL_KEYS,
  WALK_SPEED_OPTIONS,
  WEEKDAY_TRIPS,
  formatClockMins,
  getOfficeHub,
  hubToPinInput,
  clampMaxAccessMins,
  defaultMaxAccessMinsFor,
  hasWay,
  maxAccessMinsFor,
  type AccessMode,
  type OfficeHub,
  type PinInput,
  type ReliabilityMode,
  type RentBedroomBand,
  type WeekdayTrip,
} from "../worker/types";
import {
  MAX_COMPARED_HEXES,
  MAX_QUICK_TRIP_PLACES,
  cleanQuickTripName,
  createInitialAppState,
  type AppState,
} from "./appState";

const MIN_CUTOFF_MINS = 15;
export const MAX_CUTOFF_MINS = 120;
const MIN_RENT_GBP = 1000;
const MAX_RENT_GBP = MAX_RENT_UNCAPPED_GBP;
const MIN_CRIME_PER_1K = 10;
const MAX_CRIME_PER_1K = 300;

const MIN_UK_LAT = 49;
const MAX_UK_LAT = 61;
const MIN_UK_LNG = -8;
const MAX_UK_LNG = 3;

const DEFAULT_CUSTOM_PIN_LABEL = "Custom Pin";
const MAX_CUSTOM_LABEL_LENGTH = 80;
const AUTO_DROPPED_LABEL_RE = /^(?:Custom Pin [AB]|Pinned location) \([^)]+\)$/;
const STRICT_INT_RE = /^-?\d+$/;
const STRICT_FLOAT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
const H3_INDEX_RE = /^[0-9a-f]{15}$/;
const CLOCK_TIME_RE = /^(\d{2}):?(\d{2})$/;

const OVERLAY_MODES: readonly MapOverlayMode[] = [
  "commute",
  "rent",
  "total",
  "crime",
  "fragility",
  ...ASPECT_KEYS,
];
const DEFAULT_STATE = createInitialAppState();

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function parseClampedInt(
  raw: string | null,
  min: number,
  max: number,
): number | null {
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  if (!STRICT_INT_RE.test(trimmed)) {
    return null;
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value)) {
    return null;
  }
  return clamp(value, min, max);
}

function parseReliabilityMode(raw: string | null): ReliabilityMode | null {
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  return RELIABILITY_MODES.includes(trimmed as ReliabilityMode)
    ? (trimmed as ReliabilityMode)
    : null;
}

function parseWeekdayTrip(raw: string | null): WeekdayTrip | null {
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  return WEEKDAY_TRIPS.includes(trimmed as WeekdayTrip)
    ? (trimmed as WeekdayTrip)
    : null;
}

/**
 * Links from before people could tick any mix, when Drive also allowed walking,
 * and a name for driving alone that can't be mistaken for those.
 */
const ACCESS_NAMES = new Map<string, AccessMode>([
  ["both", "walk,cycle"],
  ["drive", "walk,drive"],
  ["drive-only", "drive"],
]);

function parseAccessMode(raw: string | null): AccessMode | null {
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  // People may type the ways in any order.
  const sort = (mode: string) => mode.split(",").sort().join();
  return (
    ACCESS_NAMES.get(trimmed) ??
    ACCESS_MODES.find((mode) => sort(mode) === sort(trimmed)) ??
    null
  );
}

function parseClockOption(
  raw: string | null,
  allowed: readonly number[],
): number | null {
  if (raw === null) {
    return null;
  }
  const match = CLOCK_TIME_RE.exec(raw.trim());
  if (!match) {
    return null;
  }
  const hours = Number.parseInt(match[1]!, 10);
  const minutes = Number.parseInt(match[2]!, 10);
  if (hours > 23 || minutes > 59) {
    return null;
  }
  const totalMins = hours * 60 + minutes;
  return allowed.includes(totalMins) ? totalMins : null;
}

function formatCompactClock(mins: number): string {
  return formatClockMins(mins).replace(":", "");
}

function parseOverlayMode(raw: string | null): MapOverlayMode | null {
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  return OVERLAY_MODES.includes(trimmed as MapOverlayMode)
    ? (trimmed as MapOverlayMode)
    : null;
}

function parseMaxCrimePer1k(raw: string | null): number | null {
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  if (!STRICT_INT_RE.test(trimmed)) {
    return null;
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value <= 0) {
    return null;
  }
  return clamp(value, MIN_CRIME_PER_1K, MAX_CRIME_PER_1K);
}

/** Read the limits with menus, ignoring any value they do not offer. */
function parseMenuLimits(params: URLSearchParams): AreaLimits {
  return Object.fromEntries(
    MENU_LIMIT_KEYS.flatMap((key) => {
      const raw = params.get(key);
      const limit = AREA_LIMIT_CHOICES[key].find((c) => String(c) === raw);
      return limit === undefined ? [] : [[key, limit]];
    }),
  );
}

function parseShortlistSort(raw: string | null): ShortlistSortBy | null {
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  return SORT_CHOICES.includes(trimmed as ShortlistSortBy)
    ? (trimmed as ShortlistSortBy)
    : null;
}

/** Read what matters, ignoring names that this version doesn't know. */
function parseWhatMatters(raw: string | null): readonly AspectKey[] | null {
  const names = raw?.split(",").map((name) => name.trim());
  return names ? ASPECT_KEYS.filter((key) => names.includes(key)) : null;
}

const STRICT_NON_NEG_INT_RE = /^\d+$/;

function parseShortlistWeights(raw: string | null): ShortlistWeights | null {
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    return null;
  }

  for (const preset of SHORTLIST_WEIGHT_PRESETS) {
    if (preset.id === trimmed) {
      return preset.weights;
    }
  }

  const parts = trimmed.split(",");
  if (parts.length !== 3) {
    return null;
  }
  const parsed: number[] = [];
  for (const part of parts) {
    const piece = part.trim();
    if (!STRICT_NON_NEG_INT_RE.test(piece)) {
      return null;
    }
    const value = Number.parseInt(piece, 10);
    if (!Number.isSafeInteger(value)) {
      return null;
    }
    parsed.push(clamp(value, 0, 100));
  }
  const [commute, rent, crime] = parsed as [number, number, number];
  if (commute + rent + crime <= 0) {
    return null;
  }
  return { commute, rent, crime };
}

function parseRentBedroomBand(raw: string | null): RentBedroomBand | null {
  if (raw === null) {
    return null;
  }
  switch (raw.trim().toLowerCase()) {
    case "1":
    case "1bed":
      return "1bed";
    case "2":
    case "2bed":
      return "2bed";
    case "3":
    case "3bed":
      return "3bed";
    case "all":
      return "all";
    default:
      return null;
  }
}

function formatRentBedroomParam(band: RentBedroomBand): string {
  switch (band) {
    case "1bed":
      return "1";
    case "2bed":
      return "2";
    case "3bed":
      return "3";
    case "all":
      return "all";
  }
}

function parseBooleanFlag(raw: string | null): boolean | null {
  if (raw === null) {
    return null;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true") {
    return true;
  }
  if (normalized === "0" || normalized === "false") {
    return false;
  }
  return null;
}

/**
 * Retired workplace preset slugs preserved so old shared links and saved
 * searches (e.g. ?a=farringdon or ?b=stratford) still resolve, as custom pins
 * unless a current preset replaced them.
 */
const LEGACY_OFFICE_HUBS: ReadonlyMap<string, PinInput> = new Map([
  // Open the old combined preset as Mayfair, not Soho, because Mayfair keeps
  // its Oxford Circus station and so the same train times.
  ["soho_mayfair", hubToPinInput(getOfficeHub("mayfair"))],
  [
    "farringdon",
    {
      lng: -0.1053,
      lat: 51.5203,
      label: "Farringdon",
    },
  ],
  [
    "london_bridge",
    {
      lng: -0.0864,
      lat: 51.5052,
      label: "London Bridge",
    },
  ],
  [
    "old_street",
    {
      lng: -0.0873,
      lat: 51.5263,
      label: "Old Street",
    },
  ],
  [
    "paddington",
    {
      lng: -0.1759,
      lat: 51.5154,
      label: "Paddington",
    },
  ],
  [
    "stratford",
    {
      // Place inside H3 cell 89194e699d7ffff so the live WASM snapshot snaps to
      // Stratford (0-minute walk) instead of Stratford DLR.
      lng: -0.0013,
      lat: 51.5427,
      label: "Stratford",
    },
  ],
]);

function findOfficeHub(raw: string): OfficeHub | undefined {
  // Match canonical hub IDs first, then primary station IDs (e.g. "bank").
  return (
    OFFICE_HUBS.find((hub) => hub.id === raw) ??
    OFFICE_HUBS.find((hub) => hub.primaryStationId === raw)
  );
}

function isWithinUkBounds(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= MIN_UK_LAT &&
    lat <= MAX_UK_LAT &&
    lng >= MIN_UK_LNG &&
    lng <= MAX_UK_LNG
  );
}

function truncateLabel(value: string): string {
  return Array.from(value).slice(0, MAX_CUSTOM_LABEL_LENGTH).join("");
}

function parseCustomLabel(raw: string | null): string {
  if (raw === null) {
    return DEFAULT_CUSTOM_PIN_LABEL;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return DEFAULT_CUSTOM_PIN_LABEL;
  }
  return truncateLabel(trimmed);
}

/** Read a workplace, keeping its walk off another one if it can't be read. */
function parseWorkplace(
  params: URLSearchParams,
  key: "a" | "b",
  base: PinInput,
): PinInput {
  const pin = parsePin(params.get(key), params.get(`${key}l`));
  const walk = params.get(`${key}w`);
  return withOfficeWalk(pin ?? base, pin || !params.has(key) ? walk : null);
}

/** Read a preset or a place, or return null for one that has gone. */
export function parsePin(
  raw: string | null,
  labelRaw: string | null,
): PinInput | null {
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const hub = findOfficeHub(trimmed);
  if (hub) {
    return hubToPinInput(hub);
  }
  const legacyHub = LEGACY_OFFICE_HUBS.get(trimmed);
  if (legacyHub) {
    return { ...legacyHub };
  }

  const parts = trimmed.split(",");
  if (parts.length !== 2) {
    return null;
  }
  const latRaw = parts[0]?.trim() ?? "";
  const lngRaw = parts[1]?.trim() ?? "";
  if (!STRICT_FLOAT_RE.test(latRaw) || !STRICT_FLOAT_RE.test(lngRaw)) {
    return null;
  }
  const lat = Number(latRaw);
  const lng = Number(lngRaw);
  if (!isWithinUkBounds(lat, lng)) {
    return null;
  }
  return {
    lat,
    lng,
    label: parseCustomLabel(labelRaw),
  };
}

/** Read `lat,lng,name` entries, skipping any that are malformed. */
function parseQuickTripPlaces(entries: readonly string[]): PinInput[] {
  const places: PinInput[] = [];
  for (const entry of entries) {
    const [lat, lng, ...nameParts] = entry.split(",");
    const pin = parsePin(`${lat},${lng}`, null);
    const label = cleanQuickTripName(nameParts.join(","));
    if (!pin || !label || !isWithinLondonBounds(pin.lat, pin.lng)) {
      continue;
    }
    places.push({ lat: pin.lat, lng: pin.lng, label });
    if (places.length >= MAX_QUICK_TRIP_PLACES) {
      break;
    }
  }
  return places;
}

function isValidRes9Hex(value: string): boolean {
  return (
    H3_INDEX_RE.test(value) && isValidCell(value) && getResolution(value) === 9
  );
}

function parseHexId(raw: string | null): string | null {
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  return isValidRes9Hex(trimmed) ? trimmed : null;
}

function sanitizeComparedHexIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const valid: string[] = [];
  for (const candidate of ids) {
    const trimmed = candidate.trim();
    if (!isValidRes9Hex(trimmed) || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    valid.push(trimmed);
    if (valid.length >= MAX_COMPARED_HEXES) {
      break;
    }
  }
  return valid;
}

function parseComparedHexIds(raw: string | null): readonly string[] | null {
  if (raw === null) {
    return null;
  }
  const valid = sanitizeComparedHexIds(raw.split(","));
  return valid.length > 0 ? valid : null;
}

function formatCoord(value: number): string {
  return value
    .toFixed(5)
    .replace(/\.?0+$/, "")
    .replace(/^-0$/, "0");
}

function shouldEncodeCustomLabel(label: string): boolean {
  const trimmed = label.trim();
  return (
    trimmed.length > 0 &&
    trimmed !== DEFAULT_CUSTOM_PIN_LABEL &&
    !AUTO_DROPPED_LABEL_RE.test(trimmed)
  );
}

/** Percent-encode apostrophes to match WHATWG URL serialization in location.search. */
function encodeLabel(label: string): string {
  return encodeURIComponent(label).replace(/'/g, "%27");
}

function isSamePin(pin: PinInput, defaultPin: PinInput): boolean {
  return pin.hubId !== undefined && pin.hubId === defaultPin.hubId;
}

function appendPinParams(
  parts: string[],
  key: "a" | "b",
  labelKey: "al" | "bl",
  pin: PinInput,
  defaultPin: PinInput,
): void {
  if (pin.hubId && pin.officeWalkMins) {
    parts.push(`${key}w=${pin.officeWalkMins}`);
  }
  if (isSamePin(pin, defaultPin)) {
    return;
  }
  if (pin.hubId) {
    const hub = OFFICE_HUBS.find((candidate) => candidate.id === pin.hubId);
    if (hub) {
      parts.push(`${key}=${encodeURIComponent(hub.id)}`);
      return;
    }
  }
  if (!isWithinUkBounds(pin.lat, pin.lng)) {
    return;
  }
  parts.push(`${key}=${formatCoord(pin.lat)},${formatCoord(pin.lng)}`);
  if (shouldEncodeCustomLabel(pin.label)) {
    parts.push(`${labelKey}=${encodeLabel(truncateLabel(pin.label.trim()))}`);
  }
}

/** Every parameter that parseUrlState reads. */
export const URL_STATE_PARAMS: readonly string[] = [
  ...AREA_LIMIT_KEYS,
  ..."mode trip am pm cutoff access walk speed changes buses highspeed rent beds maxCrime school days railcard parking sort w matters overlay lines couple a al aw b bl bw hex cmp qt".split(
    " ",
  ),
];

/** Return whether a URL query carries any shared map state. */
export function hasUrlState(search: string): boolean {
  const params = new URLSearchParams(search);
  return URL_STATE_PARAMS.some((name) => params.has(name));
}

/**
 * Parse URL query parameters and merge valid values onto the base state.
 * Unknown or malformed values are ignored without throwing.
 */
export function parseUrlState(search: string, base: AppState): AppState {
  const params = new URLSearchParams(search);

  const rawMode = params.get("mode");
  const mode = parseReliabilityMode(rawMode);
  // Open old links to the removed late Saturday trip as the default trip.
  const rawTrip = params.get("trip");
  const trip = rawMode === "sat_late" ? null : parseWeekdayTrip(rawTrip);
  const morningArriveMins = parseClockOption(
    params.get("am"),
    MORNING_ARRIVE_OPTIONS,
  );
  const eveningDepartMins = parseClockOption(
    params.get("pm"),
    EVENING_DEPART_OPTIONS,
  );
  const maxCutoffMins = parseClampedInt(
    params.get("cutoff"),
    MIN_CUTOFF_MINS,
    MAX_CUTOFF_MINS,
  );
  const accessMode = parseAccessMode(params.get("access"));
  const maxAccessMins = parseClampedInt(
    params.get("walk"),
    MIN_ACCESS_MINS,
    maxAccessMinsFor(accessMode ?? base.accessMode),
  );
  const speed = params.get("speed");
  const walkSpeed = WALK_SPEED_OPTIONS.find((option) => option === speed);
  const changes = params.get("changes");
  const maxChanges = MAX_CHANGES_OPTIONS.find((n) => String(n) === changes);
  const includeBuses = parseBooleanFlag(params.get("buses"));
  const includeHighSpeed = parseBooleanFlag(params.get("highspeed"));
  const maxRentGbp = parseClampedInt(
    params.get("rent"),
    MIN_RENT_GBP,
    MAX_RENT_GBP,
  );
  const rentBedrooms = parseRentBedroomBand(params.get("beds"));
  const rawTotal = params.get("maxTotal") ?? "";
  const maxTotal = STRICT_INT_RE.test(rawTotal) ? Number(rawTotal) : 0;
  const hasTotal = maxTotal >= MIN_RENT_GBP && maxTotal < MAX_RENT_GBP;
  const maxCrimePer1k = parseMaxCrimePer1k(params.get("maxCrime"));
  const school = params.get("school");
  const schoolKey = SCHOOL_KEYS.find((key) => key === school);
  const officeDays = parseOfficeDays(params.get("days"));
  const railcard = parseRailcard(params.get("railcard"));
  const parking = params.get("parking") ?? "";
  const parkingGbp = STRICT_FLOAT_RE.test(parking)
    ? parseParkingGbp(parking)
    : undefined;
  const shortlistSort = parseShortlistSort(params.get("sort"));
  const shortlistWeights = parseShortlistWeights(params.get("w"));
  const whatMatters = parseWhatMatters(params.get("matters"));
  const overlayMode = parseOverlayMode(params.get("overlay"));
  const showTransitLines = parseBooleanFlag(params.get("lines"));
  const coupleMode = parseBooleanFlag(params.get("couple"));
  const selectedHexId = parseHexId(params.get("hex"));
  const comparedHexIds = parseComparedHexIds(params.get("cmp"));
  const quickTripPlaces = parseQuickTripPlaces(params.getAll("qt"));

  return {
    ...base,
    mode: mode ?? base.mode,
    trip: trip ?? base.trip,
    morningArriveMins: morningArriveMins ?? base.morningArriveMins,
    eveningDepartMins: eveningDepartMins ?? base.eveningDepartMins,
    maxCutoffMins: maxCutoffMins ?? base.maxCutoffMins,
    accessMode: accessMode ?? base.accessMode,
    maxAccessMins: clampMaxAccessMins(
      maxAccessMins ?? base.maxAccessMins,
      accessMode ?? base.accessMode,
    ),
    walkSpeed: walkSpeed ?? base.walkSpeed,
    maxChanges: maxChanges ?? base.maxChanges,
    includeBuses: includeBuses ?? base.includeBuses,
    includeHighSpeed: includeHighSpeed ?? base.includeHighSpeed,
    maxRentGbp: maxRentGbp ?? base.maxRentGbp,
    rentBedrooms: rentBedrooms ?? base.rentBedrooms,
    maxCrimePer1k: maxCrimePer1k ?? base.maxCrimePer1k,
    areaLimits: {
      ...base.areaLimits,
      ...(hasTotal && { maxTotal }),
      ...parseMenuLimits(params),
    },
    isTotalBudget: hasTotal || rawTotal === "any" || base.isTotalBudget,
    schoolKey: schoolKey ?? base.schoolKey,
    officeDays: officeDays ?? base.officeDays,
    railcard: railcard ?? base.railcard,
    parkingGbp: parkingGbp ?? base.parkingGbp,
    shortlistSort: shortlistSort ?? base.shortlistSort,
    shortlistWeights: shortlistWeights ?? base.shortlistWeights,
    whatMatters: whatMatters ?? base.whatMatters,
    overlayMode: overlayMode ?? base.overlayMode,
    showTransitLines: showTransitLines ?? base.showTransitLines,
    coupleMode: coupleMode ?? base.coupleMode,
    pinA: parseWorkplace(params, "a", base.pinA),
    pinB: parseWorkplace(params, "b", base.pinB),
    selectedHexId: selectedHexId ?? base.selectedHexId,
    comparedHexIds: comparedHexIds ?? base.comparedHexIds,
    quickTripPlaces:
      quickTripPlaces.length > 0 ? quickTripPlaces : base.quickTripPlaces,
  };
}

/**
 * Serialize shareable map search state into a compact URL query string.
 * Parameters matching default state are omitted so default views stay at "/".
 */
export function serializeUrlState(state: AppState): string {
  const parts: string[] = [];

  if (state.mode !== DEFAULT_STATE.mode) {
    parts.push(`mode=${state.mode}`);
  }
  if (state.trip !== DEFAULT_STATE.trip) {
    parts.push(`trip=${state.trip}`);
  }
  if (
    state.morningArriveMins !== DEFAULT_STATE.morningArriveMins &&
    MORNING_ARRIVE_OPTIONS.includes(state.morningArriveMins)
  ) {
    parts.push(`am=${formatCompactClock(state.morningArriveMins)}`);
  }
  if (
    state.eveningDepartMins !== DEFAULT_STATE.eveningDepartMins &&
    EVENING_DEPART_OPTIONS.includes(state.eveningDepartMins)
  ) {
    parts.push(`pm=${formatCompactClock(state.eveningDepartMins)}`);
  }

  const cutoff = clamp(
    Math.round(state.maxCutoffMins),
    MIN_CUTOFF_MINS,
    MAX_CUTOFF_MINS,
  );
  if (cutoff !== DEFAULT_STATE.maxCutoffMins) {
    parts.push(`cutoff=${cutoff}`);
  }

  if (
    state.accessMode !== DEFAULT_STATE.accessMode &&
    ACCESS_MODES.includes(state.accessMode)
  ) {
    const { accessMode } = state;
    parts.push(`access=${accessMode === "drive" ? "drive-only" : accessMode}`);
  }

  const maxAccess = clamp(
    Math.round(state.maxAccessMins),
    MIN_ACCESS_MINS,
    maxAccessMinsFor(state.accessMode),
  );
  if (maxAccess !== defaultMaxAccessMinsFor(state.accessMode)) {
    parts.push(`walk=${maxAccess}`);
  }

  if (state.walkSpeed !== DEFAULT_STATE.walkSpeed) {
    parts.push(`speed=${state.walkSpeed}`);
  }

  if (state.maxChanges !== null) {
    parts.push(`changes=${state.maxChanges}`);
  }

  if (!state.includeBuses) {
    parts.push("buses=0");
  }

  if (!state.includeHighSpeed) {
    parts.push("highspeed=0");
  }

  if (state.rentBedrooms !== DEFAULT_STATE.rentBedrooms) {
    parts.push(`beds=${formatRentBedroomParam(state.rentBedrooms)}`);
  }

  const rent = clamp(Math.round(state.maxRentGbp), MIN_RENT_GBP, MAX_RENT_GBP);
  if (rent !== DEFAULT_STATE.maxRentGbp) {
    parts.push(`rent=${rent}`);
  }

  if (
    state.maxCrimePer1k !== null &&
    Number.isFinite(state.maxCrimePer1k) &&
    state.maxCrimePer1k > 0
  ) {
    const maxCrime = clamp(
      Math.round(state.maxCrimePer1k),
      MIN_CRIME_PER_1K,
      MAX_CRIME_PER_1K,
    );
    parts.push(`maxCrime=${maxCrime}`);
  }

  for (const key of AREA_LIMIT_KEYS) {
    const limit = state.areaLimits[key];
    if (limit !== undefined) {
      parts.push(`${key}=${limit}`);
    }
  }
  if (state.isTotalBudget && state.areaLimits.maxTotal === undefined) {
    parts.push("maxTotal=any");
  }

  if (state.schoolKey !== DEFAULT_STATE.schoolKey) {
    parts.push(`school=${state.schoolKey}`);
  }

  if (state.officeDays !== DEFAULT_STATE.officeDays) {
    parts.push(`days=${state.officeDays}`);
  }

  if (state.railcard !== DEFAULT_STATE.railcard) {
    parts.push(`railcard=${state.railcard}`);
  }

  // The price has no effect, and no box to change it, without driving.
  if (
    hasWay(state.accessMode, "drive") &&
    state.parkingGbp !== DEFAULT_STATE.parkingGbp
  ) {
    parts.push(`parking=${state.parkingGbp}`);
  }

  if (
    state.shortlistSort !== DEFAULT_STATE.shortlistSort &&
    SORT_CHOICES.includes(state.shortlistSort)
  ) {
    parts.push(`sort=${state.shortlistSort}`);
  }

  const weights = sanitizeShortlistWeights(state.shortlistWeights);
  if (
    !isDefaultShortlistWeights(weights) &&
    weights.commute + weights.rent + weights.crime > 0
  ) {
    const presetId = getShortlistWeightPresetId(weights);
    parts.push(
      presetId !== null
        ? `w=${presetId}`
        : `w=${weights.commute},${weights.rent},${weights.crime}`,
    );
  }

  if (state.whatMatters.length > 0) {
    parts.push(`matters=${state.whatMatters.join(",")}`);
  }

  if (state.overlayMode !== DEFAULT_STATE.overlayMode) {
    parts.push(`overlay=${state.overlayMode}`);
  }

  if (state.showTransitLines !== DEFAULT_STATE.showTransitLines) {
    parts.push("lines=1");
  }

  appendPinParams(parts, "a", "al", state.pinA, DEFAULT_STATE.pinA);

  if (state.coupleMode) {
    parts.push("couple=1");
    appendPinParams(parts, "b", "bl", state.pinB, DEFAULT_STATE.pinB);
  }

  if (state.selectedHexId !== null && isValidRes9Hex(state.selectedHexId)) {
    parts.push(`hex=${state.selectedHexId}`);
  }

  const compared = sanitizeComparedHexIds(state.comparedHexIds);
  if (compared.length > 0) {
    parts.push(`cmp=${compared.join(",")}`);
  }

  for (const place of state.quickTripPlaces) {
    parts.push(
      `qt=${formatCoord(place.lat)},${formatCoord(place.lng)},${encodeLabel(place.label)}`,
    );
  }

  return parts.length > 0 ? `?${parts.join("&")}` : "";
}

/**
 * Serialize the state, always naming the workplace. A link to the default one
 * would otherwise be the plain address, which opens the reader's last search.
 */
export function nameSearch(state: AppState): string {
  const query = serializeUrlState(state);
  return new URLSearchParams(query).has("a")
    ? query
    : `?a=${DEFAULT_STATE.pinA.hubId}${query.replace("?", "&")}`;
}

/**
 * Put a query in the browser's address, without adding a step to Back. Mark the
 * reader's own search, as a reload keeps the mark but a link never has it.
 */
export function writeUrlState(nextSearch: string, isOwn = false): void {
  if (typeof window === "undefined" || !window.history?.replaceState) {
    return;
  }
  const { state } = window.history;
  const isMarked = state?.isOwn === true;
  if (nextSearch === window.location.search && isOwn === isMarked) {
    return;
  }
  const nextUrl = `${window.location.pathname}${nextSearch}${window.location.hash}`;
  try {
    window.history.replaceState({ ...state, isOwn }, "", nextUrl);
  } catch {
    // Ignore history rate limits (e.g. Safari SecurityError) or opaque origins.
  }
}
