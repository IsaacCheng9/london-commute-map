/** The journey to each workplace, step by step, and what its trains are like. */
import { Fragment } from "react";
import type { AreaDetailsView } from "../../app/areaDetails";
import type { LineStatuses } from "../../app/statusPills";
import {
  formatClockMins,
  isHomebound,
  type HexExplanation,
  type RouteLeg,
} from "../../worker/types";
import { airConditioningNote, describeAirConditioning } from "../airConditioning";
import { classNames } from "../classNames";
import { crowdingNote, describeBusiest } from "../crowding";
import { describeOtherStation } from "../backupText";
import { lineNote, notes } from "../figureInfo";
import { getJourneys, type Journey } from "../journeys";
import { nameOffice } from "../officeWalk";
import { describeTflCheck, type ShownJourney } from "../tflJourneyLink";
import { formatTiming } from "../trainFrequency";
import { getTubeLineSlug } from "../tubeLines";
import { useCrowding } from "../useCrowding";
import { getTripMins } from "./figures";
import { loadingSection, type Section } from "./fold";
import {
  MODE_LABELS,
  describeLegDelays,
  describeRoute,
  findDisruption,
  listSteps,
  type WalkStep,
} from "./journeyText";

function Walk({ step: { label, mins, caption } }: { readonly step: WalkStep }) {
  return (
    <li className="leg-item leg-item--walk">
      <div className="leg-item__head">
        <span className="leg-item__route">{label}</span>
        <span className="leg-item__mins">{`${mins} min`}</span>
      </div>
      {caption && <p className="snap-caption">{caption}</p>}
    </li>
  );
}

/** Draw one ride, or a walk between two stops. */
function Ride({
  leg,
  lineStatuses,
  isBackup,
}: {
  readonly leg: RouteLeg;
  readonly lineStatuses: LineStatuses | undefined;
  readonly isBackup: boolean;
}) {
  const { mode, routeName } = leg;
  const slug = mode === "tube" ? getTubeLineSlug(routeName) : null;
  const disruption = findDisruption(leg, lineStatuses);
  const delays = isBackup ? null : describeLegDelays(leg);
  return (
    <li className="leg-item">
      <div className="leg-item__head">
        <div className="leg-item__left">
          {mode && (
            <span
              className={classNames(
                `mode-tag mode-tag--${mode}`,
                slug !== null && `mode-tag--tube-${slug}`,
              )}
            >
              {MODE_LABELS[mode]}
            </span>
          )}
          <strong className="leg-item__route">{routeName}</strong>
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
        <div className="leg-item__stops">
          {`${leg.fromStop} \u2192 ${leg.toStop}`}
        </div>
      )}
      {delays && <div className="leg-item__metrics">{delays}</div>}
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
  return (
    <>
      {times && (
        <p className="inspector-disclosure__text leave-arrive">
          {`Leave ${formatClockMins(times[0])}, arrive ${formatClockMins(times[1])} with no delays`}
        </p>
      )}
      <ol className="leg-list">
        {steps.length === 0 && <li>No route available</li>}
        {steps.map((step, index) =>
          "label" in step ? (
            <Walk key={index} step={step} />
          ) : (
            <Ride
              key={index}
              leg={step}
              lineStatuses={lineStatuses}
              isBackup={isBackup}
            />
          ),
        )}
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

/** Say how busy the trains are, once the figures have downloaded. */
export function CrowdingLine({
  exp,
  redraw,
}: {
  readonly exp: HexExplanation;
  readonly redraw?: object;
}) {
  const summary = useCrowding(exp, redraw);
  return (
    <p className="inspector-disclosure__text inspector-crowding">
      {"How busy: "}
      {summary ? (
        <>
          <strong>{summary.band}</strong>
          {describeBusiest(summary)}
        </>
      ) : (
        "\u2026"
      )}
    </p>
  );
}

/** Say which trains have air conditioning, as describeAirConditioning found. */
export function AirConditioningLine({
  answers,
}: {
  readonly answers: ReturnType<typeof describeAirConditioning>;
}) {
  return (
    <p className="inspector-disclosure__text inspector-air-conditioning">
      {"Air conditioning: "}
      {answers.map(([answer, lines], index) => (
        <Fragment key={answer}>
          {index > 0 && ", "}
          <strong>{answer}</strong>
          {lines}
        </Fragment>
      ))}
      .
    </p>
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
  const hasCrowding = !isDemo && modes.length > 0;
  const airConditioning = isDemo ? [] : describeAirConditioning(details);
  const hasAirConditioning = airConditioning.length > 0;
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
    note: [
      trainFrequency && notes.frequency,
      lineNote(modes),
      hasCrowding && crowdingNote,
      hasAirConditioning && airConditioningNote,
    ]
      .filter(Boolean)
      .join("\n\n"),
    // Keep a line for how often trains run until that is known.
    frequency: trainFrequency
      ? formatTiming(trainFrequency)
      : trainFrequency === undefined
        ? "\u2026"
        : "",
    content: (
      <>
        {hasCrowding && <CrowdingLine exp={details} redraw={view} />}
        {hasAirConditioning && <AirConditioningLine answers={airConditioning} />}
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
