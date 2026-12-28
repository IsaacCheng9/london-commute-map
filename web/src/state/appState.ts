import type { MapOverlayMode } from "../map/hexLayer";
import type { MapInteractionMode } from "../map/mapController";
import {
  OFFICE_HUBS,
  hubToPinInput,
  type EngineSource,
  type HexCommuteCell,
  type HexExplanation,
  type PinInput,
  type ReliabilityMode,
  type ResolvedPin,
} from "../worker/types";

export interface AppState {
  readonly mode: ReliabilityMode;
  readonly maxCutoffMins: number;
  readonly maxRentGbp: number;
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
  readonly resolvedPinA: ResolvedPin | null;
  readonly resolvedPinB: ResolvedPin | null;
  readonly cells: readonly HexCommuteCell[];
  readonly explanation: HexExplanation | null;
  readonly loading: boolean;
  readonly mobileSheetExpanded: boolean;
}

export function createInitialAppState(): AppState {
  const defaultA = OFFICE_HUBS[0];
  const defaultB = OFFICE_HUBS[2];
  if (!defaultA || !defaultB) {
    throw new Error("OFFICE_HUBS must contain at least three preset hubs.");
  }

  return {
    mode: "p90",
    maxCutoffMins: 60,
    maxRentGbp: 4000,
    overlayMode: "commute",
    coupleMode: false,
    pinA: hubToPinInput(defaultA),
    pinB: hubToPinInput(defaultB),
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
