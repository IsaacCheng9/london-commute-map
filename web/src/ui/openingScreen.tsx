import type { MouseEvent } from "react";
import type { PinInput } from "../worker/types";
import type { ControlPanel } from "./controlPanel";
import { focusFirst, showDialog } from "./dialog";
import { AccessWays } from "./filters/accessWays";
import { CommuteAndRent } from "./filters/limits";
import type { FilterProps } from "./filters/view";
import { WorkplaceCaption, WorkplaceHubs } from "./filters/workplaces";
import type { LocationSearch } from "./search/locationSearch";
import { isWithinLondonBounds } from "./search/places";
import { rememberWelcomeSeen } from "./welcomeSeen";

export type OpeningScreen = ReturnType<typeof showOpeningScreen>;

interface QuestionsProps {
  readonly filters: FilterProps;
  /** Whether the visitor has chosen where they work. */
  readonly isChosen: boolean;
  readonly onSkip: () => void;
  readonly onShowMap: (event: MouseEvent) => void;
}

function Questions({ filters, isChosen, onSkip, onShowMap }: QuestionsProps) {
  return (
    <>
      <div className="welcome-guide__scroll">
        <p id="opening-name">London Commute Map</p>
        <h2 id="opening-title" tabIndex={-1} ref={focusFirst}>
          Where do you work?
        </h2>
        <p id="opening-lead">
          This map shows how long it takes to get to work from areas in and
          around London, allowing for delays, and what homes there cost to rent.
        </p>
        <WorkplaceHubs {...filters} />
        <div className="opening-screen__chosen" role="status">
          {isChosen && (
            <>
              {"Your workplace: "}
              <WorkplaceCaption {...filters} />
            </>
          )}
        </div>
        <h3 id="opening-access">How would you get to the station?</h3>
        <AccessWays {...filters} />
        <h3 id="opening-limits">Limits (optional)</h3>
        <CommuteAndRent {...filters} />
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
 * Ask a first-time visitor where they work, while the map loads behind. This
 * shows the filters' own controls, so each choice reaches the map at once and
 * is kept however the screen is closed. The filters leave them out meanwhile,
 * as two copies on the page would share their names.
 */
export function showOpeningScreen(
  { searchContainer, lend }: ControlPanel,
  search: LocationSearch,
  onClose: () => void,
) {
  let filters!: FilterProps;
  let isChosen = false;
  let isSeen = true;
  /** Go on to the map once the place is known, as its button was pressed. */
  let wantsMap = false;
  let screen: ReturnType<typeof showDialog> | undefined;

  const takeBack = lend((newFilters) => {
    filters = newFilters;
    screen?.draw(ask());
  });

  function showMap({ detail }: MouseEvent): void {
    // Don't let a double-click answer a question that the first click asked.
    if (detail > 1) return;
    // Look up what was typed but not chosen, rather than ignore it.
    wantsMap = search.hasText();
    if (!wantsMap && isChosen) dialog.close();
    else if (!search.submit()) {
      search.setFeedback("Choose where you work first.");
    }
  }

  const ask = () => (
    <Questions
      filters={filters}
      isChosen={isChosen}
      onSkip={() => dialog.close()}
      onShowMap={showMap}
    />
  );

  screen = showDialog(
    document.body,
    {
      className: "welcome-guide opening-screen",
      labelledBy: "opening-name opening-title",
      describedBy: "opening-lead",
      // The search box closes its suggestions on Escape first.
      leavesEscape: true,
      onClose() {
        if (isSeen) rememberWelcomeSeen();
        takeBack();
        search.clear();
        onClose();
      },
    },
    ask(),
  );
  const { dialog, draw } = screen;
  dialog.querySelector(".hub-grid")!.before(searchContainer);
  // Forget that press once its search has ended or its text has changed.
  for (const type of ["click", "keydown"]) {
    dialog.addEventListener(
      type,
      () => (wantsMap &&= search.isWaiting()),
      true,
    );
  }
  search.clear("workplace");

  return {
    /** Close without counting as seen, as there is no map to show. */
    leave(): void {
      isSeen = false;
      dialog.close();
    },
    /** Show a workplace, or return false if the map can't use or has it. */
    accept({ label, lat, lng, hubId }: PinInput, current: PinInput): boolean {
      const searched = document.activeElement?.closest(".search-box");
      search.clear("workplace");
      if (!isWithinLondonBounds(lat, lng)) {
        search.setFeedback(`${label} is too far from London for this map.`);
        return false;
      }
      isChosen = true;
      draw(ask());
      // Otherwise put a phone's keyboard away after a search, and move on to the
      // next question.
      if (wantsMap) dialog.close();
      else if (searched) {
        dialog.querySelector<HTMLElement>(".access-ways input")!.focus();
      }
      return !hubId || hubId !== current.hubId;
    },
  };
}
