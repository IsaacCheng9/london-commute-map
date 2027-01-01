/** Draw rows of figures. The files ending in Rows say what is in them. */
import { useReducer, useState, type ReactNode } from "react";
import { Explain } from "../explain";
import type { Figure } from "../figure";
import { readOpenFolds, saveFold } from "../fold";
import { classNames } from "../classNames";
import { findBestMin, type Column } from "./columns";
import { getCloseGap } from "./standsOut";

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

/** A value with smaller text under it, in the usual style. */
export function FigureText({ value, sub, title, isMuted }: Figure) {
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
  return (
    <tr
      data-metric={row.metric}
      className={
        classNames(row.className, isExtra && "comparison-row--extra") ||
        undefined
      }
    >
      <RowLabel {...row} />
      {columns.map(({ key, exp, pending }, index) => {
        const figure = row.figures[index] ?? {
          value: exp ? (row.empty ?? "\u2014") : pending,
          isMuted: true,
        };
        const rank = ranks[index]!;
        // Mark any that are about as good too.
        const isBest = best !== null && rank !== null && rank - best <= close;
        return (
          <td
            key={key}
            className={classNames(
              "comparison-cell",
              row.cellClassName,
              isBest && "is-best",
            )}
          >
            <FigureText {...figure} />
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
