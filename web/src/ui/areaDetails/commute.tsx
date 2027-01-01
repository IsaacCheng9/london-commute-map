/** The Commute group: the times, with the journey and what can change them. */
import type { AreaDetailsView } from "../../app/areaDetails";
import {
  DEFAULT_COMMUTE_TIMES,
  RELIABILITY_MODES,
  formatClockMins,
  formatCommuteMins,
  formatReliabilityLabel,
  getModeMinutes,
  isHomebound,
  type HexExplanation,
  type ReliabilityMode,
} from "../../worker/types";
import { classNames } from "../classNames";
import { Explain } from "../explain";
import { hints, notes, tooLateNote } from "../figureInfo";
import { formatLastTrain } from "../lastTrainLine";
import { describeNormalRoute } from "../normalRoute";
import { describeFrequency } from "../trainFrequency";
import { StoppedLine, getBackupsSection } from "./backups";
import { getByTimeSection } from "./byTime";
import { getTravelOptions, getTripMins } from "./figures";
import { loadingSection, type Section } from "./fold";
import { getJourneySection } from "./journey";
import { describeCushion } from "./journeyText";
import type { AreaActions } from "./panel";

/** Say how a kind of day differs from the timetable. */
function describeDelta(details: HexExplanation, mode: ReliabilityMode): string {
  const { scheduledMins } = details;
  const mins = getModeMinutes(details, mode);
  if (mode === "scheduled") return "Timetable";
  if (scheduledMins === null) return "\u2014";
  if (mins === null) return "Too late to time";
  const diff = mins - scheduledMins;
  return diff === 0
    ? "Same time"
    : `${Math.abs(diff)} min ${diff > 0 ? "longer" : "shorter"}`;
}

/** Name the times, with the chosen time of day if it isn't the usual one. */
function nameTimes(view: AreaDetailsView): string {
  const evening = isHomebound(view.trip);
  const tripMins = getTripMins(view);
  const usual =
    DEFAULT_COMMUTE_TIMES[evening ? "eveningDepartMins" : "morningArriveMins"];
  const suffix =
    tripMins === usual
      ? ""
      : ` \u00b7 ${evening ? "from" : "by"} ${formatClockMins(tripMins)}`;
  return `Times (Weekday ${evening ? "Evening" : "Morning"}${suffix})`;
}

/** Give the time on each kind of day, as buttons that choose one. */
function Times({
  view,
  onModeChange,
}: {
  readonly view: AreaDetailsView;
  readonly onModeChange: AreaActions["onModeChange"];
}) {
  const { details, chosenMode } = view;
  const title = nameTimes(view);
  const hasTimes = RELIABILITY_MODES.some(
    (mode) => getModeMinutes(details, mode) !== null,
  );
  return (
    <section className="inspector-section">
      <h4 className="inspector-section__title">
        {title}
        {hasTimes && <Explain name={title} note={notes.times} />}
      </h4>
      <div className="horizon-grid">
        {RELIABILITY_MODES.map((mode) => (
          <button
            key={mode}
            type="button"
            className={classNames(
              "horizon-stat",
              mode === chosenMode && "is-active",
            )}
            data-mode={mode}
            aria-pressed={mode === chosenMode}
            onClick={() => onModeChange(mode)}
          >
            <span className="horizon-stat__label" data-hint={hints[mode]}>
              {formatReliabilityLabel(mode)}
            </span>
            <strong className="horizon-stat__value">
              {formatCommuteMins(getModeMinutes(details, mode))}
            </strong>
            <span className="horizon-stat__delta">
              {describeDelta(details, mode)}
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}

function getDelaysSection({
  details,
  trip,
  pinB,
  engineSource,
}: AreaDetailsView): Section {
  const { scheduledMins, p50Mins, p90Mins } = details;
  const isTooLate = p90Mins === null && scheduledMins !== null;
  const key = "reliability";
  const title = "Delays";
  const line = isTooLate
    ? "A bad day (P90) is too late to time"
    : p90Mins === null || scheduledMins === null
      ? "No delay estimate"
      : `A bad day (P90) adds ${Math.max(0, p90Mins - scheduledMins)} min`;
  if (details.loading) return loadingSection(key, title, { line });
  const cushion = describeCushion(details, pinB);
  return {
    key,
    title,
    line,
    value: engineSource === "demo" ? "Illustrative" : "",
    content: (
      <section className="inspector-driver">
        {isTooLate && (
          <p className="inspector-disclosure__text">
            {tooLateNote(p50Mins === null, isHomebound(trip))}
          </p>
        )}
        <p className="inspector-driver__text">{details.degradationDriver}</p>
        {cushion && <p className="inspector-driver__note">{cushion}</p>}
        <p className="inspector-disclosure__text">{details.reliabilityNotice}</p>
      </section>
    ),
  };
}

export function getCommuteSection(
  view: AreaDetailsView,
  { onModeChange }: AreaActions,
): Section {
  const { details, pinA, pinB, lastTrain } = view;
  const journey = getJourneySection(view);
  const normalRoute = describeNormalRoute(
    details,
    pinB !== null,
    getTravelOptions(view),
  );
  return {
    key: "commute",
    title: "Commute",
    line: journey.line,
    value:
      journey.value ||
      (view.trainFrequency ? describeFrequency(view.trainFrequency).value : ""),
    isWarning: journey.isWarning,
    content: (
      <>
        <Times view={view} onModeChange={onModeChange} />
        <StoppedLine view={view} />
        {normalRoute && <p className="normal-route">{normalRoute}</p>}
        {lastTrain?.weeknight && (
          <p className="last-train">
            {formatLastTrain(
              lastTrain.weeknight,
              "weeknight",
              pinB ? `home from ${pinA.label}` : "home",
            )}
            <Explain name="last train home" note={notes.lastTrain} />
          </p>
        )}
      </>
    ),
    sections: [
      journey,
      getBackupsSection(view),
      getByTimeSection(view),
      getDelaysSection(view),
    ],
  };
}
