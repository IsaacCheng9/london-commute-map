import type { ExpressionSpecification } from "maplibre-gl";
import {
  DEFAULT_RENT_BEDROOM_BAND,
  getModeMinutes,
  getRentForBand,
  type HexCommuteCell,
  type ReliabilityMode,
  type RentBedroomBand,
  type ResolvedAccessMode,
  type SchoolKey,
} from "../worker/types";
import { isAspect, type AspectKey } from "./areaAspects";
import { ASPECT_SCALES } from "./aspectScales";

export type MapOverlayMode =
  | "commute"
  | "rent"
  | "total"
  | "crime"
  | "fragility"
  | AspectKey;

/**
 * Rent slider ceiling at or above which the upper rent filter is disabled.
 */
export const MAX_RENT_UNCAPPED_GBP = 4000;

/**
 * Preset maximum residential crime caps (offences per 1,000 residents/year).
 */
export const MAX_CRIME_FILTER_OPTIONS = [50, 80, 110] as const;

export function isWithinRentBudget(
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

/** The limits other than on time and rent. */
export interface OtherLimits {
  readonly maxCrimePer1k?: number | null;
  readonly hasCrime?: boolean;
  /** Areas that meet the area limits, or null for no limit. */
  readonly allowedAreas?: ReadonlySet<string> | null;
}

/** Return whether a cell meets the limits other than on time and rent. */
export const meetsOtherLimits = (
  cell: HexCommuteCell,
  { maxCrimePer1k, hasCrime, allowedAreas }: OtherLimits,
): boolean =>
  isWithinCrimeLimit(cell.crimeRatePer1k, maxCrimePer1k, hasCrime) &&
  (allowedAreas?.has(cell.h3Index) ?? true);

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
  /** The figure for the aspect that the colours show, or -1 if unknown. */
  readonly aspect?: number;
  /** The kind of school it is for, if it is a walk to one. */
  readonly schoolKey?: SchoolKey;
  readonly bestStationName?: string;
  readonly walkMins?: number;
  readonly accessMode?: ResolvedAccessMode;
  readonly pinAMins?: number;
  readonly pinBMins?: number;
}

/** Figures that decide a hexagon's colours, which the map keeps for each one. */
export const HEX_COLOUR_KEYS = [
  "activeMins",
  "reachable",
  "withinBudget",
  "withinAreaLimits",
  "fragilityMins",
  "medianRentGbp",
  "totalGbp",
  "crimeRatePer1k",
  "aspect",
] as const satisfies readonly (keyof HexFeatureProperties)[];

/** Read one of those figures in a colour rule. */
const figure = (
  key: (typeof HEX_COLOUR_KEYS)[number],
): ExpressionSpecification => ["feature-state", key];

export interface ReachabilitySummary {
  readonly totalHexes: number;
  readonly reachableHexes: number;
  readonly affordableHexes: number;
}

export interface BuildHexPropertiesOptions extends OtherLimits {
  readonly mode: ReliabilityMode;
  readonly maxCutoffMins: number;
  readonly maxRentGbp: number;
  readonly rentBedrooms?: RentBedroomBand;
  /** Monthly total by area where known, or null until worked out. */
  readonly areaTotals?: ReadonlyMap<string, number> | null;
  /** Areas where a season ticket or weekly cap may make the total less. */
  readonly upTo?: ReadonlySet<string>;
  /** Look up the chosen aspect, if the colours show one. */
  readonly readAspect?: (h3Index: string) => number;
  readonly schoolKey?: SchoolKey;
}

/**
 * Work out what the map shows for each H3 commute cell.
 */
export function buildHexProperties(
  cells: readonly HexCommuteCell[],
  options: BuildHexPropertiesOptions,
): HexFeatureProperties[] {
  const rentBedrooms = options.rentBedrooms ?? DEFAULT_RENT_BEDROOM_BAND;

  return cells.map((cell) => {
    const active = getModeMinutes(cell, options.mode);
    const reachable = active !== null && active <= options.maxCutoffMins;
    const activeRentGbp = getRentForBand(cell, rentBedrooms);
    const withinAreaLimits = meetsOtherLimits(cell, options);
    const withinBudget =
      isWithinRentBudget(activeRentGbp, options.maxRentGbp) && withinAreaLimits;
    const fragilityMins =
      cell.scheduledMins !== null && cell.p90Mins !== null
        ? Math.max(0, cell.p90Mins - cell.scheduledMins)
        : -1;

    return {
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
      aspect: options.readAspect?.(cell.h3Index),
      schoolKey: options.schoolKey,
      bestStationName: cell.bestStationName,
      walkMins: cell.walkMins,
      ...(cell.accessMode ? { accessMode: cell.accessMode } : {}),
      pinAMins: cell.pinAMins ?? -1,
      pinBMins: cell.pinBMins ?? -1,
    };
  });
}

/** Count the areas that meet the commute, rent, crime and area limits. */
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
  let affordableHexes = 0;

  for (const cell of cells) {
    const activeRentGbp = getRentForBand(cell, rentBedrooms);
    const withinBudget =
      isWithinRentBudget(activeRentGbp, maxRentGbp) &&
      meetsOtherLimits(cell, { maxCrimePer1k, hasCrime, allowedAreas });
    if (!withinBudget) continue;
    if (activeRentGbp > 0) affordableHexes += 1;

    const active = getModeMinutes(cell, mode);
    if (active !== null && active <= maxCutoffMins) {
      reachableHexes += 1;
    }
  }

  return {
    totalHexes: cells.length,
    reachableHexes,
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
  { minutes: 15, color: "#0f6ea8", legendLabel: "15 min" },
  { minutes: 30, color: "#3ab05b", legendLabel: "30 min" },
  { minutes: 45, color: "#eab932", legendLabel: "45 min" },
  { minutes: 60, color: "#e87030", legendLabel: "60 min" },
  { minutes: 75, color: "#c23232", legendLabel: "75+ min" },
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

/** Style routable cells without a figure for the chosen aspect. */
export const NO_ASPECT_FILL = NO_CRIME_FILL;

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

/** Reuse the crime colours, the clearest here to people who are colour-blind. */
export const getAspectLegendStops = (key: AspectKey) =>
  ASPECT_SCALES[key].stops.map(([value, label], i) => ({
    value,
    label,
    color: CRIME_RAMP_STOPS[i]!.color,
  }));

interface FragilityRampStop {
  readonly mins: number;
  readonly color: string;
  readonly legendLabel: string;
}

const FRAGILITY_RAMP_STOPS: readonly FragilityRampStop[] = [
  { mins: 0, color: "#2a9d8f", legendLabel: "0 min" },
  { mins: 5, color: "#74b47e", legendLabel: "5 min" },
  { mins: 10, color: "#e6b34a", legendLabel: "10 min" },
  { mins: 15, color: "#e76f51", legendLabel: "15 min" },
  { mins: 25, color: "#9b1d36", legendLabel: "25+ min" },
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
  figure("activeMins"),
  0,
];

/** Draw nothing for a shape without figures, which the map keeps for later. */
const unlessHidden = (
  nothing: string | number,
  value: ExpressionSpecification,
): ExpressionSpecification => [
  "case",
  ["==", figure("activeMins"), null],
  nothing,
  value,
];

/** Tell which areas lack the figure that a colour shows. */
const MISSING: Readonly<Record<string, ExpressionSpecification>> = {
  crime: ["==", figure("crimeRatePer1k"), 0],
  total: ["==", figure("totalGbp"), 0],
  fragility: ["<", figure("fragilityMins"), 0],
  aspect: ["<", figure("aspect"), 0],
};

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
      ["!", figure("withinAreaLimits")],
      values.rentExcluded,
      ["==", figure("medianRentGbp"), 0],
      values.noData,
      ["!", figure("withinBudget")],
      values.rentExcluded,
      values.routable,
    ] as ExpressionSpecification;
  }
  const isMissing = MISSING[isAspect(overlayMode) ? "aspect" : overlayMode];
  return [
    "case",
    IS_UNREACHABLE,
    values.unreachable,
    ["!", figure("withinBudget")],
    values.rentExcluded,
    ...(isMissing ? [isMissing, values.noData] : []),
    values.routable,
  ] as ExpressionSpecification;
}

/**
 * Build the MapLibre fill-color expression for Commute Time, Rent Band, Total
 * Cost, Residential Crime Rate, Reliability Fragility, or an aspect.
 */
export function getHexFillColorExpression(
  overlayMode: MapOverlayMode,
): ExpressionSpecification {
  const commuteRamp = [
    "interpolate",
    ["linear"],
    figure("activeMins"),
    ...COMMUTE_RAMP_STOPS.flatMap((stop) => [stop.minutes, stop.color]),
  ] as ExpressionSpecification;
  const ramp: ExpressionSpecification = isAspect(overlayMode)
    ? ([
        "interpolate",
        ["linear"],
        figure("aspect"),
        // The map needs these to rise, but the best figure can be the highest.
        ...getAspectLegendStops(overlayMode)
          .sort((a, b) => a.value - b.value)
          .flatMap((stop) => [stop.value, stop.color]),
      ] as ExpressionSpecification)
    : overlayMode === "rent"
      ? [
          "interpolate",
          ["linear"],
          figure("medianRentGbp"),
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
            figure("crimeRatePer1k"),
            ...CRIME_RAMP_STOPS.flatMap((stop) => [stop.ratePer1k, stop.color]),
          ] as ExpressionSpecification)
        : overlayMode === "fragility"
          ? ([
              "interpolate",
              ["linear"],
              figure("fragilityMins"),
              ...FRAGILITY_RAMP_STOPS.flatMap((stop) => [
                stop.mins,
                stop.color,
              ]),
            ] as ExpressionSpecification)
          : overlayMode === "total"
            ? ([
                "case",
                // Keep showing commutes until the totals are worked out.
                ["<", figure("totalGbp"), 0],
                commuteRamp,
                [
                  "interpolate",
                  ["linear"],
                  figure("totalGbp"),
                  ...TOTAL_RAMP_STOPS.flatMap((stop) => [stop.gbp, stop.color]),
                ],
              ] as ExpressionSpecification)
            : commuteRamp;
  const color = matchHexState(overlayMode, {
    unreachable: UNREACHABLE_FILL.color,
    noData:
      overlayMode === "crime" || isAspect(overlayMode)
        ? NO_CRIME_FILL.color
        : overlayMode === "fragility"
          ? NO_FRAGILITY_FILL.color
          : overlayMode === "total"
            ? NO_TOTAL_FILL.color
            : NO_RENT_FILL.color,
    rentExcluded: RENT_EXCLUDED_FILL.color,
    routable: ramp,
  });
  return unlessHidden("transparent", color);
}

/**
 * Build the MapLibre fill-opacity expression that keeps within-cutoff hexes
 * vivid, dims routable hexes beyond the cutoff, and mutes unreachable and
 * excluded hexes.
 */
export function getHexFillOpacityExpression(
  overlayMode: MapOverlayMode,
): ExpressionSpecification {
  const look = isAspect(overlayMode) ? "crime" : overlayMode;
  const routableOpacity: ExpressionSpecification = [
    "case",
    figure("reachable"),
    REACHABLE_OPACITY[look],
    BEYOND_CUTOFF_OPACITY[look],
  ];
  const opacity = matchHexState(overlayMode, {
    unreachable: UNREACHABLE_FILL.opacity,
    noData: routableOpacity,
    rentExcluded: RENT_EXCLUDED_FILL.opacity,
    routable: routableOpacity,
  });
  return unlessHidden(0, opacity);
}

/**
 * Build the MapLibre fill-outline-color expression shared by both overlays.
 * Reserve the dark outline for genuinely unreachable cells.
 */
export function getHexOutlineColorExpression(): ExpressionSpecification {
  return unlessHidden("transparent", [
    "case",
    IS_UNREACHABLE,
    UNREACHABLE_FILL.outline,
    LIGHT_OUTLINE,
  ]);
}
