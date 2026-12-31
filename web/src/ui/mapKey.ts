/** Say what the map's colours mean, and let people choose what they show. */
import { AREA_LIMIT_KEYS, findLimitColumn } from "../map/areaLimits";
import {
  MAX_RENT_UNCAPPED_GBP,
  RENT_EXCLUDED_FILL,
  UNREACHABLE_FILL,
  type HexFillStyle,
  type MapOverlayMode,
  type ReachabilitySummary,
} from "../map/hexLayer";
import type { AppState } from "../state/appState";
import { readPrivate, savePrivate } from "../state/currentHome";
import { RELIABILITY_MODES, type ReliabilityMode } from "../worker/types";
import { dayText, explain, notes } from "./figureInfo";
import {
  MAIN_COLOURS,
  MORE_COLOURS,
  describeColour,
  findColourProblem,
  nameColour,
} from "./mapColours";

const AREA_OPENED_STORAGE_KEY = "lcm.areaOpened.v1";

/** Return whether any limit greys areas out, ignoring any the data cannot test. */
export function hasLimits(state: AppState): boolean {
  const rent = state.maxRentGbp < MAX_RENT_UNCAPPED_GBP;
  const crime = state.hasCrime && state.maxCrimePer1k !== null;
  const area = AREA_LIMIT_KEYS.some(
    (key) =>
      state.areaLimits[key] !== undefined &&
      state.areaFigures &&
      findLimitColumn(state.areaFigures, key, state.schoolKey),
  );
  return rent || crime || area;
}

export class MapKey {
  private readonly buttons = new Map<MapOverlayMode, HTMLButtonElement>();
  private readonly more = document.createElement("span");
  private readonly moreName = document.createElement("span");
  private readonly menu = document.createElement("select");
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
    for (const colour of MAIN_COLOURS) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "segmented-control__btn";
      button.dataset.overlayMode = colour;
      button.textContent = nameColour(colour);
      button.addEventListener("click", () => onColour(colour));
      this.buttons.set(colour, button);
      colours.append(button);
    }
    this.more.className = "segmented-control__btn map-key__more";
    this.moreName.setAttribute("aria-hidden", "true");
    this.menu.setAttribute("aria-label", "More colours");
    // Show "More" until one is chosen, without listing it as a colour.
    const none = new Option("More", "");
    none.hidden = true;
    this.menu.append(none, ...MORE_COLOURS.map((key) => new Option("", key)));
    this.menu.addEventListener("change", () =>
      onColour(this.menu.value as MapOverlayMode),
    );
    this.more.append(this.moreName, this.menu);
    colours.append(this.more);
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
      readonly lacksFigures: boolean;
    },
  ): void {
    for (const [colour, button] of this.buttons) {
      const active = state.overlayMode === colour;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", String(active));
      button.title = findColourProblem(colour, state);
      button.disabled = button.title !== "";
    }
    const inMenu = !this.buttons.has(state.overlayMode);
    this.menu.value = inMenu ? state.overlayMode : "";
    this.more.classList.toggle("is-active", inMenu);
    this.moreName.textContent = inMenu ? nameColour(state.overlayMode) : "More";
    for (const option of this.menu.options) {
      if (!option.value) continue;
      const colour = option.value as MapOverlayMode;
      const problem = findColourProblem(colour, state);
      option.disabled = problem !== "";
      option.text = problem || nameColour(colour);
    }

    // Match the map, which shows commutes until the totals are worked out.
    const colour =
      state.overlayMode === "total" && !drawn.totalsDrawn
        ? "commute"
        : state.overlayMode;
    const { title, stops, note, missing } = describeColour(
      colour,
      state,
      drawn.lacksFigures,
    );
    this.title.textContent = title;
    this.info.setAttribute("aria-label", `Explain ${title}`);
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

    const limited = hasLimits(state);
    this.keys.replaceChildren(
      // Grey also means that a bad day gets people there too late to time.
      buildSwatch("No route in time", UNREACHABLE_FILL),
      ...(missing ? [buildSwatch(...missing)] : []),
      ...(limited
        ? [buildSwatch("Outside your limits", RENT_EXCLUDED_FILL)]
        : []),
      ...(colour === "commute" ? [dayText[drawn.drawnMode][1]] : []),
    );
    // A new kind of day, or totals not worked out yet, leave the old colours.
    const waiting =
      drawn.drawnMode !== state.mode ||
      (colour !== state.overlayMode && !findColourProblem("total", state));
    const updating = state.loading || (state.cells.length > 0 && waiting);
    // Name the day if the menu for it is hidden.
    const day = this.day.hidden ? ` ${dayText[drawn.drawnMode][0]}` : "";
    const { reachableHexes } = summary;
    this.updateLine(state, updating, reachableHexes, day, limited);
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
