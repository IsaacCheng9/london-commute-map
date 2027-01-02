/** Draw rows of figures. The files ending in Rows say what is in them. */
import { useReducer, useState, type ReactNode } from "react";
import { Explain } from "../explain";
import type { Figure } from "../figure";
import { readOpenFolds, saveFold } from "../fold";
import { formatMonthlyGbp } from "../monthlyCost";
import { classNames } from "../classNames";
import { findBestMin, type Column } from "./columns";
import { getCloseGap } from "./standsOut";

interface DeltaRule {
  readonly winnerLabel: string;
  readonly largeGap: number;
  readonly formatDelta: (gap: number) => string;
}

interface CellDelta {
  readonly kind: "winner" | "gap" | "large";
  readonly text: string;
}

const formatMinuteDelta = (gap: number): string => `+${Math.round(gap)} min`;
const formatMoneyDelta = (gap: number): string =>
  `+${formatMonthlyGbp(Math.round(gap * 100) / 100).replace("/mo", "")}`;

const COMMUTE_DELTA: DeltaRule = {
  winnerLabel: "Fastest",
  largeGap: 10,
  formatDelta: formatMinuteDelta,
};

const COST_DELTA: DeltaRule = {
  winnerLabel: "Cheapest",
  largeGap: 200,
  formatDelta: formatMoneyDelta,
};

/** Only clear lower-is-better numeric rows show relative deltas and cues. */
const DELTA_RULES: Readonly<Record<string, DeltaRule>> = {
  scheduled: COMMUTE_DELTA,
  p50: COMMUTE_DELTA,
  p90: COMMUTE_DELTA,
  rent: COST_DELTA,
  "est-total": COST_DELTA,
};

function resolveCellDelta(
  rule: DeltaRule | undefined,
  best: number | null,
  rank: number | null,
  isBest: boolean,
  bestCount: number,
): CellDelta | null {
  if (!rule || best === null || rank === null) return null;
  if (isBest) {
    return bestCount === 1
      ? { kind: "winner", text: rule.winnerLabel }
      : null;
  }
  const gap = rank - best;
  if (!Number.isFinite(gap) || gap <= 0) return null;
  return {
    kind: gap >= rule.largeGap ? "large" : "gap",
    text: rule.formatDelta(gap),
  };
}

/** To add a row to the table, add one of these to its group. */
export interface Row {
  /** Name the row in the page, for styles, tests and explanations. */
  readonly metric: string;
  /** Tell apart rows that share a metric. */
  readonly id?: string;
  readonly label: string;
  /** Smaller text after the label. */
  readonly hint?: string;
  /** Explain the row behind an 'i' after its label. */
  readonly note?: string;
  /** Show this in place of the label, for one with menus or buttons in it. */
  readonly labelContent?: ReactNode;
  /** One figure for each column, or nothing where it isn't known. */
  readonly figures: readonly (Figure | null | undefined)[];
  /** Say this for a missing one once the area's details are here. */
  readonly empty?: string;
  /** Show the row in a closed group too, as it settles most choices. */
  readonly isKey?: boolean;
  readonly className?: string;
  readonly cellClassName?: string;
}

/** A value with an optional relative delta and smaller text under it. */
export function FigureText({
  value,
  sub,
  title,
  isMuted,
  delta,
}: Figure & { readonly delta?: CellDelta | null }) {
  return (
    <>
      {typeof value === "string" ? (
        <span
          className={classNames("comparison-cell__value", isMuted && "is-muted")}
          title={title}
        >
          {value}
        </span>
      ) : (
        value
      )}
      {delta && (
        <span
          className={classNames(
            "comparison-cell__delta",
            delta.kind === "winner" && "comparison-cell__delta--winner",
            delta.kind === "large" && "comparison-cell__delta--large",
          )}
        >
          {delta.text}
        </span>
      )}
      {typeof sub === "string" && sub ? (
        <span className="comparison-cell__sub">{sub}</span>
      ) : (
        sub
      )}
    </>
  );
}

function RowLabel({ label, hint, note, labelContent }: Row) {
  return (
    <th
      scope="row"
      className="comparison-table__label"
      data-hint={hint}
      // Name the row without reading out its note, or every choice in a menu.
      aria-label={note || labelContent ? label : undefined}
    >
      {labelContent ?? label}
      {note && <Explain name={label} note={note} />}
    </th>
  );
}

export function TableRow({
  row,
  columns,
  isExtra = false,
}: {
  readonly row: Row;
  readonly columns: readonly Column[];
  /** Whether closing the group hides this row. */
  readonly isExtra?: boolean;
}) {
  const close = getCloseGap(row.metric);
  const ranks = row.figures.map((figure) => figure?.rank ?? null);
  const best = findBestMin(ranks, close);
  // Mark any that are about as good too.
  const isBestFlags = ranks.map(
    (rank) => best !== null && rank !== null && rank - best <= close,
  );
  const bestCount = isBestFlags.filter(Boolean).length;
  // Unsure figures (such as "Up to" outer fares or incomplete totals) cannot
  // support exact deltas or a definitive winner cue.
  const deltaRule = row.figures.some((figure) => figure?.isUnsure)
    ? undefined
    : DELTA_RULES[row.metric];
  const deltas = ranks.map((rank, index) =>
    resolveCellDelta(deltaRule, best, rank, isBestFlags[index]!, bestCount),
  );
  const hasDeltas = deltas.some((delta) => delta !== null);
  return (
    <tr
      data-metric={row.metric}
      className={
        classNames(
          row.className,
          isExtra && "comparison-row--extra",
          hasDeltas && "comparison-row--with-deltas",
        ) || undefined
      }
    >
      <RowLabel {...row} />
      {columns.map(({ key, exp, pending }, index) => {
        const figure = row.figures[index] ?? {
          value: exp ? (row.empty ?? "\u2014") : pending,
          isMuted: true,
        };
        const isBest = isBestFlags[index]!;
        return (
          <td
            key={key}
            className={classNames(
              "comparison-cell",
              row.cellClassName,
              isBest && "is-best",
            )}
          >
            <FigureText {...figure} delta={deltas[index]} />
          </td>
        );
      })}
    </tr>
  );
}

/** Shorten a row's label for the list of what a closed group hides. */
const shortenLabel = ({ label }: Row): string =>
  label.replace(/ ?\([^)]*\)/g, "").replace(/,.*/, "");

/** Draw rows under a heading that shows or hides most of them. */
export function RowGroup({
  title,
  note,
  rows,
  columns,
  opensAll,
}: {
  readonly title: string;
  readonly note?: string;
  /** Leave out a row by putting false in its place. */
  readonly rows: readonly (Row | false)[];
  readonly columns: readonly Column[];
  /** Start open, and remember one that is closed only until this goes. */
  readonly opensAll: boolean;
}) {
  const [isClosedForNow, setClosedForNow] = useState(false);
  const [, drawAgain] = useReducer((count: number) => count + 1, 0);
  const fold = `compare-group-${title}`;
  // Read this on every draw, as another tab can change it.
  const isOpen = opensAll ? !isClosedForNow : readOpenFolds().has(fold);
  const shown = rows.filter((row) => row !== false);
  const extra = shown.filter((row) => !row.isKey);
  return (
    <tbody className={isOpen ? undefined : "is-closed"}>
      <tr className="comparison-group" data-metric={`group-${title}`}>
        {/* Name the group without the list of rows that it hides. */}
        <th scope="rowgroup" colSpan={columns.length + 1} aria-label={title}>
          <div className="comparison-group__head">
            <button
              type="button"
              className="comparison-group__toggle"
              aria-label={title}
              aria-expanded={isOpen}
              // Leave a plain heading if every row shows anyway.
              disabled={extra.length === 0}
              onClick={() => {
                if (opensAll) {
                  setClosedForNow(isOpen);
                  return;
                }
                saveFold(fold, !isOpen);
                drawAgain();
              }}
            >
              <span className="inspector-section__title">{title}</span>
              <span className="comparison-group__line">
                {extra.map(shortenLabel).join(" \u00b7 ")}
              </span>
            </button>
            {note && <Explain name={title} note={note} />}
          </div>
        </th>
      </tr>
      {shown.map((row) => (
        <TableRow
          key={row.id ?? row.metric}
          row={row}
          columns={columns}
          isExtra={!row.isKey}
        />
      ))}
    </tbody>
  );
}
