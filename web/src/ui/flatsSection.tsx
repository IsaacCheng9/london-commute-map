import { useRef, useState } from "react";
import {
  MAX_COMPARED_FLATS,
  MAX_FLATS,
  NOT_STORED,
  type Flat,
  type FlatStore,
} from "../state/flats";
import { downloadTextFile } from "./exportData";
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

const describeFlats = ({ flats, saved }: FlatStore): string =>
  !saved
    ? NOT_STORED
    : flats.length === 0
      ? "Save flats you find and compare their rent, commute and total cost."
      : `Tick up to ${MAX_COMPARED_FLATS} to compare. Kept only in this browser, never in links, so save a copy to a file now and then.`;

/** List every saved flat, choose which to compare, and keep a copy in a file. */
export function FlatsSection({
  store,
  onAdd,
  onEdit,
  onCompare,
  onLoad,
}: FlatsSectionHandlers & { readonly store: FlatStore }) {
  const { flats, full } = store;
  // Say what loading a file did until the flats next change.
  const [loaded, setLoaded] = useState<{ flats: readonly Flat[]; note: string }>();
  const note = loaded?.flats === flats ? loaded.note : describeFlats(store);
  const fileRef = useRef<HTMLInputElement>(null);
  return (
    <section className="panel-section flats-section">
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
            <label>
              <input
                type="checkbox"
                checked={flat.compared}
                aria-label={`Compare ${flat.name}`}
                onChange={({ currentTarget }) =>
                  onCompare(flat, currentTarget.checked)
                }
              />
            </label>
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
          onClick={() => {
            const date = new Date().toISOString().slice(0, 10);
            const name = `london-commute-map-flats-${date}.json`;
            downloadTextFile(store.toFile(), name, "application/json");
          }}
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
            if (text === undefined) return;
            // Loading draws any new flats first, then this says what happened.
            const note = onLoad(text);
            setLoaded({ flats: store.flats, note });
          }}
        />
      </div>
    </section>
  );
}
