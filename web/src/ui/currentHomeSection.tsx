import { useRef } from "react";
import { parseHousingGbp, type CurrentHome } from "../state/currentHome";
import { openFoldsAround } from "./fold";
import { TypedBox } from "./filters/fields";

interface HomeProps {
  readonly home: CurrentHome;
  readonly onChange: (home: CurrentHome) => void;
}

/** Take a new amount once the reader leaves the box or presses Enter. */
const HousingCost = ({ home, onChange }: HomeProps) => (
  <label className="current-home__row">
    <span>{"Rent and council tax, \u00a3 a month"}</span>
    <TypedBox
      text={home.housingGbp?.toLocaleString("en-GB") ?? ""}
      inputMode="decimal"
      maxLength={10}
      placeholder="Typical"
      onTyped={(typed) => {
        const housingGbp = parseHousingGbp(typed);
        if (housingGbp !== undefined) onChange({ ...home, housingGbp });
      }}
    />
  </label>
);

const NO_HOME =
  "See how each area compares with where you live now. Kept only in this browser.";
const OFF_MAP =
  "The map doesn't cover this place, so areas can't be compared with it. ";
const KEPT =
  "Kept only in this browser, never in links or saved searches. Reset doesn't remove it.";

interface CurrentHomeProps {
  readonly home: CurrentHome | null;
  readonly isOffMap: boolean;
  /** Search for a place to use as the home. */
  readonly onSearch: () => void;
  readonly onChange: (home: CurrentHome | null) => void;
}

/** Set, change or remove the home that every area is compared with. */
export function CurrentHomeSection({ home, isOffMap, onSearch, onChange }: CurrentHomeProps) {
  const setRef = useRef<HTMLButtonElement>(null);
  return (
    <section className="panel-section current-home">
      <div className="panel-section__row">
        <h4 className="panel-section__title">Current Home</h4>
        <button
          ref={setRef}
          type="button"
          className="pin-drop-btn"
          onClick={onSearch}
        >
          {home ? "Change" : "Set home"}
        </button>
      </div>
      {home && (
        <div className="current-home__details">
          <div className="current-home__row">
            <strong>{home.label}</strong>
            <button
              type="button"
              className="saved-searches-item__delete"
              aria-label="Remove current home"
              onClick={() => {
                onChange(null);
                setRef.current!.focus();
              }}
            >
              {"\u00d7"}
            </button>
          </div>
          <HousingCost home={home} onChange={onChange} />
        </div>
      )}
      <p className="snap-caption">
        {home ? (isOffMap ? OFF_MAP : "") + KEPT : NO_HOME}
      </p>
    </section>
  );
}

/** Move to the cost of the home that was just set. */
export function focusHomeCost(panel: HTMLElement): void {
  const cost = panel.querySelector<HTMLInputElement>(".current-home input")!;
  openFoldsAround(cost);
  cost.focus();
  cost.select();
  // On phones, focusing it while the sheet slides up leaves it out of view.
  cost.scrollIntoView?.({ block: "center" });
}
