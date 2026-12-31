import { useRef } from "react";
import {
  MAX_COMPARED_FLATS,
  MAX_FLATS,
  NOT_STORED,
  type Flat,
  type FlatStore,
} from "../state/flats";
import { downloadTextFile } from "./exportData";
import { createIsland } from "./island";
import { formatMonthlyGbp } from "./monthlyCost";

export const FLATS_FULL = `${MAX_FLATS} flats are saved, which is the most the map keeps. Remove one to add another.`;

export interface FlatsSectionHandlers {
  readonly onAdd: () => void;
  readonly onEdit: (flat: Flat) => void;
  readonly onCompare: (flat: Flat, compared: boolean) => void;
  readonly onLoad: (text: string) => string;
}

/** Name a flat and its rent, on a button that opens it. */
export const nameFlat = ({ name, rentGbp }: Flat): string =>
  `${name}, ${formatMonthlyGbp(rentGbp)}`;

interface FlatsProps extends Omit<FlatsSectionHandlers, "onLoad"> {
  readonly flats: readonly Flat[];
  readonly full: boolean;
  /** Say how the flats are kept, or what loading a file did. */
  readonly note: string;
  readonly onSaveFile: () => void;
  readonly onLoadFile: (text: string) => void;
}

function Flats({
  flats,
  full,
  note,
  onAdd,
  onEdit,
  onCompare,
  onSaveFile,
  onLoadFile,
}: FlatsProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <div className="panel-section__row">
        <h4 className="panel-section__title">Flats</h4>
        <button
          type="button"
          className="pin-drop-btn"
          disabled={full}
          title={full ? FLATS_FULL : "Search for a flat's postcode"}
          onClick={onAdd}
        >
          Add a flat
        </button>
      </div>
      <ul hidden={flats.length === 0}>
        {flats.map((flat) => (
          <li key={flat.id}>
            <input
              type="checkbox"
              checked={flat.compared}
              aria-label={`Compare ${flat.name}`}
              onChange={({ currentTarget }) =>
                onCompare(flat, currentTarget.checked)
              }
            />
            <button
              type="button"
              className="home-link"
              title="Edit this flat"
              onClick={() => onEdit(flat)}
            >
              {nameFlat(flat)}
            </button>
          </li>
        ))}
      </ul>
      <p className="snap-caption" role="status">
        {note}
      </p>
      <div className="panel-section__row snap-caption">
        <button
          type="button"
          className="home-link"
          hidden={flats.length === 0}
          onClick={onSaveFile}
        >
          Save to a file
        </button>
        <button
          type="button"
          className="home-link"
          onClick={() => fileRef.current!.click()}
        >
          Load from a file
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".json,application/json"
          aria-label="File of saved flats"
          hidden
          onChange={async ({ currentTarget: input }) => {
            const text = await input.files?.[0]?.text().catch(() => "");
            // Let the same file be chosen again.
            input.value = "";
            if (text !== undefined) onLoadFile(text);
          }}
        />
      </div>
    </>
  );
}

const describeFlats = ({ flats, saved }: FlatStore): string =>
  !saved
    ? NOT_STORED
    : flats.length === 0
      ? "Save flats you find and compare their rent, commute and total cost."
      : `Tick up to ${MAX_COMPARED_FLATS} to compare. Kept only in this browser, never in links, so save a copy to a file now and then.`;

export type FlatsSection = ReturnType<typeof createFlatsSection>;

/** List every saved flat, choose which to compare, and keep a copy in a file. */
export function createFlatsSection(handlers: FlatsSectionHandlers) {
  const root = document.createElement("section");
  root.className = "panel-section flats-section";
  const drawInRoot = createIsland(root);
  let shown: readonly Flat[] | undefined;

  function draw(store: FlatStore, note: string): void {
    const { flats, full } = store;
    shown = flats;
    drawInRoot(
      <Flats
        {...handlers}
        flats={flats}
        full={full}
        note={note}
        onSaveFile={() => {
          const date = new Date().toISOString().slice(0, 10);
          const name = `london-commute-map-flats-${date}.json`;
          downloadTextFile(store.toFile(), name, "application/json");
        }}
        // Loading draws any new flats first, then this says what happened.
        onLoadFile={(text) => draw(store, handlers.onLoad(text))}
      />,
    );
  }

  return {
    root,
    get count(): number {
      return shown?.length ?? 0;
    },
    update(store: FlatStore): void {
      if (store.flats !== shown) draw(store, describeFlats(store));
    },
  };
}
