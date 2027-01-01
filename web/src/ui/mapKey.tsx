/** Say what the map's colours mean, and let people choose what they show. */
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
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
import { classNames } from "./classNames";
import { Explain } from "./explain";
import { dayText } from "./figureInfo";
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

/** What the map shows now, which can be behind the settings. */
interface DrawnMap {
  readonly drawnMode: ReliabilityMode;
  readonly totalsDrawn: boolean;
  readonly lacksFigures: boolean;
}

interface MapKeyProps {
  readonly state: AppState;
  readonly summary: ReachabilitySummary;
  readonly drawn: DrawnMap;
  /** Whether someone has ever opened an area, so they know how to. */
  readonly areaOpened: boolean;
  readonly onColour: (colour: MapOverlayMode) => void;
  readonly onDay: (mode: ReliabilityMode) => void;
}

function Colours({ state, onColour }: Pick<MapKeyProps, "state" | "onColour">) {
  const { overlayMode } = state;
  const inMenu = !MAIN_COLOURS.some((colour) => colour === overlayMode);
  return (
    <div
      className="segmented-control map-key__colours"
      role="group"
      aria-label="Colour the map by"
    >
      {MAIN_COLOURS.map((colour) => {
        const active = overlayMode === colour;
        const problem = findColourProblem(colour, state);
        return (
          <button
            key={colour}
            type="button"
            className={classNames("segmented-control__btn", active && "is-active")}
            data-overlay-mode={colour}
            aria-pressed={active}
            title={problem}
            disabled={problem !== ""}
            onClick={() => onColour(colour)}
          >
            {nameColour(colour)}
          </button>
        );
      })}
      <span
        className={classNames(
          "segmented-control__btn map-key__more",
          inMenu && "is-active",
        )}
      >
        <span aria-hidden="true">{inMenu ? nameColour(overlayMode) : "More"}</span>
        <select
          aria-label="More colours"
          value={inMenu ? overlayMode : ""}
          onChange={({ currentTarget }) =>
            onColour(currentTarget.value as MapOverlayMode)
          }
        >
          {/* Show "More" until one is chosen, without listing it as a colour. */}
          <option value="" hidden>
            More
          </option>
          {MORE_COLOURS.map((colour) => {
            const problem = findColourProblem(colour, state);
            return (
              <option key={colour} value={colour} disabled={problem !== ""}>
                {problem || nameColour(colour)}
              </option>
            );
          })}
        </select>
      </span>
    </div>
  );
}

function Swatch({ label, fill }: { label: string; fill: HexFillStyle }) {
  const { color, outline, opacity } = fill;
  return (
    <span className="legend-key">
      <span
        className="legend-key__swatch"
        style={{ backgroundColor: color, borderColor: outline, opacity }}
      />
      {label}
    </span>
  );
}

/** Say how to go further until someone has, then how many areas fit. */
function Line({
  state,
  updating,
  count,
  areaOpened,
  extra,
}: Pick<MapKeyProps, "state" | "areaOpened"> & {
  readonly updating: boolean;
  readonly count: number;
  /** What else decides which areas count. */
  readonly extra: string;
}) {
  const hint = !updating && !areaOpened;
  const empty = state.cells.length === 0;
  return (
    <p
      className={classNames("map-key__line", hint && "map-key__line--hint")}
      // Choosing the map sets a workplace while picking one, so say nothing.
      hidden={state.interactionMode !== "inspect" || (empty && !updating)}
    >
      {hint
        ? "Choose any area on the map to see its details."
        : updating
          ? "Updating\u2026"
          : `${count.toLocaleString("en-GB")} ${count === 1 ? "area" : "areas"} within ${state.maxCutoffMins} min${extra}`}
    </p>
  );
}

function Key({
  state,
  summary,
  drawn: { drawnMode, totalsDrawn, lacksFigures },
  areaOpened,
  onColour,
  onDay,
}: MapKeyProps) {
  const { overlayMode, mode } = state;
  // Match the map, which shows commutes until the totals are worked out.
  const colour =
    overlayMode === "total" && !totalsDrawn ? "commute" : overlayMode;
  const { title, stops, inSteps, note, missing } = describeColour(
    colour,
    state,
    lacksFigures,
  );
  const isCommute = colour === "commute";
  const limited = hasLimits(state);
  // A new kind of day, or totals not worked out yet, leave the old colours.
  const waiting =
    drawnMode !== mode ||
    (colour !== overlayMode && !findColourProblem("total", state));
  const updating = state.loading || (state.cells.length > 0 && waiting);
  return (
    <>
      <Colours state={state} onColour={onColour} />
      <div className="map-key__row">
        <h2 className="map-key__title">{title}</h2>
        <Explain name={title} note={note} />
        <select
          className="map-key__day"
          aria-label="Kind of day"
          hidden={!isCommute}
          value={mode}
          onChange={({ currentTarget }) =>
            onDay(currentTarget.value as ReliabilityMode)
          }
        >
          {RELIABILITY_MODES.map((day) => (
            <option key={day} value={day}>
              {dayText[day][0]}
            </option>
          ))}
        </select>
      </div>
      <div
        className="legend-bar"
        style={{
          background: `linear-gradient(90deg, ${stops
            .map(({ color }, i) =>
              inSteps ? `${color} ${i * 20}% ${i * 20 + 20}%` : color,
            )
            .join(", ")})`,
        }}
      />
      <div
        className={classNames("legend-labels", inSteps && "legend-labels--steps")}
      >
        {stops.map(({ label }, index) => (
          <span key={index}>{label}</span>
        ))}
      </div>
      <div className="legend-keys">
        {/* Grey also means that a bad day gets people there too late to time. */}
        <Swatch label="No route in time" fill={UNREACHABLE_FILL} />
        {missing && <Swatch label={missing[0]} fill={missing[1]} />}
        {limited && (
          <Swatch label="Outside your limits" fill={RENT_EXCLUDED_FILL} />
        )}
        {isCommute && dayText[drawnMode][1]}
      </div>
      <Line
        state={state}
        updating={updating}
        count={summary.reachableHexes}
        areaOpened={areaOpened}
        // Name the day if the menu for it is hidden.
        extra={`${isCommute ? "" : ` ${dayText[drawnMode][0]}`}${limited ? " and your other limits" : ""}`}
      />
    </>
  );
}

export type MapKey = ReturnType<typeof createMapKey>;

export function createMapKey(
  root: HTMLElement,
  onColour: MapKeyProps["onColour"],
  onDay: MapKeyProps["onDay"],
) {
  root.classList.add("map-key");
  root.setAttribute("aria-label", "Map colours");
  const react = createRoot(root);
  let areaOpened = readPrivate(AREA_OPENED_STORAGE_KEY) !== null;
  return {
    update(
      state: AppState,
      summary: ReachabilitySummary,
      drawn: DrawnMap,
    ): void {
      if (state.selectedHexId !== null && !areaOpened) {
        areaOpened = true;
        savePrivate(AREA_OPENED_STORAGE_KEY, { opened: true });
      }
      const props = { state, summary, drawn, areaOpened, onColour, onDay };
      // Finish before returning, as the map leaves room for the key's height.
      flushSync(() => react.render(<Key {...props} />));
    },
  };
}
