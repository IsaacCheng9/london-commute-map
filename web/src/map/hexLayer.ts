import { cellToBoundary } from "h3-js";
import type { ExpressionSpecification } from "maplibre-gl";
import {
  DEFAULT_RENT_BEDROOM_BAND,
  getModeMinutes,
  getRentForBand,
  type HexCommuteCell,
  type ReliabilityMode,
  type RentBedroomBand,
  type ResolvedAccessMode,
} from "../worker/types";

export type MapOverlayMode =
  | "commute"
  | "rent"
  | "total"
  | "crime"
  | "fragility";

/**
 * Average area of an H3 Resolution-9 hexagon in square kilometres.
 */
export const H3_RES9_AREA_KM2 = 0.1053325;

/**
 * Rent slider ceiling at or above which the upper rent filter is disabled.
 */
export const MAX_RENT_UNCAPPED_GBP = 4000;

/**
 * Preset maximum residential crime caps (offences per 1,000 residents/year).
 */
export const MAX_CRIME_FILTER_OPTIONS = [50, 80, 110] as const;

function isWithinRentBudget(
  medianRentGbp: number,
  maxRentGbp: number,
): boolean {
  return (
    maxRentGbp >= MAX_RENT_UNCAPPED_GBP ||
    (medianRentGbp > 0 && medianRentGbp <= maxRentGbp)
  );
}

/**
 * Return true when a cell satisfies the optional residential crime cap.
 * Ignored when crime data is unavailable or no cap is set.
 */
export function isWithinCrimeLimit(
  crimeRatePer1k: number | undefined,
  maxCrimePer1k: number | null | undefined,
  hasCrime = true,
): boolean {
  if (!hasCrime || maxCrimePer1k === null || maxCrimePer1k === undefined) {
    return true;
  }
  const rate = crimeRatePer1k ?? 0;
  return Number.isFinite(rate) && rate > 0 && rate <= maxCrimePer1k;
}

export interface HexFeatureProperties {
  readonly h3Index: string;
  readonly activeMins: number;
  readonly reachable: boolean;
  readonly withinBudget: boolean;
  readonly withinAreaLimits: boolean;
  readonly scheduledMins: number;
  readonly p50Mins: number;
  readonly p90Mins: number;
  readonly fragilityMins: number;
  readonly medianRentGbp: number;
  readonly rentBedrooms: RentBedroomBand;
  /** Zero when a part is not known, or -1 until totals are worked out. */
  readonly totalGbp: number;
  readonly totalUpTo: boolean;
  readonly medianPriceKGbp: number;
  readonly crimeRatePer1k: number;
  readonly bestStationName?: string;
  readonly walkMins?: number;
  readonly accessMode?: ResolvedAccessMode;
  readonly pinAMins?: number;
  readonly pinBMins?: number;
}

export interface HexPolygonFeature {
  readonly type: "Feature";
  readonly id: string;
  readonly properties: HexFeatureProperties;
  readonly geometry: {
    readonly type: "Polygon";
    readonly coordinates: readonly (readonly (readonly [number, number])[])[];
  };
}

export interface HexFeatureCollection {
  readonly type: "FeatureCollection";
  readonly features: readonly HexPolygonFeature[];
}

export interface ReachabilitySummary {
  readonly totalHexes: number;
  readonly reachableHexes: number;
  readonly reachableAreaKm2: number;
  readonly scheduledReachableHexes: number;
  readonly deltaHexesVsScheduled: number;
  readonly deltaPctVsScheduled: number;
  readonly affordableHexes: number;
}

export interface BuildHexGeoJsonOptions {
  readonly mode: ReliabilityMode;
  readonly maxCutoffMins: number;
  readonly maxRentGbp: number;
  readonly rentBedrooms?: RentBedroomBand;
  readonly maxCrimePer1k?: number | null;
  readonly hasCrime?: boolean;
  /** Areas that meet the area limits, or null for no limit. */
  readonly allowedAreas?: ReadonlySet<string> | null;
  /** Monthly total by area where known, or null until worked out. */
  readonly areaTotals?: ReadonlyMap<string, number> | null;
  /** Areas where a season ticket or weekly cap may make the total less. */
  readonly upTo?: ReadonlySet<string>;
}

const boundaryCache = new Map<string, readonly (readonly [number, number])[]>();

function getCachedGeoJsonRing(
  h3Index: string,
): readonly (readonly [number, number])[] {
  const cached = boundaryCache.get(h3Index);
  if (cached) {
    return cached;
  }

  // Pass formatAsGeoJson=true so h3-js returns closed [lng, lat] rings.
  const coords = cellToBoundary(h3Index, true) as [number, number][];
  const first = coords[0];
  const last = coords[coords.length - 1];
  if (
    first &&
    last &&
    (first[0] !== last[0] || first[1] !== last[1])
  ) {
    coords.push([first[0], first[1]]);
  }

  boundaryCache.set(h3Index, coords);
  return coords;
}

/**
 * Convert H3 commute cells into a MapLibre-ready GeoJSON FeatureCollection.
 */
export function buildHexGeoJson(
  cells: readonly HexCommuteCell[],
  options: BuildHexGeoJsonOptions,
): HexFeatureCollection {
  const features: HexPolygonFeature[] = [];
  const rentBedrooms = options.rentBedrooms ?? DEFAULT_RENT_BEDROOM_BAND;

  for (const cell of cells) {
    const active = getModeMinutes(cell, options.mode);
    const reachable = active !== null && active <= options.maxCutoffMins;
    const activeRentGbp = getRentForBand(cell, rentBedrooms);
    const withinAreaLimits =
      isWithinCrimeLimit(
        cell.crimeRatePer1k ?? 0,
        options.maxCrimePer1k,
        options.hasCrime,
      ) && (options.allowedAreas?.has(cell.h3Index) ?? true);
    const withinBudget =
      isWithinRentBudget(activeRentGbp, options.maxRentGbp) && withinAreaLimits;
    const fragilityMins =
      cell.scheduledMins !== null && cell.p90Mins !== null
        ? Math.max(0, cell.p90Mins - cell.scheduledMins)
        : -1;

    features.push({
      type: "Feature",
      id: cell.h3Index,
      properties: {
        h3Index: cell.h3Index,
        activeMins: active ?? -1,
        reachable,
        withinBudget,
        withinAreaLimits,
        scheduledMins: cell.scheduledMins ?? -1,
        p50Mins: cell.p50Mins ?? -1,
        p90Mins: cell.p90Mins ?? -1,
        fragilityMins,
        medianRentGbp: activeRentGbp,
        rentBedrooms,
        totalGbp: options.areaTotals
          ? (options.areaTotals.get(cell.h3Index) ?? 0)
          : -1,
        totalUpTo: options.upTo?.has(cell.h3Index) ?? false,
        medianPriceKGbp: cell.medianPriceKGbp,
        crimeRatePer1k: cell.crimeRatePer1k ?? 0,
        bestStationName: cell.bestStationName,
        walkMins: cell.walkMins,
        ...(cell.accessMode ? { accessMode: cell.accessMode } : {}),
        pinAMins: cell.pinAMins ?? -1,
        pinBMins: cell.pinBMins ?? -1,
      },
      geometry: {
        type: "Polygon",
        coordinates: [getCachedGeoJsonRing(cell.h3Index)],
      },
    });
  }

  return {
    type: "FeatureCollection",
    features,
  };
}

/**
 * Compute reachable cell counts, estimated area, and contraction delta
 * relative to the Scheduled baseline under the active commute, rent, crime
 * and area filters.
 */
export function computeReachabilitySummary(
  cells: readonly HexCommuteCell[],
  mode: ReliabilityMode,
  maxCutoffMins: number,
  maxRentGbp: number,
  rentBedrooms: RentBedroomBand = DEFAULT_RENT_BEDROOM_BAND,
  maxCrimePer1k: number | null = null,
  hasCrime = true,
  allowedAreas: ReadonlySet<string> | null = null,
): ReachabilitySummary {
  let reachableHexes = 0;
  let scheduledReachableHexes = 0;
  let affordableHexes = 0;

  for (const cell of cells) {
    const activeRentGbp = getRentForBand(cell, rentBedrooms);
    const withinBudget =
      isWithinRentBudget(activeRentGbp, maxRentGbp) &&
      isWithinCrimeLimit(cell.crimeRatePer1k, maxCrimePer1k, hasCrime) &&
      (allowedAreas?.has(cell.h3Index) ?? true);
    if (!withinBudget) continue;
    if (activeRentGbp > 0) affordableHexes += 1;

    if (
      cell.scheduledMins !== null &&
      cell.scheduledMins <= maxCutoffMins
    ) {
      scheduledReachableHexes += 1;
    }

    const active = getModeMinutes(cell, mode);
    if (active !== null && active <= maxCutoffMins) {
      reachableHexes += 1;
    }
  }

  const deltaHexesVsScheduled = reachableHexes - scheduledReachableHexes;
  const deltaPctVsScheduled =
    scheduledReachableHexes === 0
      ? 0
      : Math.round((deltaHexesVsScheduled / scheduledReachableHexes) * 100);

  return {
    totalHexes: cells.length,
    reachableHexes,
    reachableAreaKm2:
      Math.round(reachableHexes * H3_RES9_AREA_KM2 * 10) / 10,
    scheduledReachableHexes,
    deltaHexesVsScheduled,
    deltaPctVsScheduled,
    affordableHexes,
  };
}

interface CommuteRampStop {
  readonly minutes: number;
  readonly color: string;
  readonly legendLabel?: string;
}

/**
 * Define the commute colour ramp shared by map fills and the legend. Stops
 * without a legendLabel extend the map ramp beyond the legend ticks.
 */
const COMMUTE_RAMP_STOPS: readonly CommuteRampStop[] = [
  { minutes: 5, color: "#0c3c78" },
  { minutes: 15, color: "#0f6ea8", legendLabel: "15m" },
  { minutes: 30, color: "#3ab05b", legendLabel: "30m" },
  { minutes: 45, color: "#eab932", legendLabel: "45m" },
  { minutes: 60, color: "#e87030", legendLabel: "60m" },
  { minutes: 75, color: "#c23232", legendLabel: "75m+" },
  { minutes: 90, color: "#7c1d2e" },
  { minutes: 120, color: "#3d0f2b" },
];

export const COMMUTE_LEGEND_STOPS: readonly {
  readonly label: string;
  readonly color: string;
}[] = COMMUTE_RAMP_STOPS.flatMap((stop) =>
  stop.legendLabel ? [{ label: stop.legendLabel, color: stop.color }] : [],
);

export interface HexFillStyle {
  readonly color: string;
  readonly opacity: number;
  readonly outline: string;
}

const LIGHT_OUTLINE = "rgba(255, 255, 255, 0.28)";
const REACHABLE_OPACITY = {
  commute: 0.74,
  rent: 0.8,
  total: 0.8,
  crime: 0.78,
  fragility: 0.78,
} as const;

/**
 * Reduce fill opacity for routable cells beyond the active commute cutoff so
 * the isochrone boundary stays clear while preserving the colour ramp.
 */
export const BEYOND_CUTOFF_OPACITY = {
  commute: 0.42,
  rent: 0.44,
  total: 0.44,
  crime: 0.44,
  fragility: 0.44,
} as const;

/**
 * Style cells without a route. The dark outline separates them from the ramps
 * without relying on colour vision.
 */
export const UNREACHABLE_FILL: HexFillStyle = {
  color: "#64748b",
  opacity: 0.5,
  outline: "#475569",
};

/** Style routable cells that a rent, crime or area filter excludes. */
export const RENT_EXCLUDED_FILL: HexFillStyle = {
  color: "#64748b",
  opacity: 0.16,
  outline: LIGHT_OUTLINE,
};

/** Style routable cells without a rent in the rent overlay. */
export const NO_RENT_FILL: HexFillStyle = {
  color: "#796590",
  opacity: REACHABLE_OPACITY.rent,
  outline: LIGHT_OUTLINE,
};

/** Style routable cells in the total cost overlay when a part is not known. */
export const NO_TOTAL_FILL: HexFillStyle = {
  color: "#796590",
  opacity: REACHABLE_OPACITY.total,
  outline: LIGHT_OUTLINE,
};

/** Style routable cells without crime data in the crime overlay. */
export const NO_CRIME_FILL: HexFillStyle = {
  color: "#796590",
  opacity: REACHABLE_OPACITY.crime,
  outline: LIGHT_OUTLINE,
};

/** Style routable cells without P90-Scheduled spread in the fragility overlay. */
export const NO_FRAGILITY_FILL: HexFillStyle = {
  color: "#796590",
  opacity: REACHABLE_OPACITY.fragility,
  outline: LIGHT_OUTLINE,
};

export const RENT_LEGEND_STOPS: readonly {
  readonly label: string;
  readonly color: string;
}[] = [
  { label: "\u00a31.3k", color: "#1d7874" },
  { label: "\u00a31.8k", color: "#679e89" },
  { label: "\u00a32.3k", color: "#e9be6c" },
  { label: "\u00a32.8k", color: "#df6b4c" },
  { label: "\u00a33.3k+", color: "#8c2345" },
];

/**
 * Spread the colours over typical totals, from about the cheapest twentieth of
 * one-bedroom areas to the dearest twentieth of three-bedroom ones.
 */
const TOTAL_RAMP_STOPS = [
  { gbp: 1700, color: "#1d7874", label: "\u00a31.7k" },
  { gbp: 2000, color: "#679e89", label: "\u00a32k" },
  { gbp: 2400, color: "#e9be6c", label: "\u00a32.4k" },
  { gbp: 2900, color: "#df6b4c", label: "\u00a32.9k" },
  { gbp: 3500, color: "#8c2345", label: "\u00a33.5k+" },
] as const;

export const TOTAL_LEGEND_STOPS: readonly {
  readonly label: string;
  readonly color: string;
}[] = TOTAL_RAMP_STOPS;

interface CrimeRampStop {
  readonly ratePer1k: number;
  readonly color: string;
  readonly legendLabel: string;
}

const CRIME_RAMP_STOPS: readonly CrimeRampStop[] = [
  { ratePer1k: 25, color: "#2b83ba", legendLabel: "25" },
  { ratePer1k: 50, color: "#4ba39a", legendLabel: "50" },
  { ratePer1k: 80, color: "#f3a94c", legendLabel: "80" },
  { ratePer1k: 115, color: "#d73027", legendLabel: "115" },
  { ratePer1k: 160, color: "#7a0177", legendLabel: "160+" },
];

export const CRIME_LEGEND_STOPS: readonly {
  readonly label: string;
  readonly color: string;
}[] = CRIME_RAMP_STOPS.map((stop) => ({
  label: stop.legendLabel,
  color: stop.color,
}));

interface FragilityRampStop {
  readonly mins: number;
  readonly color: string;
  readonly legendLabel: string;
}

const FRAGILITY_RAMP_STOPS: readonly FragilityRampStop[] = [
  { mins: 0, color: "#2a9d8f", legendLabel: "0m" },
  { mins: 5, color: "#74b47e", legendLabel: "+5m" },
  { mins: 10, color: "#e6b34a", legendLabel: "+10m" },
  { mins: 15, color: "#e76f51", legendLabel: "+15m" },
  { mins: 25, color: "#9b1d36", legendLabel: "+25m+" },
];

export const FRAGILITY_LEGEND_STOPS: readonly {
  readonly label: string;
  readonly color: string;
}[] = FRAGILITY_RAMP_STOPS.map((stop) => ({
  label: stop.legendLabel,
  color: stop.color,
}));

const IS_UNREACHABLE: ExpressionSpecification = [
  "<",
  ["get", "activeMins"],
  0,
];

interface HexStateValues {
  readonly unreachable: ExpressionSpecification | string | number;
  readonly noData: ExpressionSpecification | string | number;
  readonly rentExcluded: ExpressionSpecification | string | number;
  readonly routable: ExpressionSpecification | string | number;
}

/**
 * Pick a value per cell state. Genuinely unreachable cells (activeMins < 0)
 * take precedence so they look the same across all overlays.
 */
function matchHexState(
  overlayMode: MapOverlayMode,
  values: HexStateValues,
): ExpressionSpecification {
  if (overlayMode === "rent") {
    return [
      "case",
      IS_UNREACHABLE,
      values.unreachable,
      ["!", ["get", "withinAreaLimits"]],
      values.rentExcluded,
      ["==", ["get", "medianRentGbp"], 0],
      values.noData,
      ["!", ["get", "withinBudget"]],
      values.rentExcluded,
      values.routable,
    ] as ExpressionSpecification;
  }
  if (overlayMode === "crime") {
    return [
      "case",
      IS_UNREACHABLE,
      values.unreachable,
      ["!", ["get", "withinBudget"]],
      values.rentExcluded,
      ["==", ["get", "crimeRatePer1k"], 0],
      values.noData,
      values.routable,
    ] as ExpressionSpecification;
  }
  if (overlayMode === "total") {
    return [
      "case",
      IS_UNREACHABLE,
      values.unreachable,
      ["!", ["get", "withinBudget"]],
      values.rentExcluded,
      ["==", ["get", "totalGbp"], 0],
      values.noData,
      values.routable,
    ] as ExpressionSpecification;
  }
  if (overlayMode === "fragility") {
    return [
      "case",
      IS_UNREACHABLE,
      values.unreachable,
      ["!", ["get", "withinBudget"]],
      values.rentExcluded,
      ["<", ["get", "fragilityMins"], 0],
      values.noData,
      values.routable,
    ] as ExpressionSpecification;
  }
  return [
    "case",
    IS_UNREACHABLE,
    values.unreachable,
    ["!", ["get", "withinBudget"]],
    values.rentExcluded,
    values.routable,
  ] as ExpressionSpecification;
}

/**
 * Build the MapLibre fill-color expression for Commute Time, Rent Band, Total
 * Cost, Residential Crime Rate, or Reliability Fragility.
 */
export function getHexFillColorExpression(
  overlayMode: MapOverlayMode,
): ExpressionSpecification {
  const commuteRamp = [
    "interpolate",
    ["linear"],
    ["get", "activeMins"],
    ...COMMUTE_RAMP_STOPS.flatMap((stop) => [stop.minutes, stop.color]),
  ] as ExpressionSpecification;
  const ramp: ExpressionSpecification =
    overlayMode === "rent"
      ? [
          "interpolate",
          ["linear"],
          ["get", "medianRentGbp"],
          1250,
          "#1d7874",
          1750,
          "#679e89",
          2250,
          "#e9be6c",
          2750,
          "#df6b4c",
          3350,
          "#8c2345",
        ]
      : overlayMode === "crime"
        ? ([
            "interpolate",
            ["linear"],
            ["get", "crimeRatePer1k"],
            ...CRIME_RAMP_STOPS.flatMap((stop) => [stop.ratePer1k, stop.color]),
          ] as ExpressionSpecification)
        : overlayMode === "fragility"
          ? ([
              "interpolate",
              ["linear"],
              ["get", "fragilityMins"],
              ...FRAGILITY_RAMP_STOPS.flatMap((stop) => [
                stop.mins,
                stop.color,
              ]),
            ] as ExpressionSpecification)
          : overlayMode === "total"
            ? ([
                "case",
                // Keep showing commutes until the totals are worked out.
                ["<", ["get", "totalGbp"], 0],
                commuteRamp,
                [
                  "interpolate",
                  ["linear"],
                  ["get", "totalGbp"],
                  ...TOTAL_RAMP_STOPS.flatMap((stop) => [stop.gbp, stop.color]),
                ],
              ] as ExpressionSpecification)
            : commuteRamp;
  return matchHexState(overlayMode, {
    unreachable: UNREACHABLE_FILL.color,
    noData:
      overlayMode === "crime"
        ? NO_CRIME_FILL.color
        : overlayMode === "fragility"
          ? NO_FRAGILITY_FILL.color
          : overlayMode === "total"
            ? NO_TOTAL_FILL.color
            : NO_RENT_FILL.color,
    rentExcluded: RENT_EXCLUDED_FILL.color,
    routable: ramp,
  });
}

/**
 * Build the MapLibre fill-opacity expression that keeps within-cutoff hexes
 * vivid, dims routable hexes beyond the cutoff, and mutes unreachable and
 * excluded hexes.
 */
export function getHexFillOpacityExpression(
  overlayMode: MapOverlayMode,
): ExpressionSpecification {
  const routableOpacity: ExpressionSpecification = [
    "case",
    ["get", "reachable"],
    REACHABLE_OPACITY[overlayMode],
    BEYOND_CUTOFF_OPACITY[overlayMode],
  ];
  return matchHexState(overlayMode, {
    unreachable: UNREACHABLE_FILL.opacity,
    noData: routableOpacity,
    rentExcluded: RENT_EXCLUDED_FILL.opacity,
    routable: routableOpacity,
  });
}

/**
 * Build the MapLibre fill-outline-color expression shared by both overlays.
 * Reserve the dark outline for genuinely unreachable cells.
 */
export function getHexOutlineColorExpression(): ExpressionSpecification {
  return [
    "case",
    IS_UNREACHABLE,
    UNREACHABLE_FILL.outline,
    LIGHT_OUTLINE,
  ] as ExpressionSpecification;
}
