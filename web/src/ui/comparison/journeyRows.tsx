/** List the rows for how often trains run, how busy they are and the way in. */
import { useEffect, useState } from "react";
import type { RidesRequest, RideTiming } from "../../worker/rideTiming";
import {
  formatClockMins,
  isHomebound,
  type Backups,
  type HexExplanation,
  type LastTrain,
} from "../../worker/types";
import { findWorst, listLosses } from "../backupText";
import { crowdingNote, describeCrowding } from "../crowding";
import type { Figure } from "../figure";
import { notes } from "../figureInfo";
import { roundLastTrain } from "../lastTrainLine";
import {
  describeFrequency,
  getKnownTiming,
  getTiming,
} from "../trainFrequency";
import { useCrowding } from "../useCrowding";
import { ModeIcon } from "../modeIcon";
import { resolveColumnAccess, type ComparisonModePill } from "./access";
import { classNames } from "../classNames";
import type { Column } from "./columns";
import type { ComparisonPanelViewState, TableHandlers } from "./panel";
import { FigureText, type Row } from "./rows";

const MAX_VISIBLE_MODE_PILLS = 3;

/** Ask how often an area's trains run, as only the worker can tell. */
function Frequency({ exp }: { readonly exp: HexExplanation }) {
  const request = exp.ridesRequest;
  const [answer, setAnswer] = useState<{
    readonly request: RidesRequest;
    readonly timing: RideTiming | null;
  }>();
  useEffect(() => {
    if (!request) return;
    let isWanted = true;
    void getTiming(request, () => isWanted).then((timing) => {
      if (isWanted) setAnswer({ request, timing });
    });
    return () => {
      isWanted = false;
    };
  }, [request]);
  if (!request) return <FigureText value="No trains" isMuted />;
  // Drop an answer for the last route, and use one that area details found.
  const timing =
    answer?.request === request ? answer.timing : getKnownTiming(exp);
  return <FigureText {...describeFrequency(timing)} />;
}

/** Say how busy an area's trains are, once the figures have downloaded. */
function Crowding({ exp }: { readonly exp: HexExplanation }) {
  const summary = useCrowding(exp);
  if (summary === undefined) return <FigureText value={"\u2026"} isMuted />;
  return <FigureText {...describeCrowding(summary)} />;
}

function ModePills({ pills }: { readonly pills: readonly ComparisonModePill[] }) {
  if (pills.length === 0) return null;
  const hidden = pills.length - MAX_VISIBLE_MODE_PILLS;
  return (
    <div className="comparison-modes">
      {pills
        .slice(0, MAX_VISIBLE_MODE_PILLS)
        .map(({ label, className, mode }) => (
          <span key={label} className={className}>
            <ModeIcon mode={mode} label={label} />
            {label}
          </span>
        ))}
      {hidden > 0 && (
        <span className="comparison-modes__more">{`+${hidden}`}</span>
      )}
    </div>
  );
}

export function describeLastTrain(train: LastTrain | undefined): Figure | null {
  if (!train) return null;
  // The later the better, so rank them backwards.
  if (train.nightGapMins) {
    return { value: "All night", rank: -Number.MAX_VALUE };
  }
  const mins = roundLastTrain(train);
  return { value: formatClockMins(mins), rank: -mins };
}

/** Give the worst that can happen if one line on an area's journey stops. */
function describeWorst(
  backups: Backups | null | undefined,
  { trip, times }: ComparisonPanelViewState,
): Figure {
  if (backups === null) return { value: "Not known", isMuted: true };
  // Keep room for the second line, so that the row does not grow.
  if (!backups) return { value: "\u2026", sub: "\u00a0", isMuted: true };
  const { workplaces, edgeMins } = backups;
  const tripMins =
    times[isHomebound(trip) ? "eveningDepartMins" : "morningArriveMins"];
  const worst = findWorst(
    workplaces.map((one) => listLosses(one, edgeMins, trip, tripMins)),
  );
  if (!worst) return { value: "About as long", rank: 0 };
  const { workplace, without, time, change, longerMins, drive, isDoubtful } =
    worst;
  // Rank by the minutes on screen, or last if there is no other way.
  const rank = worst.shownMins ?? Number.MAX_VALUE;
  // Lead with the change, as another row has the usual time.
  const [value, sub] =
    longerMins !== undefined
      ? [
          `+${longerMins} min`,
          [`${time} ${without}`, drive].filter(Boolean).join(", "),
        ]
      : change
        ? [change[0]!.toUpperCase() + change.slice(1), `${time} ${without}`]
        : [time, without];
  return { value, sub: `${workplace}${sub}`, rank, isUnsure: isDoubtful };
}

export function listJourneyRows(
  view: ComparisonPanelViewState,
  columns: readonly Column[],
  { getLastTrain, getBackups }: TableHandlers,
): readonly (Row | false)[] {
  const isDemo = view.engineSource === "demo";
  const lastTrains = columns.map(({ hexId }) => getLastTrain?.(hexId)?.weeknight);
  return [
    !isDemo &&
      columns.some(({ exp }) => exp?.ridesRequest) && {
        metric: "frequency",
        label: "How often",
        note: notes.frequency,
        figures: columns.map(
          ({ exp }) => exp && { value: <Frequency exp={exp} /> },
        ),
      },
    !isDemo && {
      metric: "backups",
      label: "If a line stops",
      figures: columns.map(
        ({ exp, hexId }) =>
          exp &&
          (exp.ridesRequest
            ? describeWorst(getBackups?.(hexId), view)
            : { value: "No trains", isMuted: true }),
      ),
    },
    !isDemo && {
      metric: "crowding",
      label: "How busy",
      note: crowdingNote,
      figures: columns.map(
        ({ exp }) => exp && { value: <Crowding exp={exp} /> },
      ),
    },
    lastTrains.some(Boolean) && {
      metric: "last-train",
      label: `Last weeknight train home${view.coupleMode ? ` from ${view.pinALabel}` : ""}`,
      note: notes.lastTrain,
      figures: lastTrains.map(describeLastTrain),
    },
    {
      metric: "access",
      label: "Access and transport",
      cellClassName: "comparison-cell--access",
      figures: columns.map(({ exp, cell }) => {
        const access = resolveColumnAccess(
          exp,
          cell,
          view.coupleMode,
          view.loading,
        );
        return {
          value: (
            <span
              className={classNames(
                "comparison-cell__value comparison-access-text",
                access.muted && "is-muted",
              )}
            >
              {access.text}
            </span>
          ),
          rank: access.comparableMins,
          sub: <ModePills pills={access.pills} />,
        };
      }),
    },
  ];
}
