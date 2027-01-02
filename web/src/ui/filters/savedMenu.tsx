/** Save the current settings under a name, to come back to later. */
import { useRef } from "react";
import type { AppState } from "../../state/appState";
import { classNames } from "../classNames";
import {
  MAX_SAVED_SEARCHES,
  MAX_SAVED_SEARCH_NAME_LENGTH,
  isSavedSearchActive,
  summarizeSavedSearchTags,
  type SavedSearch,
} from "../savedSearches";
import "./savedMenu.css";
import type { ControlPanelHandlers } from "./view";

const MENU_ID = "saved-searches-popover";

/** What the button and its menu show, and how they change it. */
export interface SavedMenu {
  readonly isOpen: boolean;
  readonly searches: readonly SavedSearch[];
  /** Whether the browser refused to store the last change. */
  readonly isUnsaved: boolean;
  readonly toggle: () => void;
  readonly save: (name: string) => void;
  readonly apply: (search: SavedSearch) => void;
  readonly remove: (id: string) => void;
}

export function SavedButton({
  menu: { isOpen, searches, toggle },
}: {
  readonly menu: SavedMenu;
}) {
  const { length } = searches;
  return (
    <button
      type="button"
      className={classNames(
        "header-action-btn header-action-btn--saved",
        length > 0 && "has-saved",
        isOpen && "is-active",
      )}
      title={length > 0 ? `Saved searches (${length})` : "Saved searches"}
      aria-expanded={isOpen}
      aria-controls={MENU_ID}
      onClick={toggle}
    >
      Saved
    </button>
  );
}

export function SavedSearches({
  menu,
  defaultName,
  isExample,
  currentState,
}: {
  readonly menu: SavedMenu;
  /** The name that a search gets if none is typed. */
  readonly defaultName: string;
  /** Whether the map is made up, which drops settings such as driving. */
  readonly isExample: boolean;
  /** Live map state used to mark whichever saved search is currently active. */
  readonly currentState?: AppState;
}) {
  const { searches } = menu;
  const nameRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  return (
    <div
      id={MENU_ID}
      className="saved-searches-popover"
      role="region"
      aria-label="Saved searches"
      hidden={!menu.isOpen}
    >
      <div className="saved-searches-popover__header">
        <span className="saved-searches-popover__title">Saved searches</span>
        <span className="saved-searches-popover__count">
          {`${searches.length}/${MAX_SAVED_SEARCHES}`}
        </span>
      </div>
      <form
        className="saved-searches-form"
        onSubmit={(event) => {
          event.preventDefault();
          const box = nameRef.current!;
          menu.save(box.value);
          box.value = "";
        }}
      >
        <span className="typed-box">
          <input
            ref={nameRef}
            type="text"
            className="saved-searches-form__input"
            maxLength={MAX_SAVED_SEARCH_NAME_LENGTH}
            aria-label="Saved search name"
            placeholder={isExample ? "Can't save the example" : defaultName}
            disabled={isExample}
          />
        </span>
        <button
          type="submit"
          className="saved-searches-form__submit"
          disabled={isExample}
        >
          Save current
        </button>
      </form>
      <p className="saved-searches-note" hidden={!menu.isUnsaved}>
        Browser storage is unavailable, so changes only last for this session.
      </p>
      <ul
        ref={listRef}
        className="saved-searches-list"
        hidden={searches.length === 0}
      >
        {searches.map((search) => {
          const isCurrent =
            currentState !== undefined &&
            isSavedSearchActive(search, currentState);
          const tags = summarizeSavedSearchTags(search);
          return (
            <li
              key={search.id}
              className={classNames(
                "saved-searches-item",
                isCurrent && "is-current",
              )}
            >
              <button
                type="button"
                className="saved-searches-item__apply"
                title={search.name}
                aria-current={isCurrent ? "true" : undefined}
                onClick={() => menu.apply(search)}
              >
                <span className="saved-searches-item__head">
                  <span className="saved-searches-item__name">
                    {search.name}
                  </span>
                  {isCurrent && (
                    <span className="saved-searches-item__badge">Active</span>
                  )}
                </span>
                {tags.length > 0 && (
                  <span className="saved-searches-item__tags">
                    {tags.map((tag, index) => (
                      <span
                        key={`${index}:${tag}`}
                        className="saved-searches-item__tag"
                      >
                        {tag}
                      </span>
                    ))}
                  </span>
                )}
              </button>
              <button
                type="button"
                className="saved-searches-item__delete"
                aria-label={`Delete ${search.name}`}
                onClick={(event) => {
                  // A press outside closes the menu, and this button will have
                  // gone from it by the time that is checked.
                  event.stopPropagation();
                  const hadFocus =
                    document.activeElement === event.currentTarget;
                  menu.remove(search.id);
                  if (hadFocus) {
                    (
                      listRef.current!.querySelector("button") ??
                      nameRef.current!
                    ).focus();
                  }
                }}
              >
                {"\u00d7"}
              </button>
            </li>
          );
        })}
      </ul>
      <p
        className="saved-searches-empty"
        hidden={searches.length > 0 || isExample}
      >
        Save your current filters and workplace to jump back anytime.
      </p>
    </div>
  );
}

/** Keep what the menu shows, and close it on Escape or a press elsewhere. */
export function createSavedMenu(
  root: HTMLElement,
  handlers: ControlPanelHandlers,
  redraw: () => void,
) {
  let menu: SavedMenu = {
    isOpen: false,
    searches: [],
    isUnsaved: false,
    toggle: () => (menu.isOpen ? close() : open()),
    save: (name) =>
      show({ isUnsaved: handlers.onSaveSearch?.(name) === false }),
    apply(search) {
      // Move focus first because hiding the menu would drop it on the page.
      close(true);
      handlers.onApplySavedSearch?.(search);
    },
    remove: (id) =>
      show({ isUnsaved: handlers.onDeleteSavedSearch?.(id) === false }),
  };

  function show(
    changes: Partial<Pick<SavedMenu, "isOpen" | "searches" | "isUnsaved">>,
  ): void {
    menu = { ...menu, ...changes };
    redraw();
  }

  const find = (selector: string) => root.querySelector<HTMLElement>(selector)!;

  function open(): void {
    show({ isOpen: true });
    handlers.onSavedPopoverOpenChange?.(true);
    find(`#${MENU_ID} input`).focus();
  }

  function close(restoreFocus = false): void {
    if (!menu.isOpen) return;
    show({ isOpen: false });
    handlers.onSavedPopoverOpenChange?.(false);
    if (restoreFocus && root.isConnected) {
      find(".header-action-btn--saved").focus();
    }
  }

  // Listen from the start, as the first listener to take Escape keeps it from
  // the panels behind.
  const events = new AbortController();
  const options = { signal: events.signal };
  document.addEventListener(
    "click",
    ({ target }) => {
      const isInside =
        target instanceof Element &&
        target.closest(`#${MENU_ID}, .header-action-btn--saved`);
      if (!isInside) close();
    },
    options,
  );
  window.addEventListener(
    "keydown",
    (event) => {
      if (!menu.isOpen || event.key !== "Escape" || !root.isConnected) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      close(true);
    },
    options,
  );

  return {
    get menu(): SavedMenu {
      return menu;
    },
    show,
    close,
    destroy(): void {
      close();
      events.abort();
    },
  };
}
