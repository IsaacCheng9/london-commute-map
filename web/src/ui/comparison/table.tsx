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
import type { ComparisonPanelViewState, TableHandlers } from "./panel";
import { listQuickTripRows } from "./quickTripRows";
import { RowGroup, TableRow } from "./rows";

/** The most columns that fit a phone. More scroll sideways without room. */
const MAX_FITTED_COLUMNS = 3;

export function Table({
  view,
  columns,
  handlers,
  headingActions,
  opensAll = false,
}: {
  readonly view: ComparisonPanelViewState;
  readonly columns: readonly Column[];
  readonly handlers: TableHandlers;
  readonly headingActions: HeadingActions;
  /** Whether every group starts open, whatever the reader chose elsewhere. */
  readonly opensAll?: boolean;
}) {
  const { getPeople, getPlaces, onSchoolChange, onTravelChange } = handlers;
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
        rows={listJourneyRows(view, columns, handlers)}
        columns={columns}
        opensAll={opensAll}
      />
      <RowGroup
        title="Monthly cost"
        note={getCostNote(view, columns)}
        rows={listCostRows(view, columns, onTravelChange)}
        columns={columns}
        opensAll={opensAll}
      />
      <RowGroup
        title="Neighbourhood"
        note={getNeighbourhoodNote(columns, view.drives ?? false, getPeople)}
        rows={listNeighbourhoodRows(
          view,
          columns,
          onSchoolChange,
          getPlaces,
          getPeople,
        )}
        columns={columns}
        opensAll={opensAll}
      />
      <RowGroup
        title="Quick trips"
        rows={listQuickTripRows(view, columns, handlers)}
        columns={columns}
        opensAll={opensAll}
      />
    </table>
  );
}
