/** Show another way to go if a line on the journey stops. */
import { useState, type ReactNode } from "react";
import type { AreaDetailsView } from "../../app/areaDetails";
import { nameService } from "../../worker/services";
import {
  formatClockMins,
  isHomebound,
  type ResolvedPin,
} from "../../worker/types";
import type { Journey } from "../journeys";
import { findWorst, listLosses, type Loss } from "../backupText";
import { getTripMins } from "./figures";
import { loadingSection, type Section } from "./fold";
import { Steps } from "./journey";
import { capitalise, findDisruption } from "./journeyText";

const TITLE = "If a line stops";
const NO_RIDES = "This journey uses no trains or buses";
const NO_ROUTE = "No route available";
/** TfL's codes for suspended, part suspended and severe delays. */
const STOPPED_CODES = new Set([2, 3, 6]);

/** Lead with what another way costs, then the rest in smaller text. */
function describeCost({
  time,
  change,
  longerMins,
  drive,
  backup,
  isDoubtful,
}: Loss): [cost: string, rest?: string] {
  if (longerMins !== undefined) {
    return [
      `${isDoubtful ? "At most " : ""}${longerMins} min longer`,
      [`${backup!.mins} min`, drive].filter(Boolean).join(", "),
    ];
  }
  return change ? [capitalise(change), time] : [time];
}

/** Name the lines on another way that are in trouble now, once each. */
function LiveBadges({ view, loss }: { readonly view: AreaDetailsView; readonly loss: Loss }) {
  const disrupted = new Map(
    loss.backup?.legs.flatMap((leg) => {
      const status = findDisruption(leg, view.lineStatuses);
      return status ? [[nameService(leg.routeName), status]] : [];
    }),
  );
  return [...disrupted].map(([name, { severity, reason, statusDescription }]) => (
    <span
      key={name}
      className={`leg-live-badge leg-live-badge--${severity}`}
      title={reason || undefined}
    >
      {`${name}: ${statusDescription}`}
    </span>
  ));
}

function Backup({
  view,
  loss,
  pin,
  headingTag: Heading,
  isOpen,
  onToggle,
}: {
  readonly view: AreaDetailsView;
  readonly loss: Loss;
  readonly pin: ResolvedPin;
  readonly headingTag: "h5" | "h6";
  readonly isOpen: boolean;
  readonly onToggle: (isOpen: boolean) => void;
}) {
  const { without, backup } = loss;
  const [cost, rest] = describeCost(loss);
  const row = (
    <>
      <div>
        <Heading className="backup__title">{capitalise(without)}</Heading>
        <LiveBadges view={view} loss={loss} />
      </div>
      <span className="sr-only">: </span>
      <strong className="backup__extra">
        {cost}
        {rest && <small>{rest}</small>}
      </strong>
    </>
  );
  if (!backup || backup.mins === null) {
    return (
      <div className="backup">
        <div className="fold__summary">{row}</div>
      </div>
    );
  }
  return (
    <details
      className="backup"
      open={isOpen}
      onToggle={({ currentTarget }) => onToggle(currentTarget.open)}
    >
      <summary className="fold__summary">{row}</summary>
      <Steps
        journey={{ accessMode: "walk", ...backup, pin } as Journey}
        homebound={isHomebound(view.trip)}
        lineStatuses={view.lineStatuses}
        isBackup
      />
    </details>
  );
}

type AllLosses = readonly (readonly Loss[])[];

/** List the ways to each workplace, and remember which of them are open. */
function Ways({
  view,
  losses,
  children,
}: {
  readonly view: AreaDetailsView;
  readonly losses: AllLosses;
  readonly children: ReactNode;
}) {
  const { pinA, pinB, backups } = view;
  const [openWays, setOpenWays] = useState<Record<string, boolean>>({});
  return (
    <>
      {children}
      {losses.map((list, index) => {
        const pin = index === 0 ? pinA : pinB!;
        return (
          <section key={index} className="inspector-section">
            {pinB && (
              <h5 className="inspector-section__title">
                {`Workplace ${"AB"[index]}: ${pin.label}`}
              </h5>
            )}
            {list.length === 0 && (
              <p className="inspector-disclosure__text">
                {`${backups!.workplaces[index]!.main.mins === null ? NO_ROUTE : NO_RIDES}.`}
              </p>
            )}
            {list.map((loss) => {
              const way = `${index} ${loss.without}`;
              return (
                <Backup
                  key={way}
                  view={view}
                  loss={loss}
                  pin={pin}
                  headingTag={pinB ? "h6" : "h5"}
                  isOpen={openWays[way] ?? false}
                  onToggle={(isOpen) =>
                    setOpenWays((ways) => ({ ...ways, [way]: isOpen }))
                  }
                />
              );
            })}
          </section>
        );
      })}
    </>
  );
}

/** Return the area's rides, or none in the demo, which has no timetable. */
const getLegs = ({ details, engineSource }: AreaDetailsView) =>
  engineSource === "demo" ? [] : [...details.legs, ...(details.pinBLegs ?? [])];

/** Point to the other ways while a line on the journey is in trouble. */
export function StoppedLine({ view }: { readonly view: AreaDetailsView }) {
  if (view.backups === null) return null;
  const stopped = new Set(
    getLegs(view).flatMap((leg) => {
      const status = findDisruption(leg, view.lineStatuses);
      return status && STOPPED_CODES.has(status.severityCode)
        ? `${nameService(leg.routeName)}: ${status.statusDescription.toLowerCase()} now`
        : [];
    }),
  );
  if (stopped.size === 0) return null;
  return (
    <p className="normal-route">
      {`${[...stopped].join(". ")}. See '${TITLE}' below.`}
    </p>
  );
}

export function getBackupsSection(view: AreaDetailsView): Section | null {
  const { details, engineSource, trip, backups } = view;
  if (engineSource === "demo") return null;
  const key = "backups";
  // Draw this while it loads too, as it remembers what is open.
  const drawWays = (losses: AllLosses = [], text?: ReactNode) => (
    <Ways key={details.h3Index} view={view} losses={losses}>
      {text}
    </Ways>
  );
  const loading = loadingSection(key, TITLE, {
    isSecondary: true,
    content: drawWays(),
  });
  if (details.loading) return loading;
  const say = (line: string, more = `${line}.`): Section => ({
    ...{ key, title: TITLE, line, isSecondary: true },
    content: <p className="inspector-disclosure__text">{more}</p>,
  });
  // The unlettered figures are for the longer commute, or the missing one.
  if (!getLegs(view).some(({ mode }) => mode)) {
    return say(details.walkMins === undefined ? NO_ROUTE : NO_RIDES);
  }
  if (backups === undefined) return loading;
  if (backups === null) {
    const failed = "Couldn't look for other ways";
    return say(failed, `${failed}. Reload the page to try again.`);
  }
  const { workplaces, edgeMins } = backups;
  const homebound = isHomebound(trip);
  const losses = workplaces.map((workplace) =>
    listLosses(workplace, edgeMins, trip, getTripMins(view)),
  );
  const worst = findWorst(losses);
  const edge = `The map's timetable ${homebound ? "ends" : "starts"} at ${formatClockMins(edgeMins)}, so a quicker way may be missing.`;
  return {
    key,
    title: TITLE,
    isSecondary: true,
    line: !worst
      ? "Another way takes about as long"
      : worst.backup!.mins === null
        ? `${worst.workplace}${worst.time} ${worst.without}`
        : `${worst.workplace}${capitalise(worst.without)}: ${[worst.time.toLowerCase(), worst.change].filter(Boolean).join(", ")}`,
    value: "Scheduled",
    content: drawWays(
      losses,
      <p className="inspector-disclosure__text">
        {"Other lines get busier when one stops, and a track fault can stop more than one company."}
        {losses.flat().some(({ isDoubtful }) => isDoubtful) && ` ${edge}`}
      </p>,
    ),
  };
}
