/** Say what the map's colours mean, and let people choose what they show. */
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import "./mapKey.css";
import { AREA_LIMIT_KEYS, findLimitColumn } from "../map/areaLimits";
import {
  FIT_LINE_COLOUR,
  MAX_RENT_UNCAPPED_GBP,
  UNREACHABLE_FILL,
  type HexFillStyle,
  type MapOverlayMode,
} from "../map/hexLayer";
import {
  ADDING_BUSES,
  areBusesComing,
  type AppState,
} from "../state/appState";
import { readPrivate, savePrivate } from "../state/currentHome";
import {
  RELIABILITY_MODES,
  defaultMaxAccessMinsFor,
  type ReliabilityMode,
  type SchoolKey,
} from "../worker/types";
import { classNames } from "./classNames";
import { Explain } from "./explain";
import { dayText } from "./figureInfo";
import { DEFAULTS } from "./filters/words";
import {
  MAIN_COLOURS,
  MORE_COLOURS,
  describeColour,
  findColourProblem,
  nameColour,
} from "./mapColours";
import { Menu } from "./menu";
import { offerSchools } from "./schoolOptions";

/** Standalone option labels for the kind-of-day selector menu. */
const DAY_LABELS: Record<ReliabilityMode, string> = {
  scheduled: "Scheduled (no delays)",
  p50: "Typical day",
  p90: "Bad day",
};

const DAY_CHOICES = RELIABILITY_MODES.map(
  (day) => [day, DAY_LABELS[day]] as const,
);

/** Compact inline label shown beside the overlay switcher on Commute. */
const DAY_WORDS: Record<ReliabilityMode, string> = {
  scheduled: "Scheduled",
  p50: "Typical",
  p90: "Bad day",
};

/** The street map's own colour, which shows where there are no areas. */
const BLANK_FILL: HexFillStyle = {
  color: "#f4f2ec",
  outline: "#b9b6ac",
  opacity: 1,
};

const AREA_OPENED_STORAGE_KEY = "lcm.areaOpened.v1";

/** Return whether any limit but the time is on, if the data can test it. */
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

/** Return whether someone has changed a limit, including any on the route. */
export const hasChangedLimits = (state: AppState): boolean =>
  hasLimits(state) ||
  state.maxCutoffMins !== DEFAULTS.maxCutoffMins ||
  state.maxChanges !== DEFAULTS.maxChanges ||
  state.maxAccessMins !== defaultMaxAccessMinsFor(state.accessMode);

/** What the map shows now, which can be behind the settings. */
interface DrawnMap {
  readonly drawnMode: ReliabilityMode;
  readonly totalsDrawn: boolean;
  readonly lacksFigures: boolean;
  /** Whether an area has a paler colour, and whether a line goes round some. */
  readonly hasOutside: boolean;
  readonly isOutlined: boolean;
}

interface MapKeyProps {
  readonly state: AppState;
  readonly drawn: DrawnMap;
  /** Whether someone has ever opened an area, so they know how to. */
  readonly areaOpened: boolean;
  readonly onColour: (colour: MapOverlayMode) => void;
  readonly onDay: (mode: ReliabilityMode) => void;
  readonly onSchool: (key: SchoolKey) => void;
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

function Swatch({
  label,
  fill: { color, outline, opacity },
  isScale,
  className,
}: {
  label: string;
  fill: HexFillStyle;
  /** Whether it shows every colour, and so needs more room. */
  isScale?: boolean;
  className?: string;
}) {
  return (
    <span className={classNames("legend-key", className)}>
      <span
        className={classNames(
          "legend-key__swatch",
          isScale && "legend-key__swatch--scale",
        )}
        style={{ background: color, borderColor: outline, opacity }}
      />
      {label}
    </span>
  );
}

function Key({
  state,
  drawn: { drawnMode, totalsDrawn, lacksFigures, hasOutside, isOutlined },
  areaOpened,
  onColour,
  onDay,
  onSchool,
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
  const explainNote = isCommute ? `${note} ${dayText[drawnMode][1]}` : note;
  /**
   * Draw the scale's colours, which can end with how solid they are. Start from
   * the border, or the first colour would repeat under the far one.
   */
  const drawScale = (alpha = "") =>
    `linear-gradient(90deg, ${stops
      .map(({ color }, i) =>
        inSteps
          ? `${color}${alpha} ${i * 20}% ${i * 20 + 20}%`
          : `${color}${alpha}`,
      )
      .join(", ")}) border-box`;
  // The scale runs evenly from 15 to 75 minutes.
  const timeLimit = isCommute
    ? Math.min(100, ((state.maxCutoffMins - 15) / 60) * 100)
    : 100;
  // A new kind of day, or totals not worked out yet, leave the old colours.
  const waiting =
    drawnMode !== mode ||
    (colour !== overlayMode && !findColourProblem("total", state));
  const updating = state.loading || (state.cells.length > 0 && waiting);
  const adding = areBusesComing(state) && state.cells.length > 0;
  const progress =
    // An open area's details say why.
    updating || (adding && state.selectedHexId !== null)
      ? "Updating\u2026"
      : adding && ADDING_BUSES;
  return (
    <>
      <div
        className={classNames(
          "map-key__top",
          colour === "schools" && "map-key__top--schools",
        )}
      >
        <Colours state={state} onColour={onColour} />
        <div className="map-key__row">
          <h2 className="map-key__title">{title}</h2>
          <Menu
            aria-label="Kind of day"
            hidden={!isCommute}
            value={mode}
            words={DAY_WORDS[mode]}
            choices={DAY_CHOICES}
            onChoose={(day) => onDay(day as ReliabilityMode)}
          />
          {colour === "schools" &&
            (["rating", "type"] as const).map((part) => (
              <Menu
                key={part}
                aria-label={
                  part === "rating" ? "Minimum rating" : "Type of school"
                }
                {...offerSchools(
                  part,
                  state.areaFigures?.schoolWalkMins,
                  state.schoolKey,
                  onSchool,
                )}
              />
            ))}
          <Explain name={title} note={explainNote} />
        </div>
      </div>
      <div className="map-key__scale">
        <div
          className="legend-bar"
          style={{
            // Fade the times past the limit, as the map does.
            background: `linear-gradient(90deg, #fff0 ${timeLimit}%, #fffb ${timeLimit}%) border-box, ${drawScale()}`,
          }}
        />
        <div
          className={classNames(
            "legend-labels",
            inSteps && "legend-labels--steps",
          )}
        >
          {stops.map(({ label }, index) => (
            <span key={index}>{label}</span>
          ))}
        </div>
        <div className="legend-keys">
          {/* Grey also means that a bad day gets people there too late to time. */}
          <Swatch label="No route in time" fill={UNREACHABLE_FILL} />
          {/* Driving alone leaves most of the map blank, and a notice says so. */}
          {state.accessMode !== "drive" && state.engineSource !== "demo" && (
            <Swatch
              className="legend-key--blank"
              label="No homes or station nearby"
              fill={BLANK_FILL}
            />
          )}
          {missing && (
            <Swatch
              className="legend-key--context"
              label={missing[0]}
              fill={missing[1]}
            />
          )}
          {isOutlined && (
            <Swatch
              className="legend-key--context"
              label="Fits"
              isScale
              fill={{
                color: drawScale(),
                outline: FIT_LINE_COLOUR,
                opacity: 1,
              }}
            />
          )}
          {hasOutside && (
            <Swatch
              className="legend-key--context"
              label="Outside your limits"
              isScale
              // Match OUTSIDE_OPACITY, but with an edge that shows.
              fill={{
                color: drawScale("33"),
                outline: "#64748b88",
                opacity: 1,
              }}
            />
          )}
          {/* Show active progress inline so a new row does not shift the filters. */}
          {progress}
        </div>
      </div>
      <p
        className="map-key__line"
        // Choosing the map sets a workplace while picking one, so say nothing.
        hidden={
          areaOpened ||
          state.interactionMode !== "inspect" ||
          state.cells.length === 0
        }
      >
        Choose any area on the map to see its details.
      </p>
    </>
  );
}

export type MapKey = ReturnType<typeof createMapKey>;

export function createMapKey(
  root: HTMLElement,
  onColour: MapKeyProps["onColour"],
  onDay: MapKeyProps["onDay"],
  onSchool: MapKeyProps["onSchool"],
) {
  root.classList.add("map-key");
  root.setAttribute("aria-label", "Map colours");
  const react = createRoot(root);
  let areaOpened = readPrivate(AREA_OPENED_STORAGE_KEY) !== null;
  return {
    update(state: AppState, drawn: DrawnMap): void {
      if (state.selectedHexId !== null && !areaOpened) {
        areaOpened = true;
        savePrivate(AREA_OPENED_STORAGE_KEY, { opened: true });
      }
      const props = { state, drawn, areaOpened, onColour, onDay, onSchool };
      // Finish before returning, as the map leaves room for the key's height.
      flushSync(() => react.render(<Key {...props} />));
    },
  };
}
