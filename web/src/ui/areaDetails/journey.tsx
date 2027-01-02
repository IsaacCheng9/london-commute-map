/** The journey to each workplace, step by step, and what its trains are like. */
import type { AreaDetailsView } from "../../app/areaDetails";
import type { LineStatuses } from "../../app/statusPills";
import {
  formatClockMins,
  isHomebound,
  type RouteLeg,
} from "../../worker/types";
import { describeOtherStation } from "../backupText";
import { classNames } from "../classNames";
import { lineNote } from "../figureInfo";
import { getJourneys, type Journey } from "../journeys";
import { ModeIcon } from "../modeIcon";
import { getModeTagClass } from "../modeTag";
import { nameOffice } from "../officeWalk";
import { describeTflCheck, type ShownJourney } from "../tflJourneyLink";
import { formatTiming } from "../trainFrequency";
import { getTripMins } from "./figures";
import { loadingSection, type Section } from "./fold";
import {
  describeLegDelays,
  describeRoute,
  describeStops,
  findDisruption,
  getStepDurationMins,
  listSteps,
  nameRoute,
  shouldShowDurationBar,
  type Step,
  type WalkStep,
} from "./journeyText";
import { getLineColour } from "./lineColour";
import { TrainFacts } from "./trainFacts";

/** Draw a compact proportional duration bar above the step timeline. */
function DurationBar({ steps }: { readonly steps: readonly Step[] }) {
  const segments = steps.flatMap((step, index) => {
    const mins = getStepDurationMins(step);
    if (mins <= 0) return [];
    const isTransit = !("label" in step) && step.mode !== undefined;
    const colour = isTransit
      ? getLineColour(step.mode, step.routeName)
      : undefined;
    const rawName =
      "label" in step ? step.label : nameRoute(step.routeName)[0];
    const name =
      !("label" in step) && step.mode === "bus" && !/^Bus\b/.test(rawName)
        ? `Bus ${rawName}`
        : rawName;
    return [
      {
        key: index,
        mins,
        isTransit,
        colour,
        title: `${name}: ${mins} min`,
      },
    ];
  });
  return (
    <div className="journey-bar" aria-hidden="true">
      {segments.map(({ key, mins, isTransit, colour, title }) => (
        <span
          key={key}
          className={classNames(
            "journey-bar__segment",
            !isTransit && "journey-bar__segment--walk",
          )}
          style={
            colour
              ? { flexGrow: mins, backgroundColor: colour }
              : { flexGrow: mins }
          }
          title={title}
        />
      ))}
    </div>
  );
}

type StepTrackProps = (
  | {
      readonly kind: "walk";
      readonly isArrival: boolean;
    }
  | {
      readonly kind: "transit";
      readonly colour: string;
      readonly showArrivalDot: boolean;
    }
) & {
  readonly hasNext: boolean;
};

/** Draw the vertical spine dot and connector for one step. */
function StepTrack(props: StepTrackProps) {
  const isTransit = props.kind === "transit";
  const showArrivalDot = isTransit && props.showArrivalDot;
  const dotClass = isTransit
    ? "leg-item__dot--transit"
    : props.isArrival
      ? "leg-item__dot--arrival"
      : "leg-item__dot--walk";
  const style = isTransit ? { backgroundColor: props.colour } : undefined;
  return (
    <span className="leg-item__track" aria-hidden="true">
      <span className={classNames("leg-item__dot", dotClass)} style={style} />
      {(props.hasNext || showArrivalDot) && (
        <span
          className={classNames(
            "leg-item__line",
            isTransit ? "leg-item__line--transit" : "leg-item__line--walk",
            showArrivalDot && "leg-item__line--terminal",
          )}
          style={style}
        />
      )}
      {showArrivalDot && (
        <span className="leg-item__dot leg-item__dot--arrival leg-item__dot--end" />
      )}
    </span>
  );
}

function Walk({
  step: { label, mins, caption },
  hasNext,
  isArrival,
}: {
  readonly step: WalkStep;
  readonly hasNext: boolean;
  readonly isArrival: boolean;
}) {
  return (
    <li className="leg-item leg-item--walk">
      <StepTrack kind="walk" hasNext={hasNext} isArrival={isArrival} />
      <div className="leg-item__content">
        <div className="leg-item__head">
          <span className="leg-item__route">{label}</span>
          <span className="leg-item__mins">{`${mins} min`}</span>
        </div>
        {caption && <p className="snap-caption">{caption}</p>}
      </div>
    </li>
  );
}

/** Draw one ride, or a walk between two stops. */
function Ride({
  leg,
  lineStatuses,
  isBackup,
  hasNext,
  isLast,
  hasMultipleSteps,
}: {
  readonly leg: RouteLeg;
  readonly lineStatuses: LineStatuses | undefined;
  readonly isBackup: boolean;
  readonly hasNext: boolean;
  readonly isLast: boolean;
  readonly hasMultipleSteps: boolean;
}) {
  const { mode, routeName } = leg;
  const [line, towards] = nameRoute(routeName);
  const disruption = findDisruption(leg, lineStatuses);
  const delays = isBackup ? null : describeLegDelays(leg);
  const isTransit = mode !== undefined;
  const isArrival = !isTransit && isLast && hasMultipleSteps;
  const showArrivalDot = isTransit && isLast;
  return (
    <li
      className={classNames(
        "leg-item",
        isTransit ? "leg-item--transit" : "leg-item--transfer",
        showArrivalDot && "leg-item--terminal-transit",
      )}
    >
      {isTransit ? (
        <StepTrack
          kind="transit"
          colour={getLineColour(mode, routeName)}
          hasNext={hasNext}
          showArrivalDot={showArrivalDot}
        />
      ) : (
        <StepTrack kind="walk" hasNext={hasNext} isArrival={isArrival} />
      )}
      <div className="leg-item__content">
        <div className="leg-item__head">
          <div className="leg-item__left">
            {mode ? (
              <span className={getModeTagClass(mode, routeName)}>
                <ModeIcon mode={mode} label={line} />
                {line}
              </span>
            ) : (
              <strong className="leg-item__route">{line}</strong>
            )}
            {towards && <strong className="leg-item__route">{towards}</strong>}
            {disruption && (
              <span
                className={`leg-live-badge leg-live-badge--${disruption.severity}`}
                title={disruption.reason || undefined}
              >
                {disruption.statusDescription}
              </span>
            )}
          </div>
          <span className="leg-item__mins">{`${leg.durationMins} min`}</span>
        </div>
        {(mode || !isBackup) && (
          <div className="leg-item__stops">{describeStops(leg)}</div>
        )}
        {delays && <div className="leg-item__metrics">{delays}</div>}
      </div>
    </li>
  );
}

/** Draw a journey, or more quietly, another way to go. */
export function Steps({
  journey,
  homebound,
  lineStatuses,
  isBackup = false,
}: {
  readonly journey: Journey;
  readonly homebound: boolean;
  readonly lineStatuses: LineStatuses | undefined;
  readonly isBackup?: boolean;
}) {
  const { leaveArriveMins: times } = journey;
  const steps = listSteps(journey, homebound);
  const showBar = shouldShowDurationBar(steps);
  const hasMultipleSteps = steps.length > 1;
  return (
    <>
      {times && (
        <p className="inspector-disclosure__text leave-arrive">
          {`Leave ${formatClockMins(times[0])}, arrive ${formatClockMins(times[1])} with no delays`}
        </p>
      )}
      {showBar && <DurationBar steps={steps} />}
      <ol className="leg-list">
        {steps.length === 0 && <li>No route available</li>}
        {steps.map((step, index) => {
          const hasNext = index < steps.length - 1;
          const isLast = !hasNext;
          return "label" in step ? (
            <Walk
              key={index}
              step={step}
              hasNext={hasNext}
              isArrival={isLast && hasMultipleSteps}
            />
          ) : (
            <Ride
              key={index}
              leg={step}
              lineStatuses={lineStatuses}
              isBackup={isBackup}
              hasNext={hasNext}
              isLast={isLast}
              hasMultipleSteps={hasMultipleSteps}
            />
          );
        })}
      </ol>
    </>
  );
}

/** Link to the same journey in TfL's planner, and say what that leaves out. */
export function TflCheck({ journey }: { readonly journey: ShownJourney }) {
  const check = describeTflCheck(journey, new Date());
  if (!check) return null;
  const { homebound, pin } = journey;
  return (
    <p className="inspector-disclosure__text tfl-check">
      <a
        className="home-link"
        href={check.href}
        target="_blank"
        // Leave out the referrer too, as property links do.
        rel="noopener noreferrer"
        // Ask again for a tab left open, as TfL ignores a day that has passed.
        onClick={({ currentTarget }) => {
          currentTarget.href = describeTflCheck(journey, new Date())!.href;
        }}
      >
        Check this journey on TfL
        {/* Tell two workplaces apart when only the link is read out. */}
        <span className="sr-only">
          {` ${homebound ? "from" : "to"} ${pin.label}`}
        </span>
      </a>
      {check.note && ` ${check.note}`}
    </p>
  );
}

/** Offer another station that costs little more, once that is known. */
function OtherStationLine({
  view,
  journey: { legs, pin },
  index,
}: {
  readonly view: AreaDetailsView;
  readonly journey: Journey;
  readonly index: number;
}) {
  const { backups, details } = view;
  if (view.engineSource === "demo" || !legs.some(({ mode }) => mode)) return null;
  const homebound = isHomebound(view.trip);
  const { main, otherStation: other } = backups?.workplaces[index] ?? {};
  const minsToEdge = getTripMins(view) - (backups?.edgeMins ?? 0);
  const [name, time] =
    main && other ? describeOtherStation(other, main, homebound, minsToEdge) : [];
  return (
    // Keep a line for it, so that nothing below moves when it arrives.
    <div className="other-station">
      {other && (
        <details key={details.h3Index} className="backup">
          <summary className="fold__summary">
            <span>{name}</span>
            <span className="sr-only">: </span>
            <strong>{time}</strong>
          </summary>
          <Steps
            journey={{ ...other, pin } as Journey}
            homebound={homebound}
            lineStatuses={view.lineStatuses}
            isBackup
          />
        </details>
      )}
    </div>
  );
}

/** Draw one workplace's route, ending with how to check it. */
function Route({
  view,
  journey,
  title,
  index,
}: {
  readonly view: AreaDetailsView;
  readonly journey: Journey;
  readonly title: string | null;
  readonly index: number;
}) {
  const { pin, legs, directWalkMins } = journey;
  const homebound = isHomebound(view.trip);
  return (
    <section className="inspector-section">
      {title && <h5 className="inspector-section__title">{title}</h5>}
      <Steps
        journey={journey}
        homebound={homebound}
        lineStatuses={view.lineStatuses}
      />
      {/* The engine only times walks that are short enough to suggest. */}
      {legs.length > 0 && directWalkMins !== undefined && (
        <p className="inspector-disclosure__text walk-alternative">
          {`Walk-only alternative: about ${directWalkMins} min directly ${homebound ? "from" : "to"} ${nameOffice(pin)} (no rail delay risk).`}
        </p>
      )}
      <TflCheck
        journey={{
          ...journey,
          homebound,
          mins: getTripMins(view),
          homeCoords: view.details.homeCoords,
        }}
      />
      <OtherStationLine view={view} journey={journey} index={index} />
    </section>
  );
}

export function getJourneySection(view: AreaDetailsView): Section {
  const { details, trip, pinA, pinB, engineSource, trainFrequency } = view;
  const homebound = isHomebound(trip);
  const key = "journey";
  const title = pinB
    ? "Journeys"
    : `Journey ${homebound ? "from" : "to"} ${pinA.label}`;
  const startsOpen = true;
  if (details.loading) return loadingSection(key, title, { startsOpen });
  const [first, second] = getJourneys(details, pinA, pinB);
  const isDemo = engineSource === "demo";
  const legs = [...first.legs, ...(second?.legs ?? [])];
  const modes = legs.flatMap(({ mode }) => mode ?? []);
  const lineA = describeRoute(first, homebound);
  const isDisrupted = legs.some((leg) => findDisruption(leg, view.lineStatuses));
  return {
    key,
    title,
    startsOpen,
    line: second
      ? `A: ${lineA} \u00b7 B: ${describeRoute(second, homebound)}`
      : lineA,
    // Say so even while the journey is closed.
    value: isDisrupted ? "Disrupted now" : "",
    isWarning: isDisrupted,
    note: lineNote(modes),
    // Keep a line for how often trains run until that is known.
    frequency: trainFrequency
      ? formatTiming(trainFrequency)
      : trainFrequency === undefined
        ? "\u2026"
        : "",
    content: (
      <>
        {!isDemo && modes.length > 0 && <TrainFacts view={view} />}
        <Route
          view={view}
          journey={first}
          index={0}
          title={pinB && `Workplace A: ${first.pin.label}`}
        />
        {second && (
          <Route
            view={view}
            journey={second}
            index={1}
            title={`Workplace B: ${second.pin.label}`}
          />
        )}
      </>
    ),
  };
}
