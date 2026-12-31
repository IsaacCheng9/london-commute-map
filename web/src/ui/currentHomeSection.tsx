import { useLayoutEffect, useRef } from "react";
import { parseHousingGbp, type CurrentHome } from "../state/currentHome";
import { openFoldsAround } from "./fold";
import type { HomeView } from "./homeComparison";
import { createIsland } from "./island";

interface HomeProps {
  readonly home: CurrentHome;
  readonly onChange: (home: CurrentHome) => void;
}

/** Take a new amount once the reader leaves the box or presses Enter. */
function HousingCost({ home, onChange }: HomeProps) {
  const ref = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const input = ref.current!;
    // Keep this out of React's hands, as it would undo a half-typed amount
    // whenever other settings redraw the panel.
    const showCost = () => {
      input.value = home.housingGbp?.toLocaleString("en-GB") ?? "";
    };
    // React's own `onChange` runs for every key.
    const onLeave = () => {
      const housingGbp = parseHousingGbp(input.value);
      // Go back to the amount in use, so a rejected one never looks accepted.
      showCost();
      if (housingGbp !== undefined) onChange({ ...home, housingGbp });
    };
    showCost();
    input.addEventListener("change", onLeave);
    return () => input.removeEventListener("change", onLeave);
  }, [home, onChange]);
  return (
    <label className="current-home__row">
      <span>{"Rent and council tax, \u00a3 a month"}</span>
      <input
        ref={ref}
        type="text"
        inputMode="decimal"
        autoComplete="off"
        maxLength={10}
        placeholder="Typical"
        className="saved-searches-form__input"
        onKeyDown={({ key, currentTarget }) => {
          if (key === "Enter") currentTarget.blur();
        }}
      />
    </label>
  );
}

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

function Home({ home, isOffMap, onSearch, onChange }: CurrentHomeProps) {
  const setRef = useRef<HTMLButtonElement>(null);
  return (
    <>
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
    </>
  );
}

export type CurrentHomeSection = ReturnType<typeof createCurrentHomeSection>;

/** Set, change or remove the home that every area is compared with. */
export function createCurrentHomeSection(
  onSearch: () => void,
  onChange: (home: CurrentHome | null) => void,
) {
  const root = document.createElement("section");
  root.className = "panel-section current-home";
  const draw = createIsland(root);
  let shown: Pick<CurrentHomeProps, "home" | "isOffMap"> | undefined;

  return {
    root,
    update({ home, homeDetails }: HomeView): void {
      const isOffMap = homeDetails === "off-map";
      // Dragging a limit updates the whole panel, but never changes the home.
      if (shown?.home === home && shown.isOffMap === isOffMap) return;
      shown = { home, isOffMap };
      draw(<Home {...shown} onSearch={onSearch} onChange={onChange} />);
    },
    focusCost(): void {
      const cost = root.querySelector("input")!;
      openFoldsAround(root);
      cost.focus();
      cost.select();
      // On phones, focusing it while the sheet slides up leaves it out of view.
      cost.scrollIntoView?.({ block: "center" });
    },
  };
}
