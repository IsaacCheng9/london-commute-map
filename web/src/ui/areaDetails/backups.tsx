/** Show another way to go if a line on the journey stops. */
import { useState } from "react";
import type { AreaDetailsView } from "../../app/areaDetails";
import { nameService } from "../../worker/services";
import {
  formatClockMins,
  isHomebound,
  type BackupJourney,
  type ResolvedPin,
} from "../../worker/types";
import type { Journey } from "../journeys";
import {
  findWorst,
  listLosses,
  type Loss,
  type WorstLoss,
} from "../backupText";
import { getTripMins } from "./figures";
import { loadingSection, type Section } from "./fold";
import { Steps } from "./journey";
import { capitalise, findDisruption, shortLineName } from "./journeyText";
import { getLineColour } from "./lineColour";

const TITLE = "If a line stops";
const NO_RIDES = "This journey uses no trains or buses";
const NO_ROUTE = "No route available";
/** TfL's codes for suspended, part suspended and severe delays. */
const STOPPED_CODES = new Set([2, 3, 6]);

/** A replacement transit line or fallback access mode for a backup route. */
export interface ReplacementLine {
  readonly key: string;
  readonly label: string;
  readonly colour?: string;
}

/** Severity tier for a backup route's extra time or lack of route. */
export type BackupSeverity = "good" | "mild" | "moderate" | "heavy" | "severe";

/** Extract ordered unique replacement transit lines, or a Walk/Cycle/Drive pill. */
export function extractReplacementLines(
  backup: BackupJourney | undefined,
): ReplacementLine[] {
  if (!backup || backup.mins === null) return [];
  const seen = new Set<string>();
  const lines: ReplacementLine[] = [];
  for (const leg of backup.legs) {
    if (leg.mode === undefined) continue;
    const service = nameService(leg.routeName);
    if (seen.has(service)) continue;
    seen.add(service);
    lines.push({
      key: service,
      label: shortLineName(leg.mode, leg.routeName),
      colour: getLineColour(leg.mode, leg.routeName),
    });
  }
  if (lines.length > 0) return lines;
  const fallback =
    backup.accessMode === "drive"
      ? "Drive"
      : backup.accessMode === "cycle"
        ? "Cycle"
        : "Walk";
  return [{ key: fallback.toLowerCase(), label: fallback }];
}

/** Classify the worst backup impact into a colour severity tier. */
export function getBackupSeverity(
  worst: WorstLoss | undefined,
): BackupSeverity {
  if (!worst) return "good";
  if (!worst.backup || worst.backup.mins === null) return "severe";
  const extra = worst.longerMins ?? worst.shownMins ?? worst.backup.lossMins;
  if (extra <= 5) return "mild";
  if (extra <= 12) return "moderate";
  if (extra <= 20) return "heavy";
  return "severe";
}

/** Format the right-hand summary value for the collapsed If a line stops row. */
function formatBackupSummaryValue(worst: WorstLoss | undefined): string {
  if (!worst || !worst.backup) return "";
  if (worst.backup.mins === null) {
    return worst.isDoubtful ? "Not certain" : "No route";
  }
  const prefix = worst.isDoubtful ? "At most " : "";
  if (worst.longerMins !== undefined && worst.longerMins > 0) {
    return `${prefix}${worst.backup.mins}m (+${worst.longerMins}m)`;
  }
  return `${prefix}${worst.backup.mins}m`;
}

/** Render coloured replacement line pills (or neutral Walk/Cycle/Drive pill). */
function ReplacementPills({
  lines,
}: {
  readonly lines: readonly ReplacementLine[];
}) {
  return (
    <span className="mv-pills">
      {lines.map(({ key, label, colour }) => (
        <span
          key={key}
          className={
            colour ? "mv-line-pill" : "mv-line-pill mv-line-pill--neutral"
          }
          style={colour ? { backgroundColor: colour } : undefined}
        >
          {label}
        </span>
      ))}
    </span>
  );
}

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
  const replacements = extractReplacementLines(backup);
  const row = (
    <>
      <div className="backup__head">
        <Heading className="backup__title">{capitalise(without)}</Heading>
        {replacements.length > 0 && (
          <span className="backup__via">
            <span className="mv-arrow" aria-hidden="true">
              {"\u2192"}
            </span>
            <ReplacementPills lines={replacements} />
          </span>
        )}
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
}: {
  readonly view: AreaDetailsView;
  readonly losses: AllLosses;
}) {
  const { pinA, pinB, backups } = view;
  const [openWays, setOpenWays] = useState<Record<string, boolean>>({});
  return (
    <>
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
  const drawWays = (losses: AllLosses = []) => (
    <Ways key={details.h3Index} view={view} losses={losses} />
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
  const note = [
    "Other lines get busier when one stops, and a track fault can stop more than one company.",
    "Timetable times, without delays.",
    losses.flat().some(({ isDoubtful }) => isDoubtful) && edge,
  ]
    .filter(Boolean)
    .join(" ");
  const severity = getBackupSeverity(worst);
  const replacements = extractReplacementLines(worst?.backup);
  const extraDetail =
    worst && worst.backup?.mins !== null
      ? worst.longerMins === undefined
        ? worst.change
        : worst.drive || ""
      : "";
  const plainLine = !worst
    ? "Another way takes about as long"
    : worst.backup!.mins === null
      ? `${worst.workplace}${worst.time} ${worst.without}`
      : `${worst.workplace}${capitalise(worst.without)}: ${[worst.time.toLowerCase(), worst.change].filter(Boolean).join(", ")}`;
  const summaryContent = !worst ? (
    <span className="mv-status-row">
      <span
        className="mv-dot mv-dot--backup-good"
        data-backup-severity="good"
        aria-hidden="true"
      />
      <span className="mv-status-row__text">
        Another way takes about as long
      </span>
    </span>
  ) : worst.backup!.mins === null ? (
    <span className="mv-status-row">
      <span
        className={`mv-dot mv-dot--backup-${severity}`}
        data-backup-severity={severity}
        aria-hidden="true"
      />
      <span className="mv-status-row__text">
        {`${worst.workplace}${capitalise(worst.without)} \u2192 ${worst.time}`}
      </span>
    </span>
  ) : (
    <span className="mv-backup-summary">
      <span
        className={`mv-dot mv-dot--backup-${severity}`}
        data-backup-severity={severity}
        aria-hidden="true"
      />
      <span className="mv-backup-summary__prefix">
        {`${worst.workplace}${capitalise(worst.without)}`}
      </span>
      <span className="mv-arrow" aria-hidden="true">
        {"\u2192"}
      </span>
      <ReplacementPills lines={replacements} />
      {extraDetail && (
        <span className="mv-backup-summary__note">
          {`\u00b7 ${extraDetail}`}
        </span>
      )}
    </span>
  );
  return {
    key,
    title: TITLE,
    isSecondary: true,
    line: plainLine,
    summaryContent,
    value: formatBackupSummaryValue(worst),
    note,
    content: drawWays(losses),
  };
}
