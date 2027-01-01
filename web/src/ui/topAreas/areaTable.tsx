/** Set the best areas side by side, in the comparison's own table. */
import { useRef } from "react";
import { MAX_COMPARED_HEXES } from "../../state/appState";
import { tidyAreaName } from "../areaName";
import { CompareButton } from "../areaDetails/header";
import { getColumns } from "../comparison/columns";
import { KeepNote } from "../comparison/keepNote";
import type { ComparisonPanelViewState } from "../comparison/panel";
import { Table } from "../comparison/table";
import type { ShortlistPanelHandlers, ShortlistPanelViewState } from "./panel";
import type { ShortlistArea } from "./ranking";

export function AreaTable({
  view: { onlyTotalsPending, pinnedHexIds },
  areas,
  table,
  handlers,
  onPick,
}: {
  readonly view: ShortlistPanelViewState;
  /** The areas in the table, in the same order. */
  readonly areas: readonly ShortlistArea[];
  readonly table: ComparisonPanelViewState;
  readonly handlers: ShortlistPanelHandlers;
  readonly onPick: (area: ShortlistArea) => void;
}) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  // Keep the list's name for each area, as its route can use another station.
  const columns = getColumns(table).map((column, index) => {
    const name = tidyAreaName(areas[index]!.stationName);
    return { ...column, name, label: name, isRepeated: false };
  });
  return (
    <div
      ref={scrollerRef}
      className="comparison-table-wrap"
      aria-busy={onlyTotalsPending}
    >
      <KeepNote
        scroller={scrollerRef}
        isLoaded={columns.every(({ exp }) => exp)}
      >
        <Table
          view={table}
          columns={columns}
          handlers={handlers.table}
          opensAll
          headingActions={{
            onSelect: (column) =>
              onPick(areas.find(({ hexId }) => hexId === column.hexId)!),
            renderMore: ({ hexId, label }) => {
              const { nearby } = areas.find((area) => area.hexId === hexId)!;
              return (
                <>
                  {nearby.length > 0 && (
                    <div className="comparison-col__nearby">
                      also {nearby.join(", ")}
                    </div>
                  )}
                  <CompareButton
                    compare={{
                      pinned: pinnedHexIds.includes(hexId),
                      count: pinnedHexIds.length,
                      max: MAX_COMPARED_HEXES,
                    }}
                    area={label}
                    onToggle={() => handlers.onToggleCompare(hexId)}
                  />
                </>
              );
            },
          }}
        />
      </KeepNote>
    </div>
  );
}
