/**
 * The filters: a panel over the map on computers, and a sheet that slides up
 * on phones. Each file in `filters` draws one part of it.
 */
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import "./filters/controlPanel.css";
import type { ReachabilitySummary } from "../map/hexLayer";
import { createInitialAppState, type AppState } from "../state/appState";
import type { FlatStore } from "../state/flats";
import { focusHomeCost } from "./currentHomeSection";
import { ActiveChips } from "./filters/activeChips";
import { Header } from "./filters/header";
import { Limits } from "./filters/limits";
import { MoreOptions } from "./filters/options";
import { attachPanelDrag } from "./filters/panelDrag";
import { focusLastTrip } from "./filters/quickTrips";
import { createSavedMenu } from "./filters/savedMenu";
import { ToggleBar } from "./filters/toggleBar";
import { TravelTimes } from "./filters/travelTimes";
import type { ControlPanelHandlers, FilterProps } from "./filters/view";
import { WhatMatters } from "./filters/whatMatters";
import { Workplaces } from "./filters/workplaces";
import type { PinInput } from "../worker/types";
import type { HomeView } from "./homeComparison";
import type { LooserLimits } from "./findLooserLimits";
import type { SavedSearch } from "./savedSearches";
import type { Searcher } from "./search/searcher";
import { WorkplaceSearch, type WorkplaceSlot } from "./search/workplaceSearch";

export type ControlPanel = ReturnType<typeof createControlPanel>;

/** Draws some of the controls elsewhere, while they are out of the filters. */
interface Borrower {
  readonly draw: (props: FilterProps) => void;
  readonly onChooseWorkplace: (slot: WorkplaceSlot) => void;
}

export function createControlPanel(
  root: HTMLElement,
  handlers: ControlPanelHandlers,
) {
  root.className = "control-panel";
  const react = createRoot(root);
  const saved = createSavedMenu(root, handlers, draw);
  let state = createInitialAppState();
  let summary: ReachabilitySummary = {
    totalHexes: 0,
    reachableHexes: 0,
    affordableHexes: 0,
  };
  let flats: FlatStore | undefined;
  let looser: LooserLimits | undefined;
  let borrower: Borrower | undefined;
  let isDisposed = false;
  const workplaces = {
    A: new WorkplaceSearch((pin) => chooseWorkplace("A", pin), draw),
    B: new WorkplaceSearch((pin) => chooseWorkplace("B", pin), draw),
  };

  function chooseWorkplace(slot: WorkplaceSlot, pin: PinInput): void {
    // Put a phone's keyboard away.
    if (window.matchMedia("(pointer: coarse)").matches) {
      (document.activeElement as HTMLElement | null)?.blur();
    }
    handlers.onChooseWorkplace(slot, pin);
    borrower?.onChooseWorkplace(slot);
  }

  /** Finish before returning, as the app then moves the focus into it. */
  function draw(): void {
    if (isDisposed) return;
    const props = { state, flats, handlers, workplaces };
    const lendingProps = { ...props, isLent: borrower !== undefined };
    flushSync(() =>
      react.render(
        <>
          <ToggleBar
            state={state}
            summary={summary}
            onToggle={() => {
              if (!drag.endsDrag()) handlers.onToggleMobileSheet();
            }}
          />
          <header className="control-panel__header">
            <Header state={state} handlers={handlers} menu={saved.menu} />
          </header>
          <div className="control-panel__body">
            {!lendingProps.isLent && (
              <ActiveChips state={state} handlers={handlers} />
            )}
            <Workplaces {...lendingProps} />
            <TravelTimes {...props} />
            <Limits {...lendingProps} summary={summary} looser={looser} />
            <WhatMatters {...props} />
            <MoreOptions {...lendingProps} />
            <p className="panel-footnote" hidden={!state.snapshotNotice}>
              {state.snapshotNotice}
            </p>
          </div>
        </>,
      ),
    );
    borrower?.draw(props);
  }

  draw();
  const find = (selector: string) => root.querySelector<HTMLElement>(selector)!;
  const body = find(".control-panel__body");
  const drag = attachPanelDrag({
    root,
    toggle: find(".control-panel__mobile-toggle"),
    header: find(".control-panel__header"),
    body,
    onToggle: handlers.onToggleMobileSheet,
  });

  // The search box draws itself in here, and moves to the top bar on phones.
  const searchContainer = document.createElement("div");
  searchContainer.className = "control-panel__search";

  /** Put the search box in its place in the panel. */
  function attachSearchContainer(): void {
    if (searchContainer.parentElement !== root) body.before(searchContainer);
  }
  attachSearchContainer();

  return {
    searchContainer,
    attachSearchContainer,
    /** Tell the workplaces' boxes which stations there are. */
    updateWorkplaces(context: Parameters<Searcher["updateContext"]>[0]): void {
      workplaces.A.searcher.updateContext(context);
      workplaces.B.searcher.updateContext(context);
    },
    closeSavedPopover: saved.close,
    setSavedSearches: (searches: readonly SavedSearch[]): void =>
      saved.show({ searches }),
    focusLastTrip: (): void => focusLastTrip(root),
    focusHomeCost: (): void => focusHomeCost(root),
    update(
      newState: AppState,
      newSummary: ReachabilitySummary,
      newFlats?: FlatStore,
      newLooser?: LooserLimits,
    ): void {
      const isExpanded = newState.mobileSheetExpanded;
      if (state.mobileSheetExpanded && !isExpanded) saved.close();
      state = newState;
      summary = newSummary;
      flats = newFlats;
      looser = newLooser;
      root.classList.toggle("control-panel--expanded", isExpanded);
      drag.setExpanded(isExpanded);
      draw();
    },
    /** Show a change to the home, which doesn't wait for the map. */
    updateHome({ home, homeDetails }: HomeView): void {
      state = { ...state, home, homeDetails };
      draw();
    },
    /**
     * Leave out what the opening screen asks for, and have it draw the settings
     * now and after each change instead. Return a way to take them back.
     */
    lend(newBorrower: Borrower): () => void {
      borrower = newBorrower;
      draw();
      return () => {
        borrower = undefined;
        draw();
      };
    },
    dispose(): void {
      saved.destroy();
      workplaces.A.searcher.dispose();
      workplaces.B.searcher.dispose();
      isDisposed = true;
      drag.destroy();
      react.unmount();
    },
  };
}
