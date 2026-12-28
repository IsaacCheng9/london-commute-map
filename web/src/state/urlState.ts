import { isValidCell } from "h3-js";
import { MAX_RENT_UNCAPPED_GBP, type MapOverlayMode } from "../map/hexLayer";
import {
  OFFICE_HUBS,
  RELIABILITY_MODES,
  WEEKDAY_TRIPS,
  hubToPinInput,
  type OfficeHub,
  type PinInput,
  type ReliabilityMode,
  type WeekdayTrip,
} from "../worker/types";
import { createInitialAppState, type AppState } from "./appState";

const MIN_CUTOFF_MINS = 15;
const MAX_CUTOFF_MINS = 90;
const MIN_RENT_GBP = 1000;
const MAX_RENT_GBP = MAX_RENT_UNCAPPED_GBP;

const MIN_UK_LAT = 49;
const MAX_UK_LAT = 61;
const MIN_UK_LNG = -8;
const MAX_UK_LNG = 3;

const DEFAULT_CUSTOM_PIN_LABEL = "Custom Pin";
const MAX_CUSTOM_LABEL_LENGTH = 80;
const AUTO_DROPPED_LABEL_RE = /^Custom Pin [AB] \([^)]+\)$/;
const STRICT_INT_RE = /^-?\d+$/;
const STRICT_FLOAT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
const H3_INDEX_RE = /^[0-9a-f]{15}$/;

const OVERLAY_MODES: readonly MapOverlayMode[] = ["commute", "rent"];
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

function parseOverlayMode(raw: string | null): MapOverlayMode | null {
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  return OVERLAY_MODES.includes(trimmed as MapOverlayMode)
    ? (trimmed as MapOverlayMode)
    : null;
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

function parseCustomLabel(raw: string | null): string {
  if (raw === null) {
    return DEFAULT_CUSTOM_PIN_LABEL;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return DEFAULT_CUSTOM_PIN_LABEL;
  }
  return trimmed.slice(0, MAX_CUSTOM_LABEL_LENGTH);
}

function parsePin(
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

function parseHexId(raw: string | null): string | null {
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  if (!H3_INDEX_RE.test(trimmed)) {
    return null;
  }
  return isValidCell(trimmed) ? trimmed : null;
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

function isSamePin(pin: PinInput, defaultPin: PinInput): boolean {
  if (pin.hubId !== undefined || defaultPin.hubId !== undefined) {
    return pin.hubId === defaultPin.hubId;
  }
  return (
    formatCoord(pin.lat) === formatCoord(defaultPin.lat) &&
    formatCoord(pin.lng) === formatCoord(defaultPin.lng) &&
    pin.label === defaultPin.label
  );
}

function appendPinParams(
  parts: string[],
  key: "a" | "b",
  labelKey: "al" | "bl",
  pin: PinInput,
  defaultPin: PinInput,
): void {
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
    // Percent-encode apostrophes to match WHATWG URL serialization in location.search.
    const encoded = encodeURIComponent(
      pin.label.trim().slice(0, MAX_CUSTOM_LABEL_LENGTH),
    ).replace(/'/g, "%27");
    parts.push(`${labelKey}=${encoded}`);
  }
}

/**
 * Parse URL query parameters and merge valid values onto the base state.
 * Unknown or malformed values are ignored without throwing.
 */
export function parseUrlState(search: string, base: AppState): AppState {
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(search);
  } catch {
    return base;
  }

  const mode = parseReliabilityMode(params.get("mode"));
  const trip = parseWeekdayTrip(params.get("trip"));
  const maxCutoffMins = parseClampedInt(
    params.get("cutoff"),
    MIN_CUTOFF_MINS,
    MAX_CUTOFF_MINS,
  );
  const maxRentGbp = parseClampedInt(
    params.get("rent"),
    MIN_RENT_GBP,
    MAX_RENT_GBP,
  );
  const overlayMode = parseOverlayMode(params.get("overlay"));
  const coupleMode = parseBooleanFlag(params.get("couple"));
  const pinA = parsePin(params.get("a"), params.get("al"));
  const pinB = parsePin(params.get("b"), params.get("bl"));
  const selectedHexId = parseHexId(params.get("hex"));

  return {
    ...base,
    mode: mode ?? base.mode,
    trip: trip ?? base.trip,
    maxCutoffMins: maxCutoffMins ?? base.maxCutoffMins,
    maxRentGbp: maxRentGbp ?? base.maxRentGbp,
    overlayMode: overlayMode ?? base.overlayMode,
    coupleMode: coupleMode ?? base.coupleMode,
    pinA: pinA ?? base.pinA,
    pinB: pinB ?? base.pinB,
    selectedHexId: selectedHexId ?? base.selectedHexId,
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

  const cutoff = clamp(
    Math.round(state.maxCutoffMins),
    MIN_CUTOFF_MINS,
    MAX_CUTOFF_MINS,
  );
  if (cutoff !== DEFAULT_STATE.maxCutoffMins) {
    parts.push(`cutoff=${cutoff}`);
  }

  const rent = clamp(Math.round(state.maxRentGbp), MIN_RENT_GBP, MAX_RENT_GBP);
  if (rent !== DEFAULT_STATE.maxRentGbp) {
    parts.push(`rent=${rent}`);
  }

  if (state.overlayMode !== DEFAULT_STATE.overlayMode) {
    parts.push(`overlay=${state.overlayMode}`);
  }

  appendPinParams(parts, "a", "al", state.pinA, DEFAULT_STATE.pinA);

  if (state.coupleMode) {
    parts.push("couple=1");
    appendPinParams(parts, "b", "bl", state.pinB, DEFAULT_STATE.pinB);
  }

  if (
    state.selectedHexId !== null &&
    H3_INDEX_RE.test(state.selectedHexId) &&
    isValidCell(state.selectedHexId)
  ) {
    parts.push(`hex=${state.selectedHexId}`);
  }

  return parts.length > 0 ? `?${parts.join("&")}` : "";
}

/**
 * Synchronize the browser URL query string using history.replaceState when the
 * serialized state differs from the current query string.
 */
export function writeUrlState(state: AppState): void {
  if (typeof window === "undefined" || !window.history?.replaceState) {
    return;
  }
  const nextSearch = serializeUrlState(state);
  if (nextSearch === window.location.search) {
    return;
  }
  const nextUrl = `${window.location.pathname}${nextSearch}${window.location.hash}`;
  window.history.replaceState(null, "", nextUrl);
}
