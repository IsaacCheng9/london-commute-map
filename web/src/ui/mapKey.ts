/** Say what the map's colours mean, and let people choose what they show. */
import {
  AREA_LIMIT_KEYS,
  NO_TOTALS_TITLE,
  findLimitColumn,
  lacksTotals,
} from "../map/areaLimits";
import {
  COMMUTE_LEGEND_STOPS,
  CRIME_LEGEND_STOPS,
  FRAGILITY_LEGEND_STOPS,
  MAX_RENT_UNCAPPED_GBP,
  NO_CRIME_FILL,
  NO_FRAGILITY_FILL,
  NO_RENT_FILL,
  NO_TOTAL_FILL,
  RENT_EXCLUDED_FILL,
  RENT_LEGEND_STOPS,
  TOTAL_LEGEND_STOPS,
  UNREACHABLE_FILL,
  type HexFillStyle,
  type MapOverlayMode,
  type ReachabilitySummary,
} from "../map/hexLayer";
import type { AppState } from "../state/appState";
import { readPrivate, savePrivate } from "../state/currentHome";
import {
  RELIABILITY_MODES,
  formatRentBedroomShortLabel,
  isHomebound,
  type ReliabilityMode,
} from "../worker/types";
import { dayText, explain, notes } from "./figureInfo";

const AREA_OPENED_STORAGE_KEY = "lcm.areaOpened.v1";

/** Each colour choice: its button, scale and explanation. */
const COLOURS = {
  commute: ["Commute", COMMUTE_LEGEND_STOPS, notes.commute],
  rent: ["Rent", RENT_LEGEND_STOPS, notes.rent],
  total: ["Total cost", TOTAL_LEGEND_STOPS, notes.areaTotal],
  crime: ["Crime", CRIME_LEGEND_STOPS, notes.crime],
  fragility: ["Delay risk", FRAGILITY_LEGEND_STOPS, notes.fragility],
} as const;

function describeColours(colour: MapOverlayMode, state: AppState): string {
  const beds =
    state.rentBedrooms === "all"
      ? "All-sizes"
      : formatRentBedroomShortLabel(state.rentBedrooms);
  const home = isHomebound(state.trip);
  return {
    commute: state.coupleMode
      ? `Longer of your two commutes${home ? " home" : ""}`
      : `Time ${home ? "home from" : "to"} ${state.pinA.label}`,
    rent: `${beds} rent a month`,
    total: `${beds} rent, council tax and travel a month`,
    crime: "Crimes a year for every 1,000 residents",
    fragility: "Minutes a bad day adds",
  }[colour];
}

/** Return whether any limit greys areas out, ignoring any the data cannot test. */
export function findLimits(state: AppState): {
  readonly crime: boolean;
  readonly any: boolean;
} {
  const rent = state.maxRentGbp < MAX_RENT_UNCAPPED_GBP;
  const crime = state.hasCrime && state.maxCrimePer1k !== null;
  const area = AREA_LIMIT_KEYS.some(
    (key) =>
      state.areaLimits[key] !== undefined &&
      state.areaFigures &&
      findLimitColumn(state.areaFigures, key, state.schoolKey),
  );
  return { crime, any: rent || crime || area };
}

export class MapKey {
  private readonly buttons = new Map<MapOverlayMode, HTMLButtonElement>();
  private readonly title = document.createElement("h2");
  private readonly info: HTMLButtonElement;
  private readonly day = document.createElement("select");
  private readonly bar = document.createElement("div");
  private readonly labels = document.createElement("div");
  private readonly keys = document.createElement("div");
  private readonly line = document.createElement("p");
  private areaOpened = readPrivate(AREA_OPENED_STORAGE_KEY) !== null;

  constructor(
    root: HTMLElement,
    onColour: (colour: MapOverlayMode) => void,
    onDay: (mode: ReliabilityMode) => void,
  ) {
    root.classList.add("map-key");
    root.setAttribute("aria-label", "Map colours");
    const colours = document.createElement("div");
    colours.className = "segmented-control map-key__colours";
    colours.setAttribute("role", "group");
    colours.setAttribute("aria-label", "Colour the map by");
    for (const colour of Object.keys(COLOURS) as MapOverlayMode[]) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "segmented-control__btn";
      button.dataset.overlayMode = colour;
      button.textContent = COLOURS[colour][0];
      button.addEventListener("click", () => onColour(colour));
      this.buttons.set(colour, button);
      colours.append(button);
    }
    this.title.className = "map-key__title";
    this.day.className = "map-key__day";
    this.day.setAttribute("aria-label", "Kind of day");
    this.day.append(
      ...RELIABILITY_MODES.map((mode) => new Option(dayText[mode][0], mode)),
    );
    this.day.addEventListener("change", () =>
      onDay(this.day.value as ReliabilityMode),
    );
    const row = document.createElement("div");
    row.className = "map-key__row";
    row.append(this.title);
    // Keep one button beside the title, so that an open explanation and its
    // focus last through refreshes.
    this.info = explain(row, notes.commute, "");
    row.append(this.day);
    this.bar.className = "legend-bar";
    this.labels.className = "legend-labels";
    this.keys.className = "legend-keys";
    this.line.className = "map-key__line";
    root.append(colours, row, this.bar, this.labels, this.keys, this.line);
  }

  public update(
    state: AppState,
    summary: ReachabilitySummary,
    drawn: {
      readonly drawnMode: ReliabilityMode;
      readonly totalsDrawn: boolean;
    },
  ): void {
    for (const [colour, button] of this.buttons) {
      const active = state.overlayMode === colour;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", String(active));
    }
    const crime = this.buttons.get("crime")!;
    crime.disabled = !state.hasCrime;
    crime.title = state.hasCrime
      ? ""
      : "Crime data unavailable in this snapshot";
    const total = this.buttons.get("total")!;
    total.disabled = lacksTotals(state.areaFigures);
    total.title = total.disabled ? NO_TOTALS_TITLE : "";

    // Match the map, which shows commutes until the totals are worked out.
    const colour =
      state.overlayMode === "total" && !drawn.totalsDrawn
        ? "commute"
        : state.overlayMode;
    const [, stops, note] = COLOURS[colour];
    this.title.textContent = describeColours(colour, state);
    this.info.setAttribute("aria-label", `Explain ${this.title.textContent}`);
    this.info.setAttribute("aria-description", note);
    this.day.value = state.mode;
    this.day.hidden = colour !== "commute";
    this.bar.style.background = `linear-gradient(90deg, ${stops.map((stop) => stop.color).join(", ")})`;
    this.labels.replaceChildren(
      ...stops.map(({ label }) => {
        const span = document.createElement("span");
        span.textContent = label;
        return span;
      }),
    );

    const limits = findLimits(state);
    this.keys.replaceChildren(
      // Grey also means that a bad day gets people there too late to time.
      buildSwatch("No route in time", UNREACHABLE_FILL),
      ...(colour === "rent"
        ? [buildSwatch("No rent figure", NO_RENT_FILL)]
        : []),
      ...(colour === "total" && state.areaLimits.maxTotal === undefined
        ? [buildSwatch("Total not known", NO_TOTAL_FILL)]
        : []),
      ...(colour === "crime" && !limits.crime
        ? [buildSwatch("No crime figure", NO_CRIME_FILL)]
        : []),
      ...(colour === "fragility"
        ? [buildSwatch("Not known", NO_FRAGILITY_FILL)]
        : []),
      ...(limits.any
        ? [buildSwatch("Outside your limits", RENT_EXCLUDED_FILL)]
        : []),
      ...(colour === "commute" ? [dayText[drawn.drawnMode][1]] : []),
    );
    // A new kind of day, or totals not worked out yet, leave the old colours.
    const waiting =
      drawn.drawnMode !== state.mode ||
      (colour !== state.overlayMode && !total.disabled);
    const updating = state.loading || (state.cells.length > 0 && waiting);
    // Name the day if the menu for it is hidden.
    const day = this.day.hidden ? ` ${dayText[drawn.drawnMode][0]}` : "";
    const { reachableHexes } = summary;
    this.updateLine(state, updating, reachableHexes, day, limits.any);
  }

  /** Say how to go further until someone has, then how many areas fit. */
  private updateLine(
    state: AppState,
    updating: boolean,
    count: number,
    day: string,
    limited: boolean,
  ): void {
    if (state.selectedHexId !== null && !this.areaOpened) {
      this.areaOpened = true;
      savePrivate(AREA_OPENED_STORAGE_KEY, { opened: true });
    }
    const empty = state.cells.length === 0;
    const hint = !updating && !this.areaOpened;
    this.line.classList.toggle("map-key__line--hint", hint);
    // Choosing the map sets a workplace while picking one, so say nothing.
    this.line.hidden =
      state.interactionMode !== "inspect" || (empty && !updating);
    this.line.textContent = hint
      ? "Choose any area on the map to see its details."
      : updating
        ? "Updating\u2026"
        : `${count.toLocaleString("en-GB")} ${count === 1 ? "area" : "areas"} within ${state.maxCutoffMins} min${day}${limited ? " and your other limits" : ""}`;
  }
}

function buildSwatch(label: string, fill: HexFillStyle): HTMLSpanElement {
  const key = document.createElement("span");
  key.className = "legend-key";
  const swatch = document.createElement("span");
  swatch.className = "legend-key__swatch";
  swatch.style.backgroundColor = fill.color;
  swatch.style.borderColor = fill.outline;
  swatch.style.opacity = String(fill.opacity);
  key.append(swatch, label);
  return key;
}
