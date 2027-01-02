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
  shortLineName,
  shouldShowDurationBar,
  type Step,
  type WalkStep,
} from "./journeyText";
import { getLineColour } from "./lineColour";
import { TrainFacts } from "./trainFacts";

type SummaryMetaItem =
  | {
      readonly kind: "access";
      readonly verb: "walk" | "cycle" | "drive";
      readonly mins: number;
    }
  | {
      readonly kind: "transit";
      readonly label: string;
      readonly mins: number;
      readonly colour: string;
    };

/** Build compact walk/access and transit pill items for a collapsed journey. */
function buildJourneyMetaItems(steps: readonly Step[]): SummaryMetaItem[] {
  const items: SummaryMetaItem[] = [];
  for (const step of steps) {
    const mins = getStepDurationMins(step);
    if (mins <= 0) continue;
    if ("label" in step) {
      const verb = step.label.startsWith("Cycle ")
        ? "cycle"
        : step.label.startsWith("Drive ")
          ? "drive"
          : "walk";
      const prev = items.at(-1);
      if (prev && prev.kind === "access" && prev.verb === verb) {
        items[items.length - 1] = { ...prev, mins: prev.mins + mins };
      } else {
        items.push({ kind: "access", verb, mins });
      }
      continue;
    }
    if (step.mode !== undefined) {
      items.push({
        kind: "transit",
        label: shortLineName(step.mode, step.routeName),
        mins,
        colour: getLineColour(step.mode, step.routeName),
      });
    } else {
      const prev = items.at(-1);
      if (prev && prev.kind === "access" && prev.verb === "walk") {
        items[items.length - 1] = { ...prev, mins: prev.mins + mins };
      } else {
        items.push({ kind: "access", verb: "walk", mins });
      }
    }
  }
  return items;
}

/** Sum the step minutes for one workplace journey when steps exist. */
function sumStepMins(steps: readonly Step[]): number {
  return steps.reduce((sum, step) => sum + Math.max(0, getStepDurationMins(step)), 0);
}

/** Draw the compact 6px proportional coloured route strip for a collapsed journey. */
function CompactRouteStrip({ steps }: { readonly steps: readonly Step[] }) {
  const segments = steps.flatMap((step, index) => {
    const mins = getStepDurationMins(step);
    if (mins <= 0) return [];
    const isTransit = !("label" in step) && step.mode !== undefined;
    const colour = isTransit
      ? getLineColour(step.mode, step.routeName)
      : undefined;
    const name = "label" in step
      ? step.label
      : step.mode !== undefined
        ? shortLineName(step.mode, step.routeName)
        : nameRoute(step.routeName)[0];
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
  if (segments.length === 0) return null;
  return (
    <span className="mv-route-strip" aria-hidden="true">
      {segments.map(({ key, mins, isTransit, colour, title }) => (
        <span
          key={key}
          className={classNames(
            "mv-route-strip__seg",
            !isTransit && "mv-route-strip__seg--walk",
          )}
          style={
            colour
              ? { flexGrow: mins, backgroundColor: colour }
              : { flexGrow: mins }
          }
          title={title}
        />
      ))}
    </span>
  );
}

/** Render inline walk durations and official coloured line pills. */
function JourneyMetaRow({
  items,
  fallback,
}: {
  readonly items: readonly SummaryMetaItem[];
  readonly fallback: string;
}) {
  if (items.length === 0) {
    return <span className="mv-journey-meta__text">{fallback}</span>;
  }
  return (
    <span className="mv-journey-meta">
      {items.map((item, index) =>
        item.kind === "transit" ? (
          <span
            key={index}
            className="mv-line-pill"
            style={{ backgroundColor: item.colour }}
          >
            {`${item.label} ${item.mins}m`}
          </span>
        ) : (
          <span key={index} className="mv-journey-meta__walk">
            {`${item.mins}m ${item.verb}`}
          </span>
        ),
      )}
    </span>
  );
}

/** Build the collapsed summary content for single or dual-workplace journeys. */
function buildJourneySummaryContent(
  first: Journey,
  second: Journey | undefined,
  homebound: boolean,
) {
  const stepsA = listSteps(first, homebound);
  const hasTransitA = first.legs.some((leg) => leg.mode !== undefined);
  if (!second) {
    if (!hasTransitA || !shouldShowDurationBar(stepsA)) return undefined;
    const items = buildJourneyMetaItems(stepsA);
    return (
      <span className="mv-journey-summary">
        <CompactRouteStrip steps={stepsA} />
        <JourneyMetaRow
          items={items}
          fallback={describeRoute(first, homebound)}
        />
      </span>
    );
  }
  const stepsB = listSteps(second, homebound);
  const hasTransitB = second.legs.some((leg) => leg.mode !== undefined);
  if (
    (!hasTransitA && !hasTransitB) ||
    (stepsA.length === 0 && stepsB.length === 0)
  ) {
    return undefined;
  }
  const totalA = sumStepMins(stepsA);
  const totalB = sumStepMins(stepsB);
  const primarySteps =
    hasTransitA && (!hasTransitB || totalA >= totalB) ? stepsA : stepsB;
  const rows: readonly [string, Journey, readonly Step[], boolean][] = [
    ["A", first, stepsA, hasTransitA],
    ["B", second, stepsB, hasTransitB],
  ];
  return (
    <span className="mv-journey-summary mv-journey-summary--dual">
      {shouldShowDurationBar(primarySteps) && (
        <CompactRouteStrip steps={primarySteps} />
      )}
      <span className="mv-journey-dual">
        {rows.map(([tag, journey, steps, hasTransit]) => (
          <span key={tag} className="mv-journey-dual__row">
            <span className="mv-journey-dual__tag">{`${tag}:`}</span>
            {hasTransit ? (
              <JourneyMetaRow
                items={buildJourneyMetaItems(steps)}
                fallback={describeRoute(journey, homebound)}
              />
            ) : (
              <span className="mv-journey-meta__walk">
                {describeRoute(journey, homebound)}
              </span>
            )}
          </span>
        ))}
      </span>
    </span>
  );
}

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
  const summaryContent = buildJourneySummaryContent(first, second, homebound);
  const journeyTotal =
    !second && details.scheduledMins !== null ? `${details.scheduledMins}m` : "";
  return {
    key,
    title,
    startsOpen,
    line: second
      ? `A: ${lineA} \u00b7 B: ${describeRoute(second, homebound)}`
      : lineA,
    summaryContent,
    // Say so even while the journey is closed.
    value: isDisrupted ? "Disrupted now" : journeyTotal,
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
