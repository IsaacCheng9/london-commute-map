/**
 * Let the browser's Back button close what was opened last, and bring back the
 * area or list before it. Each entry in the browser's history lists the steps
 * that led to it, so they outlast a reload. A reload closes the panels, so the
 * first sync then goes back past their steps. Settings add no steps, and keep
 * their latest values when going back.
 */
import { state, writeAddress } from "./store";
import { isMobileViewport } from "./viewport";

type Panel = "filters" | "compare" | "top" | "pick";

interface Step {
  readonly area: string | null;
  readonly panel: Panel | null;
}

export interface BackStepsNeeds {
  readonly countCompared: () => number;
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
  isTopAreasOpen,
  openArea,
  closeArea,
  panels,
}: BackStepsNeeds) {
  let steps: readonly Step[] = window.history.state?.steps ?? [getStep()];
  /** Whether the browser is on its way to an earlier entry. */
  let isMoving = false;
  let isQueued = false;

  function getPanel(): Panel | null {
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
    const step = getStep();
    const last = steps.length - 1;
    const now = steps[last]!;
    const isNewArea = step.area !== null && step.area !== now.area;
    const isNewPanel = step.panel !== null && step.panel !== now.panel;
    const isSamePanel = step.panel === now.panel;

    // Going back to where something was opened stops Back from reopening it.
    const isSame = ({ area, panel }: Step): boolean =>
      area === step.area && panel === step.panel;
    if (isSame(now)) return;
    let target = isNewArea ? -1 : steps.map(isSame).lastIndexOf(true);
    if (target < 0 && !isNewArea && !isNewPanel) {
      target = steps.findIndex(
        ({ area, panel }) =>
          (step.area === null && area !== null) ||
          (!isSamePanel && panel === now.panel),
      );
    }
    if (target >= 0 && target < last) {
      isMoving = true;
      window.history.go(target - last);
      return;
    }
    // A thumb often picks the wrong area, so on a phone Back only closes it.
    const isSwap =
      isNewArea && now.area !== null && isSamePanel && isMobileViewport();
    if (target === last || isSwap || steps.length >= MAX_STEPS) {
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
    const open = getPanel();
    if (open !== null && open !== panel) panels[open](false);
    if (area !== state.selectedHexId) {
      if (area === null) closeArea();
      else openArea(area);
    }
    if (panel !== null && panel !== open) panels[panel](true);
  }

  function onPopState({ state: entry }: PopStateEvent): void {
    steps = entry?.steps ?? [getStep()];
    const step = steps.at(-1)!;
    const isGone =
      step.area !== null &&
      !state.loading &&
      !state.cells.some(({ h3Index }) => h3Index === step.area);
    if (isMoving) isMoving = false;
    else if (!isGone) show(step);
    // Skip an area that new settings have taken off the map.
    else if (steps.length > 1) return window.history.back();
    save([...steps.slice(0, -1), getStep()]);
  }

  window.addEventListener("popstate", onPopState);

  save(steps);
  return {
    queue,
    dispose: () => window.removeEventListener("popstate", onPopState),
  };
}
