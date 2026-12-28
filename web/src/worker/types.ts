export type ReliabilityMode = "scheduled" | "p50" | "p90" | "sat_late";

export type EngineSource = "wasm" | "demo";

export type TransitMode =
  | "national_rail"
  | "tube"
  | "elizabeth"
  | "overground"
  | "dlr";

export const RELIABILITY_MODES: readonly ReliabilityMode[] = [
  "scheduled",
  "p50",
  "p90",
  "sat_late",
] as const;

export const RELIABILITY_LABELS: Readonly<Record<ReliabilityMode, string>> = {
  scheduled: "Scheduled",
  p50: "P50",
  p90: "P90",
  sat_late: "Sat 23:30",
};

/** Describe how the source of real snapshot data differs between modes. */
export const RELIABILITY_DATA_NOTICE =
  "National Rail legs use service-level Historical Service Performance (HSP) data. TfL legs (Tube, Elizabeth line, Overground and DLR) use coarser line-level data, so they cannot show how individual services perform.";

export interface OfficeHub {
  readonly id: string;
  readonly name: string;
  readonly shortName: string;
  readonly lng: number;
  readonly lat: number;
  readonly stopIds: readonly string[];
  readonly primaryStationId: string;
}

/**
 * Seven core London office hubs aligned with the ETL hub definitions.
 */
export const OFFICE_HUBS: readonly OfficeHub[] = [
  {
    id: "kings_cross",
    name: "King's Cross",
    shortName: "King's Cross",
    lng: -0.1238,
    lat: 51.5308,
    stopIds: ["940GZZLUKSX", "910GKNGX"],
    primaryStationId: "kings_cross",
  },
  {
    id: "bank_monument",
    name: "Bank",
    shortName: "Bank",
    lng: -0.0886,
    lat: 51.5133,
    stopIds: ["940GZZLUBNK", "940GZZLUMMT", "940GZZDLBNK"],
    primaryStationId: "bank",
  },
  {
    id: "canary_wharf",
    name: "Canary Wharf",
    shortName: "Canary Wharf",
    lng: -0.0195,
    lat: 51.5035,
    stopIds: ["940GZZLUCYF", "910GCANWHRF", "940GZZDLCAN"],
    primaryStationId: "canary_wharf",
  },
  {
    id: "paddington",
    name: "Paddington",
    shortName: "Paddington",
    lng: -0.1759,
    lat: 51.5154,
    stopIds: ["940GZZLUPAC", "910GPADTON"],
    primaryStationId: "paddington",
  },
  {
    id: "victoria",
    name: "Victoria",
    shortName: "Victoria",
    lng: -0.1448,
    lat: 51.4965,
    stopIds: ["940GZZLUVIC", "910GVICTRIC"],
    primaryStationId: "victoria",
  },
  {
    id: "old_street",
    name: "Old Street",
    shortName: "Old Street",
    lng: -0.0873,
    lat: 51.5263,
    stopIds: ["940GZZLUODS"],
    primaryStationId: "old_street",
  },
  {
    id: "stratford",
    name: "Stratford",
    shortName: "Stratford",
    lng: -0.0042,
    lat: 51.5416,
    stopIds: ["940GZZLUSTD", "910GSTFD", "940GZZDLSTD"],
    primaryStationId: "stratford",
  },
] as const;

export interface PinInput {
  readonly lng: number;
  readonly lat: number;
  readonly label: string;
  readonly hubId?: string;
  readonly stopIds?: readonly string[];
}

export interface ResolvedPin {
  readonly lng: number;
  readonly lat: number;
  readonly label: string;
  readonly hubId?: string;
  readonly snappedStationId: string;
  readonly snappedStationName: string;
  readonly snapWalkMins: number;
}

export interface HexCommuteCell {
  readonly h3Index: string;
  readonly scheduledMins: number | null;
  readonly p50Mins: number | null;
  readonly p90Mins: number | null;
  readonly satLateMins: number | null;
  readonly medianRentGbp: number;
  readonly medianPriceKGbp: number;
  readonly bestStationId?: string;
  readonly bestStationName?: string;
  readonly walkMins?: number;
  readonly pinAMins?: number | null;
  readonly pinBMins?: number | null;
}

export interface IsochroneRequest {
  readonly requestId: number;
  readonly mode: ReliabilityMode;
  readonly pinA: PinInput;
  readonly pinB: PinInput | null;
  readonly maxCutoffMins: number;
}

export interface IsochroneResponse {
  readonly requestId: number;
  readonly mode: ReliabilityMode;
  readonly cells: readonly HexCommuteCell[];
  readonly computeMs: number;
  readonly engineSource: EngineSource;
  readonly pinA: ResolvedPin;
  readonly pinB: ResolvedPin | null;
  readonly snapshotNotice?: string;
}

export interface RouteLeg {
  readonly routeName: string;
  readonly operator?: string;
  readonly mode?: TransitMode;
  readonly fromStop: string;
  readonly toStop: string;
  readonly durationMins: number;
  readonly cancelRatePct: number;
  readonly p90DelayMins: number;
}

export interface HexExplanation {
  readonly h3Index: string;
  readonly bestStationName?: string;
  readonly walkMins?: number;
  readonly scheduledMins: number | null;
  readonly p50Mins: number | null;
  readonly p90Mins: number | null;
  readonly satLateMins: number | null;
  readonly medianRentGbp: number;
  readonly medianPriceKGbp: number;
  readonly legs: readonly RouteLeg[];
  readonly pinAStationName?: string;
  readonly pinAWalkMins?: number;
  readonly pinBStationName?: string;
  readonly pinBWalkMins?: number;
  readonly pinBLegs?: readonly RouteLeg[];
  readonly degradationDriver: string;
  readonly reliabilityNotice: string;
}

export interface WorkerInitConfig {
  readonly snapshotBaseUrl?: string;
  readonly wasmUrl?: string;
}

export type WorkerRequest =
  | {
      readonly type: "INIT";
      readonly requestId: number;
      readonly config: WorkerInitConfig;
    }
  | {
      readonly type: "COMPUTE_ISOCHRONE";
      readonly payload: IsochroneRequest;
    }
  | {
      readonly type: "EXPLAIN_HEX";
      readonly requestId: number;
      readonly h3Index: string;
      readonly mode: ReliabilityMode;
      readonly pinA: PinInput;
      readonly pinB: PinInput | null;
    };

export type WorkerResponse =
  | {
      readonly type: "INIT_READY";
      readonly requestId: number;
      readonly engineSource: EngineSource;
      readonly notice?: string;
    }
  | {
      readonly type: "ISOCHRONE_RESULT";
      readonly payload: IsochroneResponse;
    }
  | {
      readonly type: "EXPLAIN_RESULT";
      readonly requestId: number;
      readonly explanation: HexExplanation;
    }
  | {
      readonly type: "ERROR";
      readonly requestId: number;
      readonly message: string;
    };

export function getModeMinutes(
  cell: Pick<
    HexCommuteCell,
    "scheduledMins" | "p50Mins" | "p90Mins" | "satLateMins"
  >,
  mode: ReliabilityMode,
): number | null {
  switch (mode) {
    case "scheduled":
      return cell.scheduledMins;
    case "p50":
      return cell.p50Mins;
    case "p90":
      return cell.p90Mins;
    case "sat_late":
      return cell.satLateMins;
  }
}

export function hubToPinInput(hub: OfficeHub): PinInput {
  return {
    lng: hub.lng,
    lat: hub.lat,
    label: hub.name,
    hubId: hub.id,
    stopIds: hub.stopIds,
  };
}
