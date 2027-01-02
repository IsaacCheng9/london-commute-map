import type { MouseEventHandler } from "react";
import { lacksTotals } from "../map/areaLimits";
import { MAX_RENT_UNCAPPED_GBP } from "../map/hexLayer";
import type { AppState } from "../state/appState";
import { formatRentBedroomShortLabel } from "../worker/types";
import type { ControlPanel } from "./controlPanel";
import { focusFirst, showDialog } from "./dialog";
import { AccessWays, formatWays } from "./filters/accessWays";
import { CommuteAndRent } from "./filters/limits";
import type { FilterProps } from "./filters/view";
import { AddWorkplace } from "./filters/workplaces";
import "./openingScreen.css";
import { WorkplaceField } from "./search/workplaceField";

export type OpeningScreen = ReturnType<typeof showOpeningScreen>;

/** Summarise the optional station access and limit choices in one line. */
function summariseOptions(state: AppState): string {
  const { accessMode, maxCutoffMins, rentBedrooms, maxRentGbp, areaLimits } =
    state;
  const isTotal = state.isTotalBudget && !lacksTotals(state.areaFigures);
  const maxBudget = isTotal
    ? (areaLimits.maxTotal ?? MAX_RENT_UNCAPPED_GBP)
    : maxRentGbp;
  const size =
    rentBedrooms === "all"
      ? "All sizes"
      : formatRentBedroomShortLabel(rentBedrooms);
  const parts = [formatWays(accessMode), `up to ${maxCutoffMins} min`, size];
  if (maxBudget < MAX_RENT_UNCAPPED_GBP) {
    const amount = `\u00a3${maxBudget.toLocaleString("en-GB")}/mo`;
    parts.push(isTotal ? `up to ${amount} total` : `up to ${amount}`);
  } else if (isTotal) {
    parts.push("incl. council tax & travel");
  }
  return parts.join(" \u00b7 ");
}

interface QuestionsProps {
  readonly filters: FilterProps;
  /** Whether the visitor has chosen where they work. */
  readonly isChosen: boolean;
  readonly onSkip: () => void;
  readonly onShowMap: MouseEventHandler;
}

function Questions({ filters, isChosen, onSkip, onShowMap }: QuestionsProps) {
  const { handlers, state, workplaces } = filters;
  const { pinA, pinB, coupleMode } = state;
  const { A, B } = workplaces;
  const hasB = coupleMode || B.isOpen || B.text !== "";
  // Keep the office areas under the box that they would fill.
  const isOnB = B.isOpen || (B.text !== "" && !A.isOpen);
  return (
    <>
      <div className="welcome-guide__scroll">
        <header className="opening-screen__header">
          <p id="opening-name">London Commute Map</p>
          <h2 id="opening-title" tabIndex={-1} ref={focusFirst}>
            Where do you work?
          </h2>
          <p id="opening-lead">
            See commute times (allowing for delays) and typical rents in and
            around London.
          </p>
        </header>
        <WorkplaceField
          slot="A"
          search={A}
          pin={isChosen ? pinA : null}
          isOnly={!hasB}
          showsHubs={!isOnB}
          keepsText
          onRemove={
            coupleMode && isChosen
              ? () => handlers.onRemoveWorkplace("A")
              : undefined
          }
        />
        {hasB ? (
          <WorkplaceField
            slot="B"
            search={B}
            pin={coupleMode ? pinB : null}
            showsHubs={isOnB}
            keepsText
            onRemove={
              coupleMode ? () => handlers.onRemoveWorkplace("B") : undefined
            }
          />
        ) : (
          <AddWorkplace {...filters} />
        )}
        <details className="opening-screen__more">
          <summary className="opening-screen__more-toggle">
            <span className="opening-screen__more-copy">
              <span className="opening-screen__more-title">
                Set limits or station access (optional)
              </span>
              <span className="opening-screen__more-summary">
                {summariseOptions(state)}
              </span>
            </span>
            <span className="opening-screen__more-cue" aria-hidden="true">
              <span className="opening-screen__more-cue-edit">Edit</span>
              <span className="opening-screen__more-cue-done">Done</span>
            </span>
          </summary>
          <div className="opening-screen__more-body">
            <div className="opening-screen__group">
              <h3 id="opening-access" className="panel-section__title">
                How would you get to the station?
              </h3>
              <AccessWays {...filters} />
            </div>
            <div className="opening-screen__group">
              <h3 id="opening-limits" className="panel-section__title">
                Limits (optional)
              </h3>
              <CommuteAndRent {...filters} />
            </div>
          </div>
        </details>
      </div>
      <footer className="welcome-guide__footer">
        <button type="button" className="home-link" onClick={onSkip}>
          Just show me the map
        </button>
        <button
          type="button"
          className="welcome-guide__open"
          onClick={onShowMap}
        >
          Show the map
        </button>
      </footer>
    </>
  );
}

/**
 * Ask where someone works before their first search, while the map loads
 * behind. This shows the filters' own controls, so each choice reaches the map
 * at once and is kept however the screen is closed. The filters leave them out
 * meanwhile, as two copies on the page would share their names.
 */
export function showOpeningScreen(
  { lend }: ControlPanel,
  onClose: () => void,
) {
  let filters!: FilterProps;
  let isChosen = false;
  /** Go on to the map once the place is known, as its button was pressed. */
  let wantsMap = false;
  let screen: ReturnType<typeof showDialog> | undefined;

  const takeBack = lend({
    draw(newFilters) {
      filters = newFilters;
      screen?.draw(ask());
    },
    onChooseWorkplace(slot) {
      if (slot === "A") isChosen = true;
      draw(ask());
      // Otherwise put a phone's keyboard away after a search, and move focus to
      // the next visible control.
      if (wantsMap) showMap();
      else if (!document.activeElement?.closest(".hub-grid")) {
        const more = dialog.querySelector<HTMLDetailsElement>(
          ".opening-screen__more",
        );
        const next = more?.open
          ? dialog.querySelector<HTMLElement>(".access-ways input")
          : null;
        (
          next ?? dialog.querySelector<HTMLElement>(".welcome-guide__open")
        )?.focus();
      }
    },
  });
  const { A, B } = filters.workplaces;

  function showMap(): void {
    // Look up what was typed but not chosen, rather than ignore it.
    const typed = [A, B].find(({ text }) => text);
    wantsMap = typed !== undefined;
    if (!typed && isChosen) return dialog.close();
    if (typed) typed.submit();
    else A.searcher.setFeedback("Choose where you work first.");
    if (typed && !typed.isOpen) return;
    const box = typed === B ? ".work-field--b" : ".work-field";
    dialog.querySelector<HTMLElement>(`${box} input`)!.focus();
  }

  const ask = () => (
    <Questions
      filters={filters}
      isChosen={isChosen}
      onSkip={() => dialog.close()}
      onShowMap={({ detail }) => {
        // Don't let a double-click answer what the first click asked.
        if (detail <= 1) showMap();
      }}
    />
  );

  screen = showDialog(
    document.body,
    {
      className: "welcome-guide opening-screen",
      labelledBy: "opening-name opening-title",
      describedBy: "opening-lead",
      // The workplaces' boxes close their suggestions on Escape first.
      leavesEscape: true,
      onClose() {
        takeBack();
        A.leave();
        B.leave();
        onClose();
      },
    },
    ask(),
  );
  const { dialog, draw } = screen;
  // Forget that press once its search has ended or its text has changed.
  for (const type of ["click", "keydown"]) {
    dialog.addEventListener(
      type,
      () => (wantsMap &&= A.searcher.isWaiting || B.searcher.isWaiting),
      true,
    );
  }

  return {
    /** Close as there is no map to show, so the next visit asks again. */
    leave(): void {
      // Forget what was typed now, as browsers report the closing later.
      A.leave();
      B.leave();
      dialog.close();
    },
  };
}
