/** Choose the trip, its time and how bad a day to plan for. */
import type { AppState } from "../../state/appState";
import {
  DEFAULT_COMMUTE_TIMES,
  EVENING_DEPART_OPTIONS,
  MORNING_ARRIVE_OPTIONS,
  RELIABILITY_MODES,
  formatClockMins,
  formatReliabilityLabel,
  type WeekdayTrip,
} from "../../worker/types";
import { Choice } from "../choice";
import { Explain } from "../explain";
import { hints, notes } from "../figureInfo";
import { Menu } from "../menu";
import type { FilterProps } from "./view";

const listTimes = (options: readonly number[]) =>
  options.map((mins) => [String(mins), formatClockMins(mins)] as const);

const TRIPS: readonly (readonly [WeekdayTrip, string])[] = [
  ["morning", "To work"],
  ["evening", "Home"],
];
const MORNING_TIMES = listTimes(MORNING_ARRIVE_OPTIONS);
const EVENING_TIMES = listTimes(EVENING_DEPART_OPTIONS);

/** Say how the example's times differ from a real timetable. */
function describeDemo(state: AppState): string {
  if (state.engineSource !== "demo") return "";
  const { trip, morningArriveMins, eveningDepartMins } = state;
  const isUsualTime =
    trip === "evening"
      ? eveningDepartMins === DEFAULT_COMMUTE_TIMES.eveningDepartMins
      : morningArriveMins === DEFAULT_COMMUTE_TIMES.morningArriveMins;
  if (!isUsualTime) {
    return "The example takes as long at any time of day.";
  }
  return trip === "evening"
    ? "In the example, trips home take as long as trips to work."
    : "";
}

export function TravelTimes({ state, handlers }: FilterProps) {
  const isEvening = state.trip === "evening";
  const demo = describeDemo(state);
  return (
    <section className="panel-section">
      <div className="panel-section__row travel-times__row">
        {/* Name it, so that it isn't read with the button's name as well. */}
        <h2 className="panel-section__title" aria-label="When you travel">
          When you travel
          <Explain name="When you travel" note={notes.times} />
        </h2>
        <div className="inline-control-row travel-times__controls">
          <Menu
            id="trip-select"
            aria-label="Trip"
            aria-describedby="trip-note"
            value={state.trip}
            choices={TRIPS}
            onChoose={(trip) => handlers.onTripChange(trip as WeekdayTrip)}
          />
          <label htmlFor="commute-time-select">
            {isEvening ? "Leave at" : "Arrive by"}
          </label>
          <Menu
            id="commute-time-select"
            value={String(
              isEvening ? state.eveningDepartMins : state.morningArriveMins,
            )}
            choices={isEvening ? EVENING_TIMES : MORNING_TIMES}
            onChoose={(mins) =>
              isEvening
                ? handlers.onEveningDepartChange(Number(mins))
                : handlers.onMorningArriveChange(Number(mins))
            }
          />
        </div>
      </div>
      <p className="trip-note" id="trip-note" hidden={!demo}>
        {demo}
      </p>
      <div className="horizon-pills" role="group" aria-label="Kind of day">
        {RELIABILITY_MODES.map((mode) => (
          <Choice
            key={mode}
            className="horizon-pill"
            isChosen={mode === state.mode}
            data-hint={hints[mode]}
            title={hints[mode]}
            onClick={() => handlers.onModeChange(mode)}
          >
            {formatReliabilityLabel(mode)}
          </Choice>
        ))}
      </div>
    </section>
  );
}
