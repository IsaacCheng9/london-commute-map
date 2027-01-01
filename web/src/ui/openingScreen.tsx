import type { MouseEventHandler } from "react";
import type { ControlPanel } from "./controlPanel";
import { focusFirst, showDialog } from "./dialog";
import { AccessWays } from "./filters/accessWays";
import { CommuteAndRent } from "./filters/limits";
import type { FilterProps } from "./filters/view";
import { AddWorkplace } from "./filters/workplaces";
import { WorkplaceField } from "./search/workplaceField";
import { rememberWelcomeSeen } from "./welcomeSeen";

export type OpeningScreen = ReturnType<typeof showOpeningScreen>;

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
        <p id="opening-name">London Commute Map</p>
        <h2 id="opening-title" tabIndex={-1} ref={focusFirst}>
          Where do you work?
        </h2>
        <p id="opening-lead">
          This map shows how long it takes to get to work from areas in and
          around London, allowing for delays, and what homes there cost to rent.
        </p>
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
        <h3 id="opening-access" className="panel-section__title">
          How would you get to the station?
        </h3>
        <AccessWays {...filters} />
        <h3 id="opening-limits" className="panel-section__title">
          Limits (optional)
        </h3>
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
  { lend }: ControlPanel,
  onClose: () => void,
) {
  let filters!: FilterProps;
  let isChosen = false;
  let isSeen = true;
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
      // Otherwise put a phone's keyboard away after a search, and move on to the
      // next question.
      if (wantsMap) showMap();
      else if (!document.activeElement?.closest(".hub-grid")) {
        dialog.querySelector<HTMLElement>(".access-ways input")!.focus();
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
        if (isSeen) rememberWelcomeSeen();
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
    /** Close without counting as seen, as there is no map to show. */
    leave(): void {
      isSeen = false;
      // Forget what was typed now, as browsers report the closing later.
      A.leave();
      B.leave();
      dialog.close();
    },
  };
}
