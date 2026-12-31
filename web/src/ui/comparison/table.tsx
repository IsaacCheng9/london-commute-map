/** Lay out the comparison: a heading for each column, then groups of rows. */
import type { CSSProperties } from "react";
import { classNames } from "../classNames";
import { listCommuteRows } from "./commuteRows";
import type { Column } from "./columns";
import { getCostNote, listCostRows } from "./costRows";
import { Headings, type HeadingActions } from "./headings";
import { listJourneyRows } from "./journeyRows";
import {
  getNeighbourhoodNote,
  listNeighbourhoodRows,
} from "./neighbourhoodRows";
import type { ComparisonPanelHandlers, ComparisonPanelViewState } from "./panel";
import { listQuickTripRows } from "./quickTripRows";
import { RowGroup, TableRow } from "./rows";

/** The most columns that fit without scrolling sideways. */
const MAX_FITTED_COLUMNS = 3;

export function Table({
  view,
  columns,
  handlers,
  headingActions,
}: {
  readonly view: ComparisonPanelViewState;
  readonly columns: readonly Column[];
  readonly handlers: ComparisonPanelHandlers;
  readonly headingActions: HeadingActions;
}) {
  const { getLastTrain, getPeople, getPlaces } = handlers;
  const { onSchoolChange, onTravelChange } = handlers;
  return (
    <table
      className={classNames(
        "comparison-table",
        columns.length > MAX_FITTED_COLUMNS && "comparison-table--wide",
      )}
      style={{ "--comparison-cols": columns.length } as CSSProperties}
    >
      <Headings
        columns={columns}
        selectedHexId={view.selectedHexId}
        isLoading={view.loading}
        actions={headingActions}
      />
      <tbody>
        {listCommuteRows(view, columns).map(
          (row) =>
            row && <TableRow key={row.metric} row={row} columns={columns} />,
        )}
      </tbody>
      <RowGroup
        title="Journey"
        rows={listJourneyRows(view, columns, getLastTrain)}
        columns={columns}
      />
      <RowGroup
        title="Monthly cost"
        note={getCostNote(view, columns)}
        rows={listCostRows(view, columns, onTravelChange)}
        columns={columns}
      />
      <RowGroup
        title="Neighbourhood"
        note={getNeighbourhoodNote(columns, getPeople)}
        rows={listNeighbourhoodRows(
          view,
          columns,
          onSchoolChange,
          getPlaces,
          getPeople,
        )}
        columns={columns}
      />
      <RowGroup
        title="Quick trips"
        rows={listQuickTripRows(view, columns)}
        columns={columns}
      />
    </table>
  );
}
