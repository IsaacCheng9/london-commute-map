/** List the rows for how often trains run, how busy they are and the way in. */
import { useEffect, useLayoutEffect, useState } from "react";
import type { RidesRequest, RideTiming } from "../../worker/rideTiming";
import { formatClockMins, type HexExplanation, type LastTrain } from "../../worker/types";
import {
  crowdingNote,
  describeCrowding,
  withSummary,
  type CrowdingSummary,
} from "../crowding";
import type { Figure } from "../figure";
import { notes } from "../figureInfo";
import { roundLastTrain } from "../lastTrainLine";
import {
  describeFrequency,
  getKnownTiming,
  getTiming,
} from "../trainFrequency";
import { resolveColumnAccess, type ComparisonModePill } from "./access";
import { classNames } from "./classNames";
import type { Column } from "./columns";
import type { ComparisonPanelViewState } from "./panel";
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
  const [answer, setAnswer] = useState<{
    readonly exp: HexExplanation;
    readonly summary: CrowdingSummary | null;
  }>();
  // Do this before the page is painted, as the figures are often here already.
  // Do it on every redraw, to try again if they could not be downloaded.
  useLayoutEffect(() => {
    let isWanted = true;
    withSummary(exp, (summary) => {
      if (isWanted) setAnswer({ exp, summary });
    });
    return () => {
      isWanted = false;
    };
  }, [exp]);
  // Drop an answer for the last route.
  const isCurrent =
    answer?.exp.legs === exp.legs && answer.exp.pinBLegs === exp.pinBLegs;
  if (!isCurrent) return <FigureText value={"\u2026"} isMuted />;
  return <FigureText {...describeCrowding(answer.summary)} />;
}

function ModePills({ pills }: { readonly pills: readonly ComparisonModePill[] }) {
  if (pills.length === 0) return null;
  const hidden = pills.length - MAX_VISIBLE_MODE_PILLS;
  return (
    <div className="comparison-modes">
      {pills.slice(0, MAX_VISIBLE_MODE_PILLS).map(({ key, label, className }) => (
        <span key={key} className={className}>
          {label}
        </span>
      ))}
      {hidden > 0 && (
        <span className="comparison-modes__more">{`+${hidden}`}</span>
      )}
    </div>
  );
}

function describeLastTrain(train: LastTrain | undefined): Figure | null {
  if (!train) return null;
  // The later the better, so rank them backwards.
  if (train.nightGapMins) {
    return { value: "All night", rank: -Number.MAX_VALUE };
  }
  const mins = roundLastTrain(train);
  return { value: formatClockMins(mins), rank: -mins };
}

export function listJourneyRows(
  view: ComparisonPanelViewState,
  columns: readonly Column[],
  getLastTrain: ((h3Index: string) => LastTrain | undefined) | undefined,
): readonly (Row | false)[] {
  const isDemo = view.engineSource === "demo";
  const lastTrains = columns.map(({ hexId }) => getLastTrain?.(hexId));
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
