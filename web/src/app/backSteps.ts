/**
 * Let the browser's Back button close what was opened last, and bring back the
 * area or list before it. Each entry in the browser's history lists the steps
 * that led to it, so they outlast a reload. A reload closes the panels, so the
 * first sync then goes back past their steps. Settings add no steps, and keep
 * their latest values when going back.
 *
 * The first step is always the map alone, even where a link opens an area or
 * the comparison, so that there is always somewhere to go once those close.
 */
import { state, writeAddress } from "./store";
import { isMobileViewport } from "./viewport";

type Panel = "about" | "filters" | "compare" | "top" | "pick";

interface Step {
  readonly area: string | null;
  readonly panel: Panel | null;
}

const MAP_ALONE: Step = { area: null, panel: null };

const isSame = (a: Step, b: Step): boolean =>
  a.area === b.area && a.panel === b.panel;

export interface BackStepsNeeds {
  readonly countCompared: () => number;
  readonly isAboutOpen: () => boolean;
  readonly isTopAreasOpen: () => boolean;
  readonly openArea: (h3Index: string) => void;
  readonly closeArea: () => void;
  /** Open or close each panel. */
  readonly panels: Readonly<Record<Panel, (open: boolean) => void>>;
}

/** Stay below the 50 entries that browsers keep, as older ones disappear. */
const MAX_STEPS = 30;

export function createBackSteps({
  countCompared,
  isAboutOpen,
  isTopAreasOpen,
  openArea,
  closeArea,
  panels,
}: BackStepsNeeds) {
  let steps: readonly Step[] = window.history.state?.steps ?? [MAP_ALONE];
  /** Whether the browser is on its way to an earlier entry. */
  let isMoving = false;
  let isQueued = false;
  let isExample = false;

  function getPanel(): Panel | null {
    if (isAboutOpen()) return "about";
    if (state.interactionMode !== "inspect") return "pick";
    // A wider window always shows the filters, unless an area folds them.
    const canOpenFilters = isMobileViewport() || state.selectedHexId !== null;
    if (state.mobileSheetExpanded && canOpenFilters) return "filters";
    if (state.comparisonOpen && countCompared() > 0) return "compare";
    return isTopAreasOpen() ? "top" : null;
  }

  function getStep(): Step {
    return { area: state.selectedHexId, panel: getPanel() };
  }

  /** Keep the steps in the browser's history, in a new entry if asked. */
  function save(next: readonly Step[], isNew = false): void {
    try {
      // The address already shows a new area, so give the old entry its own.
      if (isNew) writeAddress(steps.at(-1)!.area);
      const entry = { ...window.history.state, steps: next };
      window.history[isNew ? "pushState" : "replaceState"](entry, "");
      steps = next;
    } catch {
      // Safari limits how often a page may do this, so wait for a later step.
    }
    writeAddress();
  }

  /** Match the browser's history to what is open now. */
  function sync(): void {
    isQueued = false;
    if (isMoving) return;
    // Start again from here for the example, as the entries before it have
    // other addresses, and the real map needs this one back.
    if (state.loadFailure && !isExample) {
      isExample = true;
      save([MAP_ALONE]);
    }
    const step = getStep();
    const last = steps.length - 1;
    const now = steps[last]!;
    if (isSame(now, step)) return;
    const isNewArea = step.area !== null && step.area !== now.area;
    const isNewPanel = step.panel !== null && step.panel !== now.panel;
    const isSamePanel = step.panel === now.panel;

    // Drop every step that has what just closed, or Back would open it again.
    const isClosing = !isNewArea && !isNewPanel;
    const closed = steps.findIndex(
      ({ area, panel }) =>
        (step.area === null && now.area !== null && area !== null) ||
        (!isSamePanel && panel === now.panel),
    );
    // Then go back to where only the rest was open, if anywhere.
    const same = (isClosing ? steps.slice(0, closed) : steps)
      .map((earlier) => !isNewArea && isSame(earlier, step))
      .lastIndexOf(true);
    const target = isClosing && same < 0 ? closed : same;
    if (target >= 0 && target < last) {
      isMoving = true;
      window.history.go(target - last);
      return;
    }
    // A thumb often picks the wrong area, so on a phone Back only closes it.
    const isSwap =
      isNewArea && now.area !== null && isSamePanel && isMobileViewport();
    // About closes as its example opens, so nothing should go back to it.
    const isFromAbout = now.panel === "about";
    // Let About go one over, or Back would also lose the area behind it.
    const isFull = steps.length >= MAX_STEPS && step.panel !== "about";
    if (target === last || isSwap || isFromAbout || isFull) {
      save([...steps.slice(0, -1), step]);
    } else {
      save([...steps, step], true);
    }
  }

  /** Wait for the rest of a press, which can close one panel for another. */
  function queue(): void {
    if (isQueued) return;
    isQueued = true;
    queueMicrotask(sync);
  }

  function show({ area, panel }: Step): void {
    // Close About first, as another panel can still be open behind it.
    if (panel !== "about" && isAboutOpen()) panels.about(false);
    const open = getPanel();
    // About opens over the other panels, and leaves them as they are.
    if (open !== null && open !== panel && panel !== "about") {
      panels[open](false);
    }
    if (area !== state.selectedHexId) {
      if (area === null) closeArea();
      else openArea(area);
    }
    if (panel !== null && panel !== open) panels[panel](true);
  }

  function onPopState({ state: entry }: PopStateEvent): void {
    steps = entry?.steps ?? [MAP_ALONE];
    const step = steps.at(-1)!;
    const isEmptied = step.panel === "compare" && countCompared() === 0;
    const isOpenAlready =
      steps.length > 1 &&
      isSame(getStep(), isEmptied ? { ...step, panel: null } : step);
    const isGone =
      step.area !== null &&
      !state.loading &&
      !state.cells.some(({ h3Index }) => h3Index === step.area);
    if (isMoving) {
      isMoving = false;
      if (steps.length > 1) steps = [...steps.slice(0, -1), getStep()];
    }
    // Skip an area that new settings have taken off the map, and a step that
    // would change nothing because its comparison has since been emptied.
    else if (isGone || isOpenAlready) return window.history.back();
    else show(step);
    save(steps);
    // Something may have opened while the browser was on its way.
    sync();
  }

  window.addEventListener("popstate", onPopState);

  save(steps);
  queue();
  return {
    queue,
    dispose: () => window.removeEventListener("popstate", onPopState),
  };
}
