/** Lay out the comparison: a heading for each column, then groups of rows. */
import type { CSSProperties } from "react";
import { classNames } from "../classNames";
import { notes } from "../figureInfo";
import "./comparisonTable.css";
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
import { StandsOut } from "./standsOut";

/** The most columns that fit a phone. More scroll sideways without room. */
const MAX_FITTED_COLUMNS = 3;

export function Table({
  view,
  columns,
  handlers,
  headingActions,
  opensAll = false,
  hasSummary = false,
}: {
  readonly view: ComparisonPanelViewState;
  readonly columns: readonly Column[];
  readonly handlers: TableHandlers;
  readonly headingActions: HeadingActions;
  /** Whether every group starts open, whatever the reader chose elsewhere. */
  readonly opensAll?: boolean;
  /** Whether to start with what stands out, which needs the room. */
  readonly hasSummary?: boolean;
}) {
  const { getPeople, getPlaces, onSchoolChange, onTravelChange } = handlers;
  const commuteRows = listCommuteRows(view, columns);
  const costRows = listCostRows(view, columns, onTravelChange);
  const journeyRows = listJourneyRows(view, columns, handlers);
  const neighbourhoodRows = listNeighbourhoodRows(
    view,
    columns,
    onSchoolChange,
    getPlaces,
    getPeople,
  );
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
        coupleMode={view.coupleMode}
        actions={headingActions}
        hasCorner={!hasSummary}
      />
      {hasSummary ? (
        <>
          <StandsOut
            view={view}
            rows={[...commuteRows, ...costRows, ...journeyRows, ...neighbourhoodRows]}
            columns={columns}
          />
          <RowGroup
            title="Commute"
            note={notes.times}
            // Nothing else shows while these do not, so they never close.
            rows={commuteRows.map((row) => row && { ...row, isKey: true })}
            columns={columns}
            opensAll
          />
        </>
      ) : (
        <tbody>
          {commuteRows.map(
            (row) =>
              row && <TableRow key={row.metric} row={row} columns={columns} />,
          )}
        </tbody>
      )}
      <RowGroup
        title="Journey"
        rows={journeyRows}
        columns={columns}
        opensAll={opensAll}
      />
      <RowGroup
        title="Monthly cost"
        note={getCostNote(view, columns)}
        rows={costRows}
        columns={columns}
        opensAll={opensAll}
      />
      <RowGroup
        title="Neighbourhood"
        note={getNeighbourhoodNote(columns, view.drives ?? false, getPeople)}
        rows={neighbourhoodRows}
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
