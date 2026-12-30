import { beforeEach } from "vitest";
import { WELCOME_SEEN_STORAGE_KEY } from "../src/ui/welcomeGuide";

// Start every DOM test as a returning visitor so the map is not covered.
beforeEach(() => {
  if (typeof window !== "undefined") {
    window.localStorage.setItem(WELCOME_SEEN_STORAGE_KEY, "1");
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
