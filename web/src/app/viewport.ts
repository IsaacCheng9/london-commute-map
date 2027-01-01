/** Tell which layout this window shows, and what is on screen. */
import {
  MAX_COMPARED_HEXES,
  MAX_COMPARED_ON_PHONES,
} from "../state/appState";

export function isMobileViewport(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  if (typeof window.matchMedia === "function") {
    return window.matchMedia("(max-width: 768px)").matches;
  }
  return window.innerWidth <= 768;
}

/**
 * Match windows that show one panel at a time. The filters and area details
 * take 818px with their margins, which is over half of any window narrower
 * than 1636px. Matches styles.css.
 */
export const COMPACT_QUERY = "(min-width: 769px) and (max-width: 1639px)";

export function isCompactViewport(): boolean {
  return window.matchMedia?.(COMPACT_QUERY).matches ?? false;
}

/**
 * Return whether Top areas fits beside an area's details, with enough height
 * for a few rows. Matches styles.css.
 */
export function canDockList(): boolean {
  const query = "(min-width: 1221px) and (min-height: 641px)";
  return window.matchMedia?.(query).matches ?? false;
}

export function isOnePanelViewport(): boolean {
  return isMobileViewport() || isCompactViewport();
}

export function getLayout(): "phone" | "compact" | "wide" {
  if (isMobileViewport()) return "phone";
  return isCompactViewport() ? "compact" : "wide";
}

/** Return how many areas someone can add to the comparison here. */
export function getMaxCompared(): number {
  return isMobileViewport() ? MAX_COMPARED_ON_PHONES : MAX_COMPARED_HEXES;
}

/** Return whether a control is on screen, assuming so in older browsers. */
export function isShown(el: Element): boolean {
  return (
    el.isConnected &&
    (el.checkVisibility?.({ visibilityProperty: true }) ?? true)
  );
}
