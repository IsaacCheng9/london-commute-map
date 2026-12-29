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

export type MapOverlayMode = "commute" | "rent";

/**
 * Average area of an H3 Resolution-9 hexagon in square kilometres.
 */
export const H3_RES9_AREA_KM2 = 0.1053325;

/**
 * Rent slider ceiling at or above which the upper rent filter is disabled.
 */
export const MAX_RENT_UNCAPPED_GBP = 4000;

function isWithinRentBudget(
  medianRentGbp: number,
  maxRentGbp: number,
): boolean {
  return maxRentGbp >= MAX_RENT_UNCAPPED_GBP ||
    (medianRentGbp > 0 && medianRentGbp <= maxRentGbp);
}

export interface HexFeatureProperties {
  readonly h3Index: string;
  readonly activeMins: number;
  readonly reachable: boolean;
  readonly withinBudget: boolean;
  readonly scheduledMins: number;
  readonly p50Mins: number;
  readonly p90Mins: number;
  readonly satLateMins: number;
  readonly medianRentGbp: number;
  readonly rentBedrooms: RentBedroomBand;
  readonly medianPriceKGbp: number;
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
    const withinBudget = isWithinRentBudget(activeRentGbp, options.maxRentGbp);

    features.push({
      type: "Feature",
      id: cell.h3Index,
      properties: {
        h3Index: cell.h3Index,
        activeMins: active ?? -1,
        reachable,
        withinBudget,
        scheduledMins: cell.scheduledMins ?? -1,
        p50Mins: cell.p50Mins ?? -1,
        p90Mins: cell.p90Mins ?? -1,
        satLateMins: cell.satLateMins ?? -1,
        medianRentGbp: activeRentGbp,
        rentBedrooms,
        medianPriceKGbp: cell.medianPriceKGbp,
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
 * relative to the Scheduled baseline under the active commute and rent filters.
 */
export function computeReachabilitySummary(
  cells: readonly HexCommuteCell[],
  mode: ReliabilityMode,
  maxCutoffMins: number,
  maxRentGbp: number,
  rentBedrooms: RentBedroomBand = DEFAULT_RENT_BEDROOM_BAND,
): ReachabilitySummary {
  let reachableHexes = 0;
  let scheduledReachableHexes = 0;
  let affordableHexes = 0;

  for (const cell of cells) {
    const activeRentGbp = getRentForBand(cell, rentBedrooms);
    const withinBudget = isWithinRentBudget(activeRentGbp, maxRentGbp);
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
const REACHABLE_OPACITY = { commute: 0.74, rent: 0.8 } as const;

/**
 * Reduce fill opacity for routable cells beyond the active commute cutoff so
 * the isochrone boundary stays clear while preserving the colour ramp.
 */
export const BEYOND_CUTOFF_OPACITY = { commute: 0.42, rent: 0.44 } as const;

/**
 * Style cells without a route. The dark outline separates them from the ramps
 * without relying on colour vision.
 */
export const UNREACHABLE_FILL: HexFillStyle = {
  color: "#64748b",
  opacity: 0.5,
  outline: "#475569",
};

/** Style routable cells that the rent filter excludes. */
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

const IS_UNREACHABLE: ExpressionSpecification = [
  "<",
  ["get", "activeMins"],
  0,
];

interface HexStateValues {
  readonly unreachable: ExpressionSpecification | string | number;
  readonly noRent: ExpressionSpecification | string | number;
  readonly rentExcluded: ExpressionSpecification | string | number;
  readonly routable: ExpressionSpecification | string | number;
}

/**
 * Pick a value per cell state. Genuinely unreachable cells (activeMins < 0)
 * take precedence so they look the same in both overlays whatever their rent.
 */
function matchHexState(
  overlayMode: MapOverlayMode,
  values: HexStateValues,
): ExpressionSpecification {
  return [
    "case",
    IS_UNREACHABLE,
    values.unreachable,
    ...(overlayMode === "rent"
      ? [["==", ["get", "medianRentGbp"], 0], values.noRent]
      : []),
    ["!", ["get", "withinBudget"]],
    values.rentExcluded,
    values.routable,
  ] as ExpressionSpecification;
}

/**
 * Build the MapLibre fill-color expression for either Commute Time or Rent Band.
 */
export function getHexFillColorExpression(
  overlayMode: MapOverlayMode,
): ExpressionSpecification {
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
      : ([
          "interpolate",
          ["linear"],
          ["get", "activeMins"],
          ...COMMUTE_RAMP_STOPS.flatMap((stop) => [stop.minutes, stop.color]),
        ] as ExpressionSpecification);
  return matchHexState(overlayMode, {
    unreachable: UNREACHABLE_FILL.color,
    noRent: NO_RENT_FILL.color,
    rentExcluded: RENT_EXCLUDED_FILL.color,
    routable: ramp,
  });
}

/**
 * Build the MapLibre fill-opacity expression that keeps within-cutoff hexes
 * vivid, dims routable hexes beyond the cutoff, and mutes unreachable and
 * rent-excluded hexes.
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
    noRent: routableOpacity,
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
