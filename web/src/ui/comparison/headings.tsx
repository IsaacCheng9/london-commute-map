/** Name each column, with buttons to open its area, remove it or edit it. */
import type { MouseEvent } from "react";
import type { Flat } from "../../state/flats";
import { Explain } from "../explain";
import { notes } from "../figureInfo";
import { classNames } from "./classNames";
import type { Column } from "./columns";

export interface HeadingActions {
  readonly onSelect: (column: Column) => void;
  readonly onRemove: (column: Column) => void;
  readonly onEditFlat: (flat: Flat) => void;
}

/** Hand the focus to the next column's button, before this one goes. */
function passFocusOn({ currentTarget: button }: MouseEvent): void {
  if (document.activeElement !== button) return;
  const buttons = [
    ...button
      .closest("tr")!
      .querySelectorAll<HTMLElement>(".comparison-col__remove"),
  ];
  const index = buttons.indexOf(button as HTMLElement);
  (buttons[index + 1] ?? buttons[index - 1])?.focus();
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
  const { name, label, flat } = column;
  return (
    <th
      scope="col"
      className={classNames("comparison-col", isSelected && "is-selected")}
    >
      {/* Print hides these buttons and shows this name instead. */}
      <div className="comparison-col__head" data-name={name}>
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
        </button>
        <button
          type="button"
          className="comparison-col__remove"
          aria-label={`Remove ${label} from comparison`}
          title={
            flat && "Take this flat off the comparison. It stays saved."
          }
          onClick={(event) => {
            passFocusOn(event);
            actions.onRemove(column);
          }}
        >
          {"\u00d7"}
        </button>
      </div>
      {flat && (
        <div className="comparison-col__flat">
          <span>{column.place}</span>
          <button
            type="button"
            className="home-link"
            aria-label={`Edit ${label}`}
            onClick={() => actions.onEditFlat(flat)}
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
}: {
  readonly columns: readonly Column[];
  readonly selectedHexId: string | null;
  readonly isLoading: boolean;
  readonly actions: HeadingActions;
}) {
  return (
    <thead>
      <tr data-metric="times">
        <th
          scope="col"
          className="comparison-table__corner"
          aria-label="Commute"
        >
          Commute
          <Explain name="Commute" note={notes.times} />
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
