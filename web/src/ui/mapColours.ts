/** Work out what the map key says about each colour, apart from drawing it. */
import {
  ASPECT_KEYS,
  isAspect,
  lacksAspect,
} from "../map/areaAspects";
import { NO_TOTALS_TITLE, lacksTotals } from "../map/areaLimits";
import { ASPECT_SCALES } from "../map/aspectScales";
import {
  COMMUTE_LEGEND_STOPS,
  CRIME_LEGEND_STOPS,
  FRAGILITY_LEGEND_STOPS,
  NO_ASPECT_FILL,
  NO_CRIME_FILL,
  NO_FRAGILITY_FILL,
  NO_RENT_FILL,
  NO_TOTAL_FILL,
  RENT_LEGEND_STOPS,
  TOTAL_LEGEND_STOPS,
  getAspectLegendStops,
  type HexFillStyle,
  type MapOverlayMode,
} from "../map/hexLayer";
import type { AppState } from "../state/appState";
import {
  findSchoolKey,
  formatRentBedroomShortLabel,
  isHomebound,
} from "../worker/types";
import { notes } from "./figureInfo";

export interface ColourKey {
  readonly title: string;
  readonly note: string;
  readonly stops: readonly { readonly label: string; readonly color: string }[];
  /** Whether the map shows a few colours, without blending between them. */
  readonly inSteps?: boolean;
  /** What areas without a figure look like, if the map can show any. */
  readonly missing?: readonly [label: string, fill: HexFillStyle];
}

/** The colours with a button each, as the row has no room for them all. */
export const MAIN_COLOURS = ["commute", "rent", "total", "crime"] as const;
/** The rest, which share a menu. */
export const MORE_COLOURS = ["fragility", ...ASPECT_KEYS] as const;

const NAMES = {
  commute: "Commute",
  rent: "Rent",
  total: "Total cost",
  crime: "Crime",
  fragility: "Delay risk",
} as const;

export const nameColour = (colour: MapOverlayMode): string =>
  isAspect(colour) ? ASPECT_SCALES[colour].name : NAMES[colour];

/** Say why the data can't show a colour, or return "" if it can. */
export function findColourProblem(
  colour: MapOverlayMode,
  { hasCrime, areaFigures, schoolKey }: AppState,
): string {
  if (colour === "crime" && !hasCrime) {
    return "Crime data unavailable in this snapshot";
  }
  if (colour === "total" && lacksTotals(areaFigures)) return NO_TOTALS_TITLE;
  return isAspect(colour) && lacksAspect(areaFigures, colour, schoolKey)
    ? `${nameColour(colour)} unavailable in this snapshot`
    : "";
}

/**
 * Describe one colour: its title, scale, explanation and missing figures. An
 * aspect names those only if the map shows some, as few areas lack one.
 */
export function describeColour(
  colour: MapOverlayMode,
  state: AppState,
  lacksFigures: boolean,
): ColourKey {
  if (isAspect(colour)) {
    const { title, note, missing } = ASPECT_SCALES[colour];
    const { areaFigures, schoolKey } = state;
    return {
      title: title(
        findSchoolKey(areaFigures?.schoolWalkMins, schoolKey) ?? schoolKey,
      ),
      note,
      stops: getAspectLegendStops(colour),
      inSteps: true,
      ...(lacksFigures ? { missing: [missing, NO_ASPECT_FILL] } : {}),
    };
  }
  const beds =
    state.rentBedrooms === "all"
      ? "All-sizes"
      : formatRentBedroomShortLabel(state.rentBedrooms);
  const home = isHomebound(state.trip);
  const keys: Record<typeof colour, ColourKey> = {
    commute: {
      title: state.coupleMode
        ? `Longer of your two commutes${home ? " home" : ""}`
        : `Time ${home ? "home from" : "to"} ${state.pinA.label}`,
      note: notes.commute,
      stops: COMMUTE_LEGEND_STOPS,
    },
    rent: {
      title: `${beds} rent a month`,
      note: notes.rent,
      stops: RENT_LEGEND_STOPS,
      missing: ["No rent figure", NO_RENT_FILL],
    },
    total: {
      title: `${beds} rent, council tax and travel a month`,
      note: notes.areaTotal,
      stops: TOTAL_LEGEND_STOPS,
      ...(state.areaLimits.maxTotal === undefined
        ? { missing: ["Total not known", NO_TOTAL_FILL] }
        : {}),
    },
    crime: {
      title: "Crimes a year for every 1,000 residents",
      note: notes.crime,
      stops: CRIME_LEGEND_STOPS,
      inSteps: true,
      ...(state.hasCrime && state.maxCrimePer1k !== null
        ? {}
        : { missing: ["No crime figure", NO_CRIME_FILL] }),
    },
    fragility: {
      title: "Minutes a bad day adds",
      note: notes.fragility,
      stops: FRAGILITY_LEGEND_STOPS,
      missing: ["Not known", NO_FRAGILITY_FILL],
    },
  };
  return keys[colour];
}
