/** Name each column, with buttons to open its area, remove it or edit it. */
import type { ReactNode } from "react";
import type { Flat } from "../../state/flats";
import { formatLabel } from "../areaName";
import { Explain } from "../explain";
import { notes } from "../figureInfo";
import { classNames } from "../classNames";
import type { Column } from "./columns";

export interface HeadingActions {
  readonly onSelect: (column: Column) => void;
  /** Left out if the reader doesn't choose the columns. */
  readonly onRemove?: (column: Column) => void;
  readonly onEditFlat?: (flat: Flat) => void;
  /** Draw another button under a column's name. */
  readonly renderMore?: (column: Column) => ReactNode;
}

/**
 * Hand the focus to the next column's button before this one goes, and return
 * it. Don't scroll to it yet, as it is about to move.
 */
function passFocusOn(button: HTMLElement): HTMLElement | undefined {
  if (document.activeElement !== button) return undefined;
  const buttons = [
    ...button
      .closest("tr")!
      .querySelectorAll<HTMLElement>(".comparison-col__remove"),
  ];
  const index = buttons.indexOf(button);
  const next = buttons[index + 1] ?? buttons[index - 1];
  next?.focus({ preventScroll: true });
  return next;
}

/**
 * Scroll back to a button that the row names on the left now cover, or that is
 * above the table's edge as the headings got shorter.
 */
function uncover(button: HTMLElement): void {
  const corner = button.closest("tr")?.cells[0];
  const scroller = button.closest(".comparison-table-wrap");
  // Removing a column can close the table, which takes the button with it.
  if (!corner || !scroller) return;
  const { left, top } = button.getBoundingClientRect();
  const covered = corner.getBoundingClientRect().right - left;
  if (covered > 0) scroller.scrollLeft -= covered;
  // The headings come first, so the top shows the column's name too.
  if (top < scroller.getBoundingClientRect().top) scroller.scrollTop = 0;
}

function Heading({
  column,
  isSelected,
  isLoading,
  actions,
}: {
  readonly column: Column;
  readonly isSelected: boolean;
  readonly isLoading: boolean;
  readonly actions: HeadingActions;
}) {
  const { name, near, label, flat } = column;
  const { onRemove } = actions;
  return (
    <th
      scope="col"
      className={classNames("comparison-col", isSelected && "is-selected")}
    >
      {/* Print hides these buttons and shows this name instead. */}
      <div className="comparison-col__head" data-name={formatLabel(column)}>
        <button
          type="button"
          className={classNames(
            "comparison-col__select",
            isSelected && "is-selected",
          )}
          data-hex-id={column.hexId}
          title={`Inspect ${label}`}
          aria-label={column.isRepeated ? label : undefined}
          aria-current={isSelected || undefined}
          disabled={!column.typical && !isLoading}
          onClick={() => actions.onSelect(column)}
        >
          <span>{name}</span>
          {near && <small>{`near ${near}`}</small>}
        </button>
        {onRemove && (
          <button
            type="button"
            className="comparison-col__remove"
            aria-label={`Remove ${label} from Compare`}
            title={
              flat && "Take this flat out of Compare. It stays saved."
            }
            onClick={({ currentTarget }) => {
              const next = passFocusOn(currentTarget);
              onRemove(column);
              if (next) uncover(next);
            }}
          >
            {"\u00d7"}
          </button>
        )}
      </div>
      {actions.renderMore?.(column)}
      {flat && (
        <div className="comparison-col__flat">
          <span>{column.place}</span>
          <button
            type="button"
            className="home-link"
            aria-label={`Edit ${label}`}
            onClick={() => actions.onEditFlat?.(flat)}
          >
            Edit
          </button>
        </div>
      )}
    </th>
  );
}

export function Headings({
  columns,
  selectedHexId,
  isLoading,
  actions,
  hasCorner,
}: {
  readonly columns: readonly Column[];
  readonly selectedHexId: string | null;
  readonly isLoading: boolean;
  readonly actions: HeadingActions;
  /** Whether the corner names the first rows, which follow at once. */
  readonly hasCorner: boolean;
}) {
  return (
    <thead>
      <tr data-metric="times">
        <th
          scope="col"
          className="comparison-table__corner"
          aria-label={hasCorner ? "Commute" : "Figure"}
        >
          {hasCorner && (
            <>
              Commute
              <Explain name="Commute" note={notes.times} />
            </>
          )}
        </th>
        {columns.map((column) => (
          <Heading
            key={column.key}
            column={column}
            isSelected={column.hexId === selectedHexId}
            isLoading={isLoading}
            actions={actions}
          />
        ))}
      </tr>
    </thead>
  );
}
