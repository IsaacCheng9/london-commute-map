import type { AspectKey } from "../map/areaAspects";
import type { AreaLimits } from "../map/areaLimits";
import type { MapOverlayMode } from "../map/hexLayer";
import type { MapInteractionMode } from "../map/mapController";
import { DEFAULT_PARKING_GBP } from "../ui/monthlyCost";
import { DEFAULT_OFFICE_DAYS } from "../ui/officeDays";
import { DEFAULT_RAILCARD, type Railcard } from "../ui/railcard";
import type { CurrentHome, HomeDetails } from "./currentHome";
import type { ShortlistSortBy } from "../ui/topAreas/ranking";
import {
  DEFAULT_SHORTLIST_WEIGHTS,
  type ShortlistWeights,
} from "../ui/topAreas/weights";
import type { NearStations } from "../worker/nearStations";
import {
  DEFAULT_ACCESS_MODE,
  DEFAULT_COMMUTE_TIMES,
  DEFAULT_MAX_ACCESS_MINS,
  DEFAULT_RENT_BEDROOM_BAND,
  DEFAULT_SCHOOL_KEY,
  getOfficeHub,
  hubToPinInput,
  type AccessMode,
  type AreaFigures,
  type AreaTravel,
  type EngineSource,
  type HexCommuteCell,
  type HexExplanation,
  type LoadFailure,
  type MaxChanges,
  type PinInput,
  type ReliabilityMode,
  type RentBedroomBand,
  type ResolvedPin,
  type SchoolKey,
  type WalkSpeed,
  type WeekdayTrip,
} from "../worker/types";

export const MAX_COMPARED_HEXES = 5;
/** What fits across a phone. A link can bring more, which then scroll. */
export const MAX_COMPARED_ON_PHONES = 3;
export const MAX_QUICK_TRIP_PLACES = 3;
export const MAX_QUICK_TRIP_NAME_LENGTH = 30;

/** Collapse spaces, drop control and text-direction characters, and shorten. */
export function cleanQuickTripName(raw: string): string {
  const collapsed = raw
    .replace(/[\s\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]+/gu, " ")
    .trim();
  return Array.from(collapsed)
    .slice(0, MAX_QUICK_TRIP_NAME_LENGTH)
    .join("")
    .trim();
}

export interface AppState {
  readonly mode: ReliabilityMode;
  readonly trip: WeekdayTrip;
  readonly morningArriveMins: number;
  readonly eveningDepartMins: number;
  readonly maxCutoffMins: number;
  readonly accessMode: AccessMode;
  readonly maxAccessMins: number;
  readonly walkSpeed: WalkSpeed;
  readonly maxChanges: MaxChanges;
  readonly hasCycles: boolean;
  readonly hasDrives: boolean;
  /** Whether the drive times have loaded, once someone chooses to drive. */
  readonly drivesReady?: boolean;
  /** Whether they failed to load, until someone resets or changes access. */
  readonly drivesFailed?: boolean;
  readonly hasBuses: boolean;
  readonly hasHighSpeed: boolean;
  readonly hasCrime: boolean;
  readonly busesReady: boolean;
  /** Whether the map's times still lack the buses, or always will. */
  readonly busTimes?: "adding" | "failed";
  readonly includeBuses: boolean;
  readonly includeHighSpeed: boolean;
  readonly maxRentGbp: number;
  readonly rentBedrooms: RentBedroomBand;
  readonly maxCrimePer1k: number | null;
  readonly areaLimits: AreaLimits;
  /**
   * Whether the budget also covers council tax and travel. It can be on without
   * a limit, as someone may tick it first, and is always on with a total limit.
   */
  readonly isTotalBudget: boolean;
  /** Undefined while loading, or null if the data has no such figures. */
  readonly areaFigures?: AreaFigures | null;
  /** Undefined while loading, or if the data can't say. */
  readonly nearStations?: NearStations;
  /** Undefined unless a total cost is needed and has been worked out. */
  readonly areaTravel?: AreaTravel;
  readonly schoolKey: SchoolKey;
  readonly officeDays: number;
  readonly railcard: Railcard;
  readonly parkingGbp: number;
  readonly shortlistSort: ShortlistSortBy;
  readonly shortlistWeights: ShortlistWeights;
  /** What Best match also ranks by, in the order of ASPECTS. */
  readonly whatMatters: readonly AspectKey[];
  readonly overlayMode: MapOverlayMode;
  readonly showTransitLines: boolean;
  readonly coupleMode: boolean;
  readonly pinA: PinInput;
  readonly pinB: PinInput;
  readonly quickTripPlaces: readonly PinInput[];
  /** Personal, so keep it out of links, exports and saved searches. */
  readonly home: CurrentHome | null;
  /** Undefined until the worker has explained home with these settings. */
  readonly homeDetails?: HomeDetails;
  readonly interactionMode: MapInteractionMode;
  readonly selectedHexId: string | null;
  readonly comparedHexIds: readonly string[];
  readonly comparedExplanations: Readonly<Record<string, HexExplanation>>;
  readonly comparisonOpen: boolean;
  readonly engineSource: EngineSource;
  /** Why the figures are made up, if someone chose that over no map. */
  readonly loadFailure?: LoadFailure;
  readonly computeMs: number;
  readonly routingError?: string;
  readonly snapshotNotice?: string;
  readonly snapshotModes?: readonly string[];
  readonly resolvedPinA: ResolvedPin | null;
  readonly resolvedPinB: ResolvedPin | null;
  readonly cells: readonly HexCommuteCell[];
  readonly explanation: HexExplanation | null;
  readonly loading: boolean;
  readonly mobileSheetExpanded: boolean;
}

/** Return whether the times on the map may change once buses are added. */
export const areBusesComing = (state: AppState): boolean =>
  state.busTimes === "adding" && state.includeBuses;

/** Say so, in the map key or in the details of an open area. */
export const ADDING_BUSES = "Adding buses\u2026 times may change";

export function createInitialAppState(): AppState {
  return {
    mode: "p90",
    trip: "morning",
    morningArriveMins: DEFAULT_COMMUTE_TIMES.morningArriveMins,
    eveningDepartMins: DEFAULT_COMMUTE_TIMES.eveningDepartMins,
    maxCutoffMins: 60,
    accessMode: DEFAULT_ACCESS_MODE,
    maxAccessMins: DEFAULT_MAX_ACCESS_MINS,
    walkSpeed: "normal",
    maxChanges: null,
    hasCycles: true,
    hasDrives: true,
    hasBuses: false,
    hasHighSpeed: false,
    hasCrime: true,
    busesReady: false,
    includeBuses: true,
    includeHighSpeed: true,
    maxRentGbp: 4000,
    rentBedrooms: DEFAULT_RENT_BEDROOM_BAND,
    maxCrimePer1k: null,
    areaLimits: {},
    isTotalBudget: false,
    schoolKey: DEFAULT_SCHOOL_KEY,
    officeDays: DEFAULT_OFFICE_DAYS,
    railcard: DEFAULT_RAILCARD,
    parkingGbp: DEFAULT_PARKING_GBP,
    shortlistSort: "best",
    shortlistWeights: DEFAULT_SHORTLIST_WEIGHTS,
    whatMatters: [],
    overlayMode: "commute",
    showTransitLines: false,
    coupleMode: false,
    pinA: hubToPinInput(getOfficeHub("kings_cross")),
    pinB: hubToPinInput(getOfficeHub("canary_wharf")),
    quickTripPlaces: [],
    home: null,
    interactionMode: "inspect",
    selectedHexId: null,
    comparedHexIds: [],
    comparedExplanations: {},
    comparisonOpen: false,
    // Only say that figures are made up once the worker has said so.
    engineSource: "wasm",
    computeMs: 0,
    resolvedPinA: null,
    resolvedPinB: null,
    cells: [],
    explanation: null,
    loading: true,
    mobileSheetExpanded: false,
  };
}
