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
import type { FilterProps } from "./view";

const listTimes = (options: readonly number[]) =>
  options.map((mins) => (
    <option key={mins} value={mins}>
      {formatClockMins(mins)}
    </option>
  ));

// Keep these out of each redraw, as they never change.
const MORNING_TIMES = listTimes(MORNING_ARRIVE_OPTIONS);
const EVENING_TIMES = listTimes(EVENING_DEPART_OPTIONS);

/** Say how the demo's times differ from a real timetable. */
function describeDemo(state: AppState): string {
  if (state.engineSource !== "demo") return "";
  const { trip, morningArriveMins, eveningDepartMins } = state;
  const isUsualTime =
    trip === "evening"
      ? eveningDepartMins === DEFAULT_COMMUTE_TIMES.eveningDepartMins
      : morningArriveMins === DEFAULT_COMMUTE_TIMES.morningArriveMins;
  if (!isUsualTime) {
    return "Demo network uses fixed synthetic times; live snapshots route by the selected clock time.";
  }
  return trip === "evening"
    ? "The demo assumes trips home take as long as trips to work."
    : "";
}

export function TravelTimes({ state, handlers }: FilterProps) {
  const isEvening = state.trip === "evening";
  const demo = describeDemo(state);
  return (
    <section className="panel-section">
      {/* Name it, so that it isn't read with the button's name as well. */}
      <h2 className="panel-section__title" aria-label="When you travel">
        When you travel
        <Explain name="When you travel" note={notes.times} />
      </h2>
      <div className="time-row">
        <select
          id="trip-select"
          className="time-row__select time-row__trip-select"
          aria-label="Trip"
          aria-describedby="trip-note"
          value={state.trip}
          onChange={({ currentTarget }) =>
            handlers.onTripChange(currentTarget.value as WeekdayTrip)
          }
        >
          <option value="morning">To work (arrive)</option>
          <option value="evening">Home (leave)</option>
        </select>
        <select
          id="commute-time-select"
          className="time-row__select time-row__time-select"
          aria-label={isEvening ? "Leave at" : "Arrive by"}
          value={isEvening ? state.eveningDepartMins : state.morningArriveMins}
          onChange={({ currentTarget }) => {
            const mins = Number(currentTarget.value);
            if (isEvening) handlers.onEveningDepartChange(mins);
            else handlers.onMorningArriveChange(mins);
          }}
        >
          {isEvening ? EVENING_TIMES : MORNING_TIMES}
        </select>
      </div>
      <p className="trip-note" id="trip-note" hidden={!demo}>
        {demo}
      </p>
      <div className="horizon-pills">
        {RELIABILITY_MODES.map((mode) => (
          <Choice
            key={mode}
            className="horizon-pill"
            isChosen={mode === state.mode}
            data-hint={hints[mode]}
            onClick={() => handlers.onModeChange(mode)}
          >
            {formatReliabilityLabel(mode)}
          </Choice>
        ))}
      </div>
    </section>
  );
}
