/** Draw the search box and the suggestions under it. */
import type { KeyboardEvent, RefObject } from "react";
import { classNames } from "../classNames";
import type { AddedPlace, SearchPlace } from "./places";
import type { Searcher, SearchList, SearchView } from "./searcher";

const LIST_ID = "location-search-results";
const optionId = (listId: string, index: number): string =>
  `${listId}-${index}`;

const DEFAULT_PLACEHOLDER = "Look up an area to live in";

/** Ask for each kind of place, and say what choosing one does. */
const ADDING_WORDS: Readonly<
  Record<AddedPlace, { readonly placeholder: string; readonly action?: string }>
> = {
  trip: {
    placeholder: "Search for a place to add...",
    action: "Add to quick trips",
  },
  home: {
    placeholder: "Search for your current home...",
    action: "Set as current home",
  },
  flat: {
    placeholder: "Search for the flat's postcode...",
    action: "Save a flat here",
  },
  // Its box already says what a place becomes.
  workplace: { placeholder: "Station, postcode or place" },
};

/** What the text box of every search shares. */
export const inputProps = (
  listId: string,
  { isOpen, list, adding }: SearchView,
) =>
  ({
    type: "text",
    enterKeyHint: "search",
    className: "search-input",
    placeholder: adding
      ? ADDING_WORDS[adding].placeholder
      : DEFAULT_PLACEHOLDER,
    autoComplete: "off",
    spellCheck: false,
    role: "combobox",
    "aria-autocomplete": "list",
    "aria-expanded": isOpen,
    "aria-controls": listId,
    "aria-activedescendant":
      isOpen && list.activeIndex >= 0
        ? optionId(listId, list.activeIndex)
        : undefined,
  }) as const;

interface SearchBoxProps {
  readonly view: SearchView;
  readonly searcher: Searcher;
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly listRef: RefObject<HTMLUListElement | null>;
  readonly onFocus: () => void;
  readonly onEscape: (event: KeyboardEvent) => void;
}

export function SearchBox({
  view,
  searcher,
  inputRef,
  listRef,
  onFocus,
  onEscape,
}: SearchBoxProps) {
  const { query, isOpen, list } = view;
  return (
    <div
      className="search-box"
      // Catch Escape on its way in, so that it closes the suggestions from any
      // of their buttons too, and nothing else on the page hears it.
      onKeyDownCapture={(event) => {
        if (event.key === "Escape") onEscape(event);
      }}
    >
      <div className="search-input-wrap">
        <input
          {...inputProps(LIST_ID, view)}
          ref={inputRef}
          aria-label="Search location"
          value={query}
          onInput={({ currentTarget }) => searcher.type(currentTarget.value)}
          onFocus={onFocus}
          onKeyDown={(event) => handleKey(event, searcher)}
        />
        <button
          type="button"
          className="search-clear"
          aria-label="Clear search"
          hidden={!query}
          onClick={() => {
            searcher.startAgain();
            inputRef.current!.focus();
          }}
        >
          {"\u00d7"}
        </button>
      </div>
      <ul
        ref={listRef}
        id={LIST_ID}
        className="search-results"
        role="listbox"
        hidden={!isOpen}
      >
        <Suggestions listId={LIST_ID} list={list} searcher={searcher} />
      </ul>
      <Feedback message={view.feedback} />
    </div>
  );
}

export const Feedback = ({ message }: { readonly message: string | null }) => (
  <p
    className="search-feedback"
    role="status"
    aria-live="polite"
    hidden={!message}
  >
    {message}
  </p>
);

export function handleKey(event: KeyboardEvent, searcher: Searcher): void {
  // Leave the keys that pick a character, such as an accent, to the keyboard.
  if (event.nativeEvent.isComposing) return;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    const step = event.key === "ArrowDown" ? 1 : -1;
    if (searcher.moveHighlight(step)) event.preventDefault();
  } else if (event.key === "Enter" && searcher.submit()) {
    event.preventDefault();
  }
}

interface SuggestionsProps {
  readonly listId: string;
  readonly list: SearchList;
  readonly searcher: Searcher;
}

export function Suggestions({ listId, list, searcher }: SuggestionsProps) {
  const { places, activeIndex, adding, status, remote } = list;
  return (
    <>
      {places.map((place, index) => (
        <Suggestion
          key={`place:${place.id}`}
          id={optionId(listId, index)}
          place={place}
          isActive={index === activeIndex}
          adding={adding}
          searcher={searcher}
        />
      ))}
      {status && (
        <li key="status" className="search-status" role="status">
          {status}
        </li>
      )}
      {remote && (
        <li
          key="remote"
          className="search-result search-result--remote"
          role="option"
          aria-selected={false}
        >
          <button
            type="button"
            className="search-result__main search-remote-action"
            onClick={() => searcher.searchOnline()}
          >
            <span className="search-result__label">
              {`Search ${adding === "workplace" ? "all places" : "OpenStreetMap"} for "${remote.query}"`}
            </span>
            <span className="search-result__meta">
              Addresses, neighbourhoods &amp; landmarks
            </span>
          </button>
          {remote.isOnEnter && <EnterHint />}
        </li>
      )}
    </>
  );
}

const EnterHint = () => (
  <div className="search-result__actions search-result__enter">
    <span className="search-result__meta">Enter</span>
  </div>
);

interface SuggestionProps {
  readonly id: string;
  readonly place: SearchPlace;
  readonly isActive: boolean;
  readonly adding: AddedPlace | null;
  readonly searcher: Searcher;
}

function Suggestion({
  id,
  place,
  isActive,
  adding,
  searcher,
}: SuggestionProps) {
  const { label, subtitle } = place;
  const action = adding ? ADDING_WORDS[adding].action : "Check commute";
  return (
    <li
      id={id}
      data-place-id={place.id}
      className={classNames("search-result", isActive && "is-active")}
      role="option"
      aria-selected={isActive}
    >
      <button
        type="button"
        className="search-result__main"
        title={label}
        onClick={() => searcher.choose(place)}
      >
        <span className="search-result__label">{label}</span>
        <span className="search-result__meta">
          {action ? `${subtitle} \u00b7 ${action}` : subtitle}
        </span>
      </button>
      {isActive && <EnterHint />}
    </li>
  );
}
