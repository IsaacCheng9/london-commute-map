/** Draw rows of figures. The files ending in Rows say what is in them. */
import { useReducer, type ReactElement } from "react";
import { Explain } from "../explain";
import { readOpenFolds, saveFold } from "../fold";
import { Built } from "./bridge";
import { classNames } from "./classNames";
import { findBestMin, type Column } from "./columns";

/** What one column says in a row. An element brings its own style. */
export interface Figure {
  readonly value: string | ReactElement;
  /** Smaller text under the value. */
  readonly sub?: string | ReactElement | false | undefined;
  readonly title?: string;
  readonly isMuted?: boolean;
  /** Amount to rank, where the lowest is best. Leave it out to not compare. */
  readonly rank?: number | null;
}

/** A figure in words alone, for helpers that know nothing of React. */
export interface TextFigure extends Figure {
  readonly value: string;
  readonly sub?: string;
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
  /** Write the label by hand, for one with menus or buttons in it. */
  readonly buildLabel?: (label: HTMLElement) => void;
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

function RowLabel({ label, hint, note, buildLabel }: Row) {
  const className = "comparison-table__label";
  if (buildLabel) {
    // Name the row without reading out every choice in its menus.
    return (
      <Built
        as="th"
        scope="row"
        className={className}
        aria-label={label}
        build={buildLabel}
      />
    );
  }
  return (
    <th
      scope="row"
      className={className}
      data-hint={hint}
      aria-label={note && label}
    >
      {label}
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
  const best = findBestMin(row.figures.map((figure) => figure?.rank ?? null));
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
        const isBest = best !== null && figure.rank === best;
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
}: {
  readonly title: string;
  readonly note?: string;
  /** Leave out a row by putting false in its place. */
  readonly rows: readonly (Row | false)[];
  readonly columns: readonly Column[];
}) {
  const [, drawAgain] = useReducer((count: number) => count + 1, 0);
  const fold = `compare-group-${title}`;
  // Read this on every draw, as another tab can change it.
  const isOpen = readOpenFolds().has(fold);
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
