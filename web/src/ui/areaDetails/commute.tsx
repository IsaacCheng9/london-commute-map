/** The Commute group: the times, with the journey and what can change them. */
import type { AreaDetailsView } from "../../app/areaDetails";
import { nameService } from "../../worker/services";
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
  type ResolvedPin,
  type RouteLeg,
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
import { LOADING, loadingSection, type Section } from "./fold";
import { getJourneySection } from "./journey";
import { describeCushion } from "./journeyText";
import type { AreaActions } from "./panel";

/** Severity tier for a positive bad-day delta on the Times grid. */
export type BadDayDeltaTier = "low" | "medium" | "high";

/** Classify a positive Bad-day delta into green, amber, or coral severity. */
export function getBadDayDeltaTier(
  details: HexExplanation,
  mode: ReliabilityMode,
): BadDayDeltaTier | null {
  if (mode !== "p90") return null;
  const { scheduledMins, p90Mins } = details;
  if (scheduledMins === null || p90Mins === null) return null;
  const diff = p90Mins - scheduledMins;
  if (diff <= 0) return null;
  if (diff <= 3) return "low";
  if (diff <= 9) return "medium";
  return "high";
}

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
        {RELIABILITY_MODES.map((mode) => {
          const deltaTier = getBadDayDeltaTier(details, mode);
          return (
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
              <span
                className={classNames(
                  "horizon-stat__delta",
                  deltaTier !== null && `horizon-stat__delta--${deltaTier}`,
                )}
                data-delta-tier={deltaTier ?? undefined}
              >
                {deltaTier && (
                  <span
                    className={`mv-dot mv-dot--delta-${deltaTier}`}
                    aria-hidden="true"
                  />
                )}
                {describeDelta(details, mode)}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

interface HeadlineRisk {
  readonly service: string;
  readonly cancelPct: number;
  readonly p90DelayMins: number;
}

const WASM_RISK_RE =
  /Biggest risk \u2013 ([^:]+): .+?, (\d+(?:\.\d+)?)% cancelled, (\d+(?:\.\d+)?) min late/;
const DEMO_RISK_RE =
  /(\d+(?:\.\d+)?)% cancellation rate and a (\d+(?:\.\d+)?) min delay on (.+?) on a bad day/;

/** Identify which workplace owns the longer commute from the driver text. */
function findBindingWorkplace(
  driver: string,
  pinA: ResolvedPin,
  pinB: ResolvedPin,
): "A" | "B" | null {
  if (pinA.label === pinB.label) return null;
  for (const [tag, label] of [
    ["B", pinB.label],
    ["A", pinA.label],
  ] as const) {
    if (
      driver.startsWith(`The longer commute is for ${label}.`) ||
      driver.startsWith(`The longer commute is for ${label}:`)
    ) {
      return tag;
    }
  }
  return null;
}

/** Pick the headline delay risk from the driver text or the route's transit legs. */
function findHeadlineRisk(
  driver: string,
  legs: readonly RouteLeg[],
): HeadlineRisk | null {
  const wasmMatch = WASM_RISK_RE.exec(driver);
  if (wasmMatch) {
    return {
      service: wasmMatch[1]!.trim(),
      cancelPct: Number(wasmMatch[2]),
      p90DelayMins: Number(wasmMatch[3]),
    };
  }
  const demoMatch = DEMO_RISK_RE.exec(driver);
  if (demoMatch) {
    return {
      service: nameService(demoMatch[3]!.trim()),
      cancelPct: Number(demoMatch[1]),
      p90DelayMins: Number(demoMatch[2]),
    };
  }
  let worst: RouteLeg | null = null;
  for (const leg of legs) {
    if (leg.mode === undefined) continue;
    if (
      !worst ||
      leg.p90DelayMins > worst.p90DelayMins ||
      (leg.p90DelayMins === worst.p90DelayMins &&
        leg.cancelRatePct > worst.cancelRatePct)
    ) {
      worst = leg;
    }
  }
  if (!worst || (worst.p90DelayMins <= 0 && worst.cancelRatePct <= 0)) {
    return null;
  }
  return {
    service: nameService(worst.routeName),
    cancelPct: worst.cancelRatePct,
    p90DelayMins: worst.p90DelayMins,
  };
}

/** Severity tier for the collapsed Delays summary dot. */
export type DelaySeverity = "none" | "mild" | "moderate" | "heavy" | "severe";

interface DelaysSummaryInfo {
  readonly line: string;
  readonly severity: DelaySeverity | null;
}

/** Summarise delay risk and its severity tier for the collapsed Delays row. */
export function describeDelaysSummaryWithSeverity(
  details: HexExplanation,
  pinA: ResolvedPin,
  pinB: ResolvedPin | null,
): DelaysSummaryInfo {
  const { scheduledMins, p90Mins, loading } = details;
  const isTooLate = p90Mins === null && scheduledMins !== null;
  if (isTooLate) {
    return {
      line: "A bad day (P90) is too late to time",
      severity: "severe",
    };
  }
  const extra =
    scheduledMins !== null && p90Mins !== null
      ? Math.max(0, p90Mins - scheduledMins)
      : null;
  if (loading) {
    return {
      line:
        extra !== null && extra > 0
          ? `+${extra} min bad day \u00b7 ${LOADING}`
          : LOADING,
      severity: null,
    };
  }
  if (extra === null) {
    return { line: "No delay estimate", severity: null };
  }

  const driver = details.degradationDriver;
  const walkOnlySwitchover =
    pinB !== null &&
    extra > 0 &&
    driver.includes("No rail reliability penalty");
  const binding =
    pinB && !walkOnlySwitchover
      ? findBindingWorkplace(driver, pinA, pinB)
      : null;
  const candidateLegs =
    binding === "B"
      ? (details.pinBLegs ?? [])
      : binding === "A"
        ? details.legs
        : [...details.legs, ...(details.pinBLegs ?? [])];
  const risk = findHeadlineRisk(driver, candidateLegs);
  const hasTransitLeg = candidateLegs.some((leg) => leg.mode !== undefined);
  const cancelPct = risk?.cancelPct ?? 0;

  if (!risk && extra === 0) {
    const isNoRail =
      !hasTransitLeg &&
      (driver.includes("No rail reliability penalty") ||
        details.walkMins !== undefined);
    return {
      line: isNoRail ? "No rail delay risk" : "No major delay risks",
      severity: "none",
    };
  }

  const classify = (): DelaySeverity => {
    if (extra > 15 || cancelPct >= 15) return "severe";
    if (extra > 9 || cancelPct >= 8) return "heavy";
    if (extra > 3 || cancelPct >= 3) return "moderate";
    return "mild";
  };

  const prefix = binding ? `${binding}: ` : "";
  if (risk) {
    const cancelText = risk.cancelPct.toFixed(1);
    if (extra === 0) {
      if (risk.cancelPct >= 1) {
        return {
          line: `${prefix}${risk.service} \u00b7 ${cancelText}% cancelled`,
          severity: classify(),
        };
      }
      return { line: "No major delay risks", severity: "none" };
    }
    const line =
      risk.cancelPct > 0 && cancelText !== "0.0"
        ? `${prefix}${risk.service} \u00b7 ${cancelText}% cancelled \u00b7 +${extra} min bad day`
        : `${prefix}${risk.service} \u00b7 +${extra} min bad day`;
    return { line, severity: classify() };
  }
  return { line: `+${extra} min bad day`, severity: classify() };
}

/** Summarise delay risk in one scannable line for the collapsed Delays row. */
export function describeDelaysSummary(
  details: HexExplanation,
  pinA: ResolvedPin,
  pinB: ResolvedPin | null,
): string {
  return describeDelaysSummaryWithSeverity(details, pinA, pinB).line;
}

function getDelaysSection({
  details,
  trip,
  pinA,
  pinB,
  engineSource,
}: AreaDetailsView): Section {
  const { scheduledMins, p50Mins, p90Mins } = details;
  const isTooLate = p90Mins === null && scheduledMins !== null;
  const key = "reliability";
  const title = "Delays";
  const { line, severity } = describeDelaysSummaryWithSeverity(
    details,
    pinA,
    pinB,
  );
  if (details.loading) {
    return loadingSection(key, title, { line, isSecondary: true });
  }
  const cushion = describeCushion(details, pinB);
  const note = [cushion, details.reliabilityNotice].filter(Boolean).join("\n\n");
  return {
    key,
    title,
    isSecondary: true,
    line,
    summaryContent: severity ? (
      <span className="mv-status-row">
        <span
          className={`mv-dot mv-dot--delay-${severity}`}
          data-delay-severity={severity}
          aria-hidden="true"
        />
        <span className="mv-status-row__text">{line}</span>
      </span>
    ) : undefined,
    value: engineSource === "demo" ? "Illustrative" : "",
    note: note || undefined,
    content: (
      <section className="inspector-driver">
        {isTooLate && (
          <p className="inspector-disclosure__text">
            {tooLateNote(p50Mins === null, isHomebound(trip))}
          </p>
        )}
        <p className="inspector-driver__text">{details.degradationDriver}</p>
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
    value: journey.isWarning
      ? journey.value
      : view.trainFrequency
        ? describeFrequency(view.trainFrequency).value
        : "",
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
      getDelaysSection(view),
      getBackupsSection(view),
      getByTimeSection(view),
    ],
  };
}
