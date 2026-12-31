import type { ReactElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

/** Draw one component in an element of its own, and return a way to change it. */
export function renderElement(element: ReactElement) {
  const root = document.createElement("div");
  const react = createRoot(root);
  const draw = (next: ReactElement) => flushSync(() => react.render(next));
  draw(element);
  return { root, draw, unmount: () => react.unmount() };
}
