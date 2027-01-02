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
import {
  SCALES,
  STEP_COLOURS,
  labelSteps,
  type FigureScale,
} from "./figureScales";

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
  /** Whether the area meets every limit, as the count of areas that fit does. */
  readonly fits: boolean;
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
  "fits",
  "fragilityMins",
  "medianRentGbp",
  "totalGbp",
  "crimeRatePer1k",
  "aspect",
] as const satisfies readonly (keyof HexFeatureProperties)[];

/** One of the figures that a colour rule can read. */
export type HexColourKey = (typeof HEX_COLOUR_KEYS)[number];

const OVERLAY_COLOUR_KEYS: Readonly<
  Record<Exclude<MapOverlayMode, AspectKey>, readonly HexColourKey[]>
> = {
  commute: ["activeMins", "fits"],
  rent: ["activeMins", "fits", "medianRentGbp"],
  total: ["activeMins", "fits", "totalGbp"],
  crime: ["activeMins", "fits", "crimeRatePer1k"],
  fragility: ["activeMins", "fits", "fragilityMins"],
};

const ASPECT_COLOUR_KEYS: readonly HexColourKey[] = [
  "activeMins",
  "fits",
  "aspect",
];

/**
 * Return the figures that this overlay's colours actually read. The map only
 * needs the ones for the overlay on show; the rest can wait until a colour
 * starts reading them. `activeMins` decides whether an area is drawn at all
 * and `fits` decides how vivid it is, in every overlay.
 */
export function getHexColourKeys(
  overlayMode: MapOverlayMode,
): readonly HexColourKey[] {
  return isAspect(overlayMode)
    ? ASPECT_COLOUR_KEYS
    : OVERLAY_COLOUR_KEYS[overlayMode];
}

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

/** Raw cells and filter options backing a lazy HexFeatureProperties list. */
export interface HexPropertiesSource {
  readonly cells: readonly HexCommuteCell[];
  readonly options: BuildHexPropertiesOptions;
}

const hexPropertiesSources = new WeakMap<
  readonly HexFeatureProperties[],
  HexPropertiesSource
>();

/** Return the backing cells and options when a list was built lazily. */
export function getHexPropertiesSource(
  hexes: readonly HexFeatureProperties[],
): HexPropertiesSource | undefined {
  return hexPropertiesSources.get(hexes);
}

/** Build the map feature properties for one H3 commute cell. */
export function buildHexProperty(
  cell: HexCommuteCell,
  options: BuildHexPropertiesOptions,
  rentBedrooms: RentBedroomBand = options.rentBedrooms ??
    DEFAULT_RENT_BEDROOM_BAND,
): HexFeatureProperties {
  const active = getModeMinutes(cell, options.mode);
  const activeRentGbp = getRentForBand(cell, rentBedrooms);
  const fits =
    active !== null &&
    active <= options.maxCutoffMins &&
    isWithinRentBudget(activeRentGbp, options.maxRentGbp) &&
    meetsOtherLimits(cell, options);
  const fragilityMins =
    cell.scheduledMins !== null && cell.p90Mins !== null
      ? Math.max(0, cell.p90Mins - cell.scheduledMins)
      : -1;

  return {
    h3Index: cell.h3Index,
    activeMins: active ?? -1,
    fits,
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
    // The engine gives the map only the nearest station, not the route's.
    bestStationName: cell.bestStationName || cell.nearestStationName,
    walkMins: cell.walkMins ?? cell.nearestStationMins,
    ...(cell.accessMode ? { accessMode: cell.accessMode } : {}),
    pinAMins: cell.pinAMins ?? -1,
    pinBMins: cell.pinBMins ?? -1,
  };
}

/**
 * Work out what the map shows for each H3 commute cell.
 */
export function buildHexProperties(
  cells: readonly HexCommuteCell[],
  options: BuildHexPropertiesOptions,
): HexFeatureProperties[] {
  const rentBedrooms = options.rentBedrooms ?? DEFAULT_RENT_BEDROOM_BAND;
  return cells.map((cell) => buildHexProperty(cell, options, rentBedrooms));
}

function parseArrayIndex(prop: string | symbol, length: number): number {
  if (typeof prop !== "string") return -1;
  const index = Number(prop);
  return Number.isInteger(index) &&
    index >= 0 &&
    index < length &&
    String(index) === prop
    ? index
    : -1;
}

/**
 * Return a read-only array view over cells that materialises each
 * HexFeatureProperties object only if read by index or iterated, letting
 * HexShapes read cells directly without allocating 32k objects per tick.
 */
export function createLazyHexProperties(
  cells: readonly HexCommuteCell[],
  options: BuildHexPropertiesOptions,
): readonly HexFeatureProperties[] {
  if (cells.length === 0) return [];
  const rentBedrooms = options.rentBedrooms ?? DEFAULT_RENT_BEDROOM_BAND;
  const view = new Proxy([] as HexFeatureProperties[], {
    get(target, prop, receiver) {
      if (prop === "length") return cells.length;
      if (prop === Symbol.iterator) {
        return function* () {
          for (let i = 0; i < cells.length; i++) {
            yield buildHexProperty(cells[i]!, options, rentBedrooms);
          }
        };
      }
      const index = parseArrayIndex(prop, cells.length);
      if (index !== -1) {
        return buildHexProperty(cells[index]!, options, rentBedrooms);
      }
      return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
      if (parseArrayIndex(prop, cells.length) !== -1) return true;
      return Reflect.has(target, prop);
    },
    ownKeys() {
      const keys = new Array<string>(cells.length + 1);
      for (let i = 0; i < cells.length; i++) keys[i] = String(i);
      keys[cells.length] = "length";
      return keys;
    },
    getOwnPropertyDescriptor(target, prop) {
      if (prop === "length") {
        return {
          value: cells.length,
          writable: true,
          enumerable: false,
          configurable: false,
        };
      }
      const index = parseArrayIndex(prop, cells.length);
      if (index !== -1) {
        return {
          value: buildHexProperty(cells[index]!, options, rentBedrooms),
          writable: false,
          enumerable: true,
          configurable: true,
        };
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  hexPropertiesSources.set(view, { cells, options });
  return view;
}

export interface HexLayerFlags {
  readonly lacksFigures: boolean;
  readonly hasOutside: boolean;
  readonly isOutlined: boolean;
}

/**
 * Scan cells once with early exit to determine legend and outline flags
 * without allocating HexFeatureProperties objects.
 */
export function scanHexFlags(
  cells: readonly HexCommuteCell[],
  options: BuildHexPropertiesOptions,
  checkOutline: boolean,
): HexLayerFlags {
  const { mode, maxCutoffMins, maxRentGbp, readAspect } = options;
  const rentBedrooms = options.rentBedrooms ?? DEFAULT_RENT_BEDROOM_BAND;
  const uncappedRent = maxRentGbp >= MAX_RENT_UNCAPPED_GBP;
  const maxCrime =
    (options.hasCrime ?? true) &&
    options.maxCrimePer1k !== null &&
    options.maxCrimePer1k !== undefined
      ? options.maxCrimePer1k
      : null;
  const allowedAreas = options.allowedAreas ?? null;
  const needLacks = readAspect !== undefined;
  let lacksFigures = false;
  let hasOutside = false;
  let isOutlined = false;

  for (let i = 0; i < cells.length; i++) {
    if ((!needLacks || lacksFigures) && hasOutside && (!checkOutline || isOutlined)) {
      break;
    }
    const cell = cells[i]!;
    const active = getModeMinutes(cell, mode);
    if (active === null) continue;
    const reachable = active >= 0;
    if (needLacks && !lacksFigures && reachable && readAspect(cell.h3Index) === -1) {
      lacksFigures = true;
    }
    if (!hasOutside || (checkOutline && !isOutlined)) {
      let fits = active <= maxCutoffMins;
      if (fits && !uncappedRent) {
        const rent = getRentForBand(cell, rentBedrooms);
        fits = rent > 0 && rent <= maxRentGbp;
      }
      if (fits && maxCrime !== null) {
        const rate = cell.crimeRatePer1k ?? 0;
        fits = Number.isFinite(rate) && rate > 0 && rate <= maxCrime;
      }
      if (fits && allowedAreas !== null) {
        fits = allowedAreas.has(cell.h3Index);
      }
      if (fits) {
        if (checkOutline) isOutlined = true;
      } else if (reachable) {
        hasOutside = true;
      }
    }
  }

  return { lacksFigures, hasOutside, isOutlined };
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
  const uncappedRent = maxRentGbp >= MAX_RENT_UNCAPPED_GBP;
  const checkCrime = hasCrime && maxCrimePer1k !== null;

  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i]!;
    const activeRentGbp = getRentForBand(cell, rentBedrooms);
    if (!uncappedRent && (activeRentGbp <= 0 || activeRentGbp > maxRentGbp)) {
      continue;
    }
    if (checkCrime) {
      const rate = cell.crimeRatePer1k ?? 0;
      if (!Number.isFinite(rate) || rate <= 0 || rate > maxCrimePer1k) {
        continue;
      }
    }
    if (allowedAreas !== null && !allowedAreas.has(cell.h3Index)) {
      continue;
    }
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

const [BEST, GOOD, MIDDLE, POOR, WORST] = STEP_COLOURS;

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
  { minutes: 5, color: "#0f3268" },
  { minutes: 15, color: BEST, legendLabel: "15 min" },
  { minutes: 30, color: GOOD, legendLabel: "30 min" },
  { minutes: 45, color: MIDDLE, legendLabel: "45 min" },
  { minutes: 60, color: POOR, legendLabel: "60 min" },
  { minutes: 75, color: WORST, legendLabel: "75+ min" },
  { minutes: 90, color: "#660f26" },
  { minutes: 120, color: "#380c26" },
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
export const REACHABLE_OPACITY = {
  commute: 0.74,
  rent: 0.8,
  total: 0.8,
  crime: 0.78,
  fragility: 0.78,
} as const;

/** Dark enough to stand out from every map colour without relying on hue. */
export const FIT_LINE_COLOUR = "#393e43";

/**
 * Keep the colours of areas outside a limit, as they show how far over it each
 * one is, but faint enough that the areas that fit stand out.
 */
export const OUTSIDE_OPACITY = 0.2;

/**
 * Style cells without a route. The dark outline separates them from the ramps
 * without relying on colour vision.
 */
export const UNREACHABLE_FILL: HexFillStyle = {
  color: "#64748b",
  opacity: 0.5,
  outline: "#475569",
};

/**
 * Style routable cells without the figure that the map shows. It is much paler
 * than the blend from blue to green, which a darker purple looks like to
 * colour-blind people. Areas outside a limit don't fade, as a fainter purple
 * comes close to the colour for areas outside the limits.
 */
export const NO_RENT_FILL: HexFillStyle = {
  color: "#d6c1ff",
  opacity: 0.85,
  outline: LIGHT_OUTLINE,
};
export const NO_TOTAL_FILL = NO_RENT_FILL;
export const NO_CRIME_FILL = NO_RENT_FILL;
export const NO_ASPECT_FILL = NO_RENT_FILL;
export const NO_FRAGILITY_FILL = NO_RENT_FILL;

export const RENT_LEGEND_STOPS: readonly {
  readonly label: string;
  readonly color: string;
}[] = [
  { label: "\u00a31.3k", color: BEST },
  { label: "\u00a31.8k", color: GOOD },
  { label: "\u00a32.3k", color: MIDDLE },
  { label: "\u00a32.8k", color: POOR },
  { label: "\u00a33.3k+", color: WORST },
];

/**
 * Spread the colours over typical totals, from about the cheapest twentieth of
 * one-bedroom areas to the dearest twentieth of three-bedroom ones.
 */
const TOTAL_RAMP_STOPS = [
  { gbp: 1700, color: BEST, label: "\u00a31.7k" },
  { gbp: 2000, color: GOOD, label: "\u00a32k" },
  { gbp: 2400, color: MIDDLE, label: "\u00a32.4k" },
  { gbp: 2900, color: POOR, label: "\u00a32.9k" },
  { gbp: 3500, color: WORST, label: "\u00a33.5k+" },
] as const;

export const TOTAL_LEGEND_STOPS: readonly {
  readonly label: string;
  readonly color: string;
}[] = TOTAL_RAMP_STOPS;

const pairWithColours = (labels: readonly string[]) =>
  labels.map((label, i) => ({ label, color: STEP_COLOURS[i]! }));

export const CRIME_LEGEND_STOPS = pairWithColours(labelSteps(SCALES.crime));

export const getAspectLegendStops = (key: AspectKey) =>
  pairWithColours(ASPECT_SCALES[key].labels);

/**
 * Give each step one colour, without blending, so that an area looks the same
 * as the dot in its details.
 */
function colourSteps(
  { starts, moreIsBetter }: FigureScale,
  input: ExpressionSpecification,
): ExpressionSpecification {
  const [first, ...rest] = moreIsBetter
    ? [...STEP_COLOURS].reverse()
    : STEP_COLOURS;
  // The map needs these to rise, but the best figure can be the highest.
  const rising = moreIsBetter ? [...starts].reverse() : starts;
  return [
    "step",
    input,
    first,
    ...rising.flatMap((start, i) => [start, rest[i]]),
  ] as ExpressionSpecification;
}

interface FragilityRampStop {
  readonly mins: number;
  readonly color: string;
  readonly legendLabel: string;
}

const FRAGILITY_RAMP_STOPS: readonly FragilityRampStop[] = [
  { mins: 0, color: BEST, legendLabel: "0 min" },
  { mins: 5, color: GOOD, legendLabel: "5 min" },
  { mins: 10, color: MIDDLE, legendLabel: "10 min" },
  { mins: 15, color: POOR, legendLabel: "15 min" },
  { mins: 25, color: WORST, legendLabel: "25+ min" },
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
  rent: ["==", figure("medianRentGbp"), 0],
  crime: ["==", figure("crimeRatePer1k"), 0],
  total: ["==", figure("totalGbp"), 0],
  fragility: ["<", figure("fragilityMins"), 0],
  aspect: ["<", figure("aspect"), 0],
};

interface HexStateValues {
  readonly unreachable: ExpressionSpecification | string | number;
  readonly noData: ExpressionSpecification | string | number;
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
  const isMissing = MISSING[isAspect(overlayMode) ? "aspect" : overlayMode];
  return [
    "case",
    IS_UNREACHABLE,
    values.unreachable,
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
    ? colourSteps(ASPECT_SCALES[overlayMode].scale, figure("aspect"))
    : overlayMode === "rent"
      ? [
          "interpolate",
          ["linear"],
          figure("medianRentGbp"),
          1250,
          BEST,
          1750,
          GOOD,
          2250,
          MIDDLE,
          2750,
          POOR,
          3350,
          WORST,
        ]
      : overlayMode === "crime"
        ? colourSteps(SCALES.crime, figure("crimeRatePer1k"))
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
    noData: NO_RENT_FILL.color,
    routable: ramp,
  });
  return unlessHidden("transparent", color);
}

/**
 * Build the MapLibre fill-opacity expression that keeps hexes within every
 * limit vivid, and makes the rest pale.
 */
export function getHexFillOpacityExpression(
  overlayMode: MapOverlayMode,
): ExpressionSpecification {
  const look = isAspect(overlayMode) ? "crime" : overlayMode;
  const opacity = matchHexState(overlayMode, {
    unreachable: UNREACHABLE_FILL.opacity,
    noData: NO_RENT_FILL.opacity,
    routable: ["case", figure("fits"), REACHABLE_OPACITY[look], OUTSIDE_OPACITY],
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
