import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

interface DialogOptions {
  readonly className: string;
  /** The IDs of the elements that name it. */
  readonly labelledBy: string;
  readonly describedBy?: string;
  /** Close on a press outside, in browsers that can. */
  readonly closesOutside?: boolean;
  /** Leave Escape to the browser, for contents that use the key themselves. */
  readonly leavesEscape?: boolean;
  /** Called however it closes, while its contents are still on the page. */
  readonly onClose?: () => void;
}

/**
 * Show a modal dialog until it closes, then take it off the page. The browser
 * keeps the focus inside and puts it back afterwards, but only if everything
 * closes the dialog with `close()` instead of removing it. Return a way to draw
 * new contents too.
 */
export function showDialog(
  host: HTMLElement,
  options: DialogOptions,
  contents: ReactNode,
): { dialog: HTMLDialogElement; draw: (contents: ReactNode) => void } {
  const { labelledBy, describedBy, onClose } = options;
  const dialog = document.createElement("dialog");
  dialog.className = options.className;
  dialog.setAttribute("aria-labelledby", labelledBy);
  if (describedBy) dialog.setAttribute("aria-describedby", describedBy);
  if (options.closesOutside) dialog.setAttribute("closedby", "any");
  host.append(dialog);
  const root = createRoot(dialog);
  const draw = (contents: ReactNode) => flushSync(() => root.render(contents));
  // Draw it before it opens, as the browser then looks for what to focus.
  draw(contents);

  // Capture Escape first so the panels behind do not close as well.
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Escape" || event.isComposing) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    dialog.close();
  };
  if (!options.leavesEscape) window.addEventListener("keydown", onKeyDown, true);
  // Cover every way of closing, including the Android back gesture.
  dialog.addEventListener("close", () => {
    window.removeEventListener("keydown", onKeyDown, true);
    onClose?.();
    root.unmount();
    dialog.remove();
  });
  dialog.showModal();
  return { dialog, draw };
}

/**
 * Give a dialog's focus to this element first. React has its own `autoFocus`,
 * which leaves out the attribute that the browser looks for.
 */
export const focusFirst = (element: HTMLElement | null): void =>
  element?.setAttribute("autofocus", "");
