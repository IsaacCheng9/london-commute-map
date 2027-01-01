/** Draw the search box and the suggestions under it. */
import type { KeyboardEvent, RefObject } from "react";
import { classNames } from "../classNames";
import type { AddedPlace, SearchPlace } from "./places";
import type { Searcher, SearchList, SearchView } from "./searcher";

const LIST_ID = "location-search-results";
const optionId = (index: number): string => `search-option-${index}`;

const DEFAULT_PLACEHOLDER = "Search station, postcode, or place...";

/** Ask for each kind of place, and say what choosing one does. */
const ADDING_WORDS: Readonly<
  Record<AddedPlace, { readonly placeholder: string; readonly action: string }>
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
  workplace: {
    placeholder: "Station, postcode or place",
    action: "Set as workplace",
  },
};

/** Whether this is the opening screen's button that also submits the search. */
export const isShowMapButton = (target: EventTarget | null): boolean =>
  target instanceof Element && target.closest(".welcome-guide__open") !== null;

interface SearchBoxProps {
  readonly view: SearchView;
  readonly searcher: Searcher;
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly listRef: RefObject<HTMLUListElement | null>;
  readonly onFocus: () => void;
  readonly onEscape: (event: KeyboardEvent) => void;
}

export function SearchBox({
  view: { query, adding, feedback, isOpen, list },
  searcher,
  inputRef,
  listRef,
  onFocus,
  onEscape,
}: SearchBoxProps) {
  return (
    <div
      className="search-box"
      // Catch Escape on its way in, so that it closes the suggestions from any
      // of their buttons too, and nothing else on the page hears it.
      onKeyDownCapture={(event) => {
        if (event.key === "Escape") onEscape(event);
      }}
      onBlur={({ currentTarget, relatedTarget }) => {
        if (
          relatedTarget &&
          !currentTarget.contains(relatedTarget) &&
          !isShowMapButton(relatedTarget)
        ) {
          searcher.leave();
        }
      }}
    >
      <div className="search-input-wrap">
        <input
          ref={inputRef}
          type="text"
          enterKeyHint="search"
          className="search-input"
          placeholder={
            adding ? ADDING_WORDS[adding].placeholder : DEFAULT_PLACEHOLDER
          }
          autoComplete="off"
          spellCheck={false}
          aria-label="Search location"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={isOpen}
          aria-controls={LIST_ID}
          aria-activedescendant={
            isOpen && list.activeIndex >= 0
              ? optionId(list.activeIndex)
              : undefined
          }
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
        <Suggestions list={list} searcher={searcher} />
      </ul>
      <p
        className="search-feedback"
        role="status"
        aria-live="polite"
        hidden={!feedback}
      >
        {feedback}
      </p>
    </div>
  );
}

function handleKey(event: KeyboardEvent, searcher: Searcher): void {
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
  readonly list: SearchList;
  readonly searcher: Searcher;
}

function Suggestions({ list, searcher }: SuggestionsProps) {
  const { places, activeIndex, adding, status, remote } = list;
  return (
    <>
      {places.map((place, index) => (
        <Suggestion
          key={`place:${place.id}`}
          id={optionId(index)}
          place={place}
          isActive={index === activeIndex}
          list={list}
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

interface SuggestionProps extends SuggestionsProps {
  readonly id: string;
  readonly place: SearchPlace;
  readonly isActive: boolean;
}

function Suggestion({
  id,
  place,
  isActive,
  list: { adding, coupleMode },
  searcher,
}: SuggestionProps) {
  const { label } = place;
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
        title={adding ? `${action}: ${label}` : `${action} from ${label}`}
        onClick={() => searcher.choose(place)}
      >
        <span className="search-result__label">{label}</span>
        <span className="search-result__meta">
          {`${place.subtitle} \u00b7 ${action}`}
        </span>
      </button>
      {adding && isActive && <EnterHint />}
      {!adding && (
        <div className="search-result__actions">
          {(coupleMode ? (["A", "B"] as const) : (["A"] as const)).map(
            (slot) => (
              <button
                key={slot}
                type="button"
                className={classNames(
                  "search-result__action",
                  slot === "B" && "search-result__action--b",
                )}
                title={
                  coupleMode
                    ? `Set ${label} as Workplace ${slot}`
                    : `Set ${label} as your workplace`
                }
                onClick={() => searcher.chooseWorkplace(slot, place)}
              >
                {coupleMode ? `Office ${slot}` : "Set workplace"}
              </button>
            ),
          )}
        </div>
      )}
    </li>
  );
}
