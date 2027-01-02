/** Draw the box that names a workplace, and that changes it when typed over. */
import { useEffect, useRef } from "react";
import { hubToPinInput, OFFICE_HUBS, type PinInput } from "../../worker/types";
import { classNames } from "../classNames";
import { formatHubLinesTitle, getHubLines } from "./hubLines";
import "./hubLines.css";
import { Feedback, handleKey, inputProps, Suggestions } from "./searchBox";
import type { WorkplaceSearch, WorkplaceSlot } from "./workplaceSearch";

const isTouch = (): boolean => window.matchMedia("(pointer: coarse)").matches;

/** Whether this is the opening screen's button that also submits the search. */
const isShowMapButton = (target: EventTarget | null): boolean =>
  target instanceof Element && target.closest(".welcome-guide__open") !== null;

interface WorkplaceFieldProps {
  readonly slot: WorkplaceSlot;
  readonly search: WorkplaceSearch;
  /** The workplace in use, or null if there is none. */
  readonly pin: PinInput | null;
  /** Leave out the letter, as there is no other workplace to tell apart. */
  readonly isOnly?: boolean;
  /** Show the office areas while the box is closed too. */
  readonly showsHubs?: boolean;
  /** Keep what was typed on moving elsewhere. */
  readonly keepsText?: boolean;
  readonly isPicking?: boolean;
  /** Choose a point on the map instead. */
  readonly onPick?: () => void;
  readonly onRemove?: () => void;
}

export function WorkplaceField({
  slot,
  search,
  pin,
  isOnly,
  showsHubs,
  keepsText,
  isPicking,
  onPick,
  onRemove,
}: WorkplaceFieldProps) {
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const { searcher, isOpen, isTyped } = search;
  const { view } = searcher;
  const listId = `workplace-${slot}-results`;
  const canClear = isTyped && view.query !== "";

  function open(): void {
    if (isOpen) return;
    search.open();
    // Let typing replace the name.
    input.current!.select();
  }

  /** Do something that may take this box away, and keep the keyboard nearby. */
  function mayGo(action: () => void): void {
    const parent = root.current!.parentElement!;
    action();
    if (!root.current) parent.querySelector<HTMLElement>(".work-add")?.focus();
  }

  // Scroll to what opens below the box, as a short window can cut it off.
  const { length } = view.list.places;
  useEffect(() => {
    if (!isOpen || isTouch()) return;
    root.current!
      .querySelector(".search-results:not([hidden]), .work-field__choices")
      ?.scrollIntoView?.({ block: "nearest" });
  }, [isOpen, view.isOpen, length]);

  useEffect(() => {
    if (!isOpen) return;
    // Fit the list above a phone's keyboard.
    if (isTouch()) root.current!.scrollIntoView({ block: "start" });
    const onPointerDown = ({ target }: PointerEvent): void => {
      // A double-click on that button must not undo what its first click did.
      if (isShowMapButton(target)) return;
      if (!root.current!.contains(target as Node)) search.leave(keepsText);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [isOpen, search, keepsText]);

  return (
    <div
      ref={root}
      className={classNames(
        "search-box work-field",
        slot === "B" && "work-field--b",
      )}
      // Catch Escape on its way in, so that nothing else on the page hears it.
      onKeyDownCapture={(event) => {
        if (event.key !== "Escape" || !isOpen) return;
        event.preventDefault();
        event.stopPropagation();
        input.current!.focus();
        mayGo(() => search.leave());
      }}
      onBlur={({ currentTarget, relatedTarget }) => {
        // The suggestions cover the office areas, so close them there too.
        const isLeaving =
          !(
            currentTarget.contains(relatedTarget) ||
            isShowMapButton(relatedTarget)
          ) ||
          (view.isOpen && relatedTarget?.closest(".hub-grid"));
        if (isOpen && relatedTarget && isLeaving) search.leave(keepsText);
      }}
      onClick={() => {
        // Don't leave a keyboard nowhere when the button it was on goes.
        if (document.activeElement === document.body && !isTouch()) {
          input.current?.focus();
        }
      }}
    >
      <div className="search-input-wrap typed-box">
        {!isOnly && (
          <span className="work-field__badge" aria-hidden="true">
            {slot}
          </span>
        )}
        <input
          {...inputProps(listId, view)}
          ref={input}
          aria-label={`Workplace ${slot}`}
          aria-description={
            showsHubs ? undefined : "Press Down for office areas"
          }
          value={isTyped ? view.query : (pin?.label ?? "")}
          onInput={({ currentTarget }) => search.type(currentTarget.value)}
          onClick={open}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") open();
            handleKey(event, searcher);
          }}
        />
        {(canClear || onRemove) && (
          <button
            type="button"
            className="search-clear"
            aria-label={canClear ? "Clear search" : `Remove Workplace ${slot}`}
            onClick={() => {
              if (canClear) {
                search.type("");
                input.current!.focus();
              } else {
                mayGo(() => {
                  search.leave();
                  onRemove!();
                });
              }
            }}
          >
            {"\u00d7"}
          </button>
        )}
      </div>
      <Feedback message={view.feedback} />
      <ul
        id={listId}
        className="search-results"
        role="listbox"
        hidden={!view.isOpen}
        // Leave a suggestion's button before it goes, or the browser may move
        // the keyboard out of this box. Touch screens would open theirs.
        onClickCapture={() => {
          if (!isTouch()) input.current!.focus();
        }}
      >
        <Suggestions listId={listId} list={view.list} searcher={searcher} />
      </ul>
      {(showsHubs || (isOpen && !search.text)) && (
        <div className="work-field__choices">
          <div className="hub-grid">
            {OFFICE_HUBS.map((hub) => {
              const lines = getHubLines(hub.id);
              return (
                <button
                  key={hub.id}
                  type="button"
                  className={classNames(
                    "hub-chip",
                    lines.length > 0 && "hub-chip--with-lines",
                    pin?.hubId === hub.id && "is-active",
                  )}
                  title={formatHubLinesTitle(hub.name, lines)}
                  onClick={() => search.choose(hubToPinInput(hub))}
                >
                  {lines.length > 0 && (
                    <span className="hub-chip__dots" aria-hidden="true">
                      {lines.map((entry) => (
                        <span
                          key={entry.tagClass}
                          className="hub-chip__dot"
                          aria-hidden="true"
                          data-line={entry.name}
                          style={{ backgroundColor: entry.colour }}
                        />
                      ))}
                    </span>
                  )}
                  <span className="hub-chip__label">{hub.shortName}</span>
                </button>
              );
            })}
          </div>
          {onPick && (
            <button
              type="button"
              className="home-link"
              onClick={() => {
                search.leave();
                onPick();
              }}
            >
              {isPicking ? "Cancel map pick" : "Pick on map"}
            </button>
          )}
        </div>
      )}
      {/* Say what was chosen, as the box may not have the focus. */}
      <span className="sr-only" role="status">
        {pin?.label}
      </span>
    </div>
  );
}
