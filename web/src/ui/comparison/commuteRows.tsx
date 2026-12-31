/** List the rows for the commute on each kind of day, and how it compares with home. */
import {
  RELIABILITY_MODES,
  formatCommuteMins,
  formatReliabilityLabel,
  getModeMinutes,
  type ReliabilityMode,
} from "../../worker/types";
import { hints } from "../figureInfo";
import { describeHome } from "../homeComparison";
import { describeWorkplaces } from "./access";
import { classNames } from "../classNames";
import type { Column } from "./columns";
import { getRouteOptions } from "./costRows";
import type { ComparisonPanelViewState } from "./panel";
import type { Row } from "./rows";

/** Give each workplace's part of the commute, under the longer of the two. */
function WorkplaceTimes({
  view,
  column: { exp, cell },
}: {
  readonly view: ComparisonPanelViewState;
  readonly column: Column;
}) {
  const parts = describeWorkplaces(view, exp, cell);
  return (
    parts && (
      <span
        className="comparison-cell__sub comparison-cell__couple"
        title={parts.title}
      >
        {parts.text}
      </span>
    )
  );
}

function commuteRow(
  view: ComparisonPanelViewState,
  columns: readonly Column[],
  mode: ReliabilityMode,
): Row {
  const isActive = mode === view.activeMode;
  return {
    metric: mode,
    label: formatReliabilityLabel(mode),
    // Scheduled explains itself, and its hint would wrap on phones.
    hint: mode === "scheduled" ? undefined : hints[mode],
    className: classNames(
      mode === "p90" && "comparison-row--p90",
      isActive && "is-active-horizon",
    ),
    figures: columns.map((column) => {
      const { exp, cell } = column;
      const source = exp ?? cell;
      if (!source) return null;
      const mins = getModeMinutes(source, mode);
      return {
        value: formatCommuteMins(mins, source.scheduledMins),
        isMuted: mins === null,
        rank: mins,
        sub: isActive && (
          <WorkplaceTimes view={view} column={column} />
        ),
      };
    }),
  };
}

/** Set each column against home, which has its own costs if they were given. */
function homeRow(
  view: ComparisonPanelViewState,
  columns: readonly Column[],
): Row | false {
  const { homeView } = view;
  if (!homeView?.home) return false;
  const results = columns.map(({ exp }) =>
    exp
      ? describeHome(exp, homeView, {
          mode: view.activeMode,
          rentBedrooms: view.rentBedrooms,
          twoWorkplaces: view.coupleMode,
          travel: getRouteOptions(view),
        })
      : null,
  );
  const isTypical = results.some((result) => result?.typical);
  return {
    metric: "home",
    label: `Compared with home${isTypical ? " (its typical costs)" : ""}`,
    figures: results.map((result) => result && { value: result.text, sub: result.sub }),
  };
}

export const listCommuteRows = (
  view: ComparisonPanelViewState,
  columns: readonly Column[],
): readonly (Row | false)[] => [
  ...RELIABILITY_MODES.map((mode) => commuteRow(view, columns, mode)),
  homeRow(view, columns),
];
