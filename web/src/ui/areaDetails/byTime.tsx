/** Chart the commute at the other times on offer. */
import type { AreaDetailsView } from "../../app/areaDetails";
import { isHomebound } from "../../worker/types";
import { describeByTime, type TimeBar } from "./byTimeText";
import { getTripMins } from "./figures";
import { loadingSection, type Section } from "./fold";

const TALLEST_BAR_PX = 56;

export function TimeChart({
  bars,
  note,
}: {
  readonly bars: readonly TimeBar[];
  readonly note: string;
}) {
  return (
    <div className="inspector-section inspector-disclosure__text">
      {/* Safari only calls it a list with a role, as it has no bullets. */}
      <ol className="time-chart" role="list">
        {bars.map(({ clock, mins, share, isChosen, isNamed }) => (
          <li key={clock} aria-current={isChosen || undefined}>
            <span className="sr-only">
              {`${clock}: ${mins === null ? "no time" : `${mins} min`}`}
            </span>
            <span aria-hidden="true">
              {mins ?? "\u2013"}
              {/* Printing resets every height, but not a minimum. */}
              <i style={{ minHeight: `${share * TALLEST_BAR_PX}px` }} />
              {isNamed ? clock : "\u00a0"}
            </span>
          </li>
        ))}
      </ol>
      <span>{note}</span>
    </div>
  );
}

export function getByTimeSection(view: AreaDetailsView): Section | null {
  const { details, trip, pinB, commuteByTime } = view;
  const key = "by-time";
  const title = `Other ${isHomebound(trip) ? "leaving" : "arrival"} times`;
  if (
    commuteByTime === null ||
    commuteByTime?.times.every((mins) => mins === null)
  ) {
    return null;
  }
  if (details.loading || !commuteByTime) {
    return loadingSection(key, title, { isSecondary: true });
  }
  const { line, bars, note } = describeByTime(
    commuteByTime,
    trip,
    getTripMins(view),
    pinB !== null,
  );
  return {
    key,
    title,
    isSecondary: true,
    line,
    value: "Scheduled",
    content: <TimeChart bars={bars} note={note} />,
  };
}
