import { cellToBoundary, cellToLatLng, latLngToCell } from "h3-js";
import { afterAll, beforeEach, vi } from "vitest";
import { setH3TestFallbackForTests } from "../src/shared/h3";
import { LAST_SEARCH_STORAGE_KEY } from "../src/state/lastSearch";
import { QUICK_TRIPS_STORAGE_KEY } from "../src/state/quickTripPlaces";

/**
 * Restore the test-only h3-js fallback for pure unit tests that bypass
 * routerWorker without importing h3-js into main-thread production code.
 */
export function restoreH3TestFallbackForTests(): void {
  setH3TestFallbackForTests({
    cellToLatLng,
    cellToBoundary: (h3Index) =>
      cellToBoundary(h3Index, true) as [number, number][],
    latLngToCell,
  });
}

restoreH3TestFallbackForTests();

const wait = setTimeout; // Tests may fake it.

/** Let jsdom reach another entry in its history, which takes two tasks. */
export async function finishGoingBack(): Promise<void> {
  for (let task = 0; task < 4; task += 1) {
    await new Promise((resolve) => wait(resolve));
  }
}

// Draw no areas, as jsdom has no workers and some tests count their messages.
vi.mock("../src/map/hexTileWorker?worker&inline", () => ({
  default: class {
    postMessage() {}
  },
}));

// Start every DOM test as a returning visitor so the map is not covered.
beforeEach(async () => {
  if (typeof window !== "undefined") {
    // Close the last test's page, and let any step back that it took finish.
    window.dispatchEvent(new Event("pagehide"));
    if (window.history.length > 1) {
      await finishGoingBack();
      window.history.replaceState(null, "", "/");
    }
    window.localStorage.removeItem(QUICK_TRIPS_STORAGE_KEY);
    window.localStorage.setItem(
      LAST_SEARCH_STORAGE_KEY,
      '{"query":"?a=kings_cross"}',
    );
    // Run tests in a wide window, as jsdom's 1024px one folds the filters.
    window.matchMedia = (query) => matchWidth(query, 1920);
    // Stand in for the browser's size reports, as jsdom has no layout.
    window.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
});

// React finishes some work in later tasks. Let those run before the page goes,
// as they fail without a window. A slow computer may do only one each turn.
const nextTurn = (globalThis as { setImmediate?: (go: () => void) => void })
  .setImmediate!; // Tests may fake it.
afterAll(async () => {
  if (typeof window === "undefined") return;
  for (let turn = 0; turn < 100; turn += 1) {
    await new Promise((resolve) => nextTurn(() => resolve(null)));
  }
});

/** Answer a media query for a window of the given width, with no touch. */
export function matchWidth(query: string, width: number): MediaQueryList {
  const [, min = "0"] = /min-width: (\d+)px/.exec(query) ?? [];
  const [, max = "0"] = /max-width: (\d+)px/.exec(query) ?? [];
  const matches =
    (min !== "0" || max !== "0") &&
    width >= Number(min) &&
    (max === "0" || width <= Number(max));
  return Object.assign(new EventTarget(), {
    matches,
    media: query,
  }) as MediaQueryList;
}
