import type { MapOverlayMode } from "../map/hexLayer";
import type { MapInteractionMode } from "../map/mapController";
import {
  DEFAULT_COMMUTE_TIMES,
  DEFAULT_RENT_BEDROOM_BAND,
  getOfficeHub,
  hubToPinInput,
  type EngineSource,
  type HexCommuteCell,
  type HexExplanation,
  type PinInput,
  type ReliabilityMode,
  type RentBedroomBand,
  type ResolvedPin,
  type WeekdayTrip,
} from "../worker/types";

export interface AppState {
  readonly mode: ReliabilityMode;
  readonly trip: WeekdayTrip;
  readonly morningArriveMins: number;
  readonly eveningDepartMins: number;
  readonly satLateDepartMins: number;
  readonly maxCutoffMins: number;
  readonly maxRentGbp: number;
  readonly rentBedrooms: RentBedroomBand;
  readonly overlayMode: MapOverlayMode;
  readonly coupleMode: boolean;
  readonly pinA: PinInput;
  readonly pinB: PinInput;
  readonly interactionMode: MapInteractionMode;
  readonly selectedHexId: string | null;
  readonly engineSource: EngineSource;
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

export function createInitialAppState(): AppState {
  return {
    mode: "p90",
    trip: "morning",
    morningArriveMins: DEFAULT_COMMUTE_TIMES.morningArriveMins,
    eveningDepartMins: DEFAULT_COMMUTE_TIMES.eveningDepartMins,
    satLateDepartMins: DEFAULT_COMMUTE_TIMES.satLateDepartMins,
    maxCutoffMins: 60,
    maxRentGbp: 4000,
    rentBedrooms: DEFAULT_RENT_BEDROOM_BAND,
    overlayMode: "commute",
    coupleMode: false,
    pinA: hubToPinInput(getOfficeHub("kings_cross")),
    pinB: hubToPinInput(getOfficeHub("canary_wharf")),
    interactionMode: "inspect",
    selectedHexId: null,
    engineSource: "demo",
    computeMs: 0,
    resolvedPinA: null,
    resolvedPinB: null,
    cells: [],
    explanation: null,
    loading: true,
    mobileSheetExpanded: false,
  };
}
