import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

/**
 * Draw with React inside a panel that doesn't use it yet. Everything is on the
 * page by the time this returns, as the app then moves the focus into it.
 * Delete this file once the filters use React.
 */
export function createIsland(
  element: HTMLElement,
): (contents: ReactNode) => void {
  const root = createRoot(element);
  return (contents) => flushSync(() => root.render(contents));
}
