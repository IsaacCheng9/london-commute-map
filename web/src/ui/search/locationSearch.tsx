/**
 * Put the search box on the page. The searcher works out what it shows, and
 * the components draw that. What must touch the page directly is in here.
 */
import { createRef, type KeyboardEvent } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { AddedPlace } from "./places";
import { isShowMapButton, SearchBox } from "./searchBox";
import { Searcher, type SearchHandlers, type SearchOptions } from "./searcher";

export type LocationSearch = ReturnType<typeof createLocationSearch>;

export function createLocationSearch(
  container: HTMLElement,
  handlers: SearchHandlers,
  options: SearchOptions = {},
) {
  const root = createRoot(container);
  const inputRef = createRef<HTMLInputElement>();
  const listRef = createRef<HTMLUListElement>();
  const searcher = new Searcher(handlers, options, draw);
  let isKeptClosed = false;

  /**
   * Draw the latest view before returning, as the app at once moves the focus
   * or puts the box somewhere else.
   */
  function draw(): void {
    const focused = document.activeElement;
    const wasInList = listRef.current?.contains(focused);
    flushSync(() =>
      root.render(
        <SearchBox
          view={searcher.view}
          searcher={searcher}
          inputRef={inputRef}
          listRef={listRef}
          onFocus={() => {
            if (!isKeptClosed) searcher.reopen();
          }}
          onEscape={onEscape}
        />,
      ),
    );
    // Don't leave a keyboard nowhere when the suggestion it was on goes.
    if (wasInList && !focused!.isConnected) inputRef.current!.focus();
  }

  function onEscape(event: KeyboardEvent): void {
    const done = searcher.dismiss();
    if (!done) return;
    event.preventDefault();
    event.stopPropagation();
    if (done === "cleared" || event.target === inputRef.current) return;
    // Going back to the box usually shows its suggestions again.
    isKeptClosed = true;
    inputRef.current!.focus();
    isKeptClosed = false;
  }

  function onPointerDown({ target }: PointerEvent): void {
    // A double-click on that button must not undo what its first click did.
    if (isShowMapButton(target)) return;
    if (target instanceof Node && !container.contains(target)) {
      searcher.dismiss();
    }
  }
  document.addEventListener("pointerdown", onPointerDown);
  draw();

  return {
    updateContext: searcher.updateContext.bind(searcher),
    setFeedback: searcher.setFeedback.bind(searcher),
    clear: searcher.clear.bind(searcher),
    /** Make the next chosen result a quick trip, the current home or a flat. */
    startAddingPlace(kind: AddedPlace = "trip"): void {
      searcher.clear(kind);
      inputRef.current!.focus();
    },
    isWaiting: (): boolean => searcher.isWaiting,
    hasText: (): boolean => searcher.view.query.trim() !== "",
    /** Do what Enter does in the box, or return false if it is empty. */
    submit(): boolean {
      inputRef.current!.focus();
      return searcher.submit();
    },
    dispose(): void {
      searcher.dispose();
      document.removeEventListener("pointerdown", onPointerDown);
      root.unmount();
    },
  };
}
