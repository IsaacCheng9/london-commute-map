/** Name up to three places to see travel times to from any area. */
import { useRef } from "react";
import {
  MAX_QUICK_TRIP_NAME_LENGTH,
  MAX_QUICK_TRIP_PLACES,
  cleanQuickTripName,
} from "../../state/appState";
import { openFoldsAround } from "../fold";
import { TypedBox } from "./fields";
import type { FilterProps } from "./view";

export function QuickTrips({ state, handlers }: FilterProps) {
  const places = state.quickTripPlaces;
  const isFull = places.length >= MAX_QUICK_TRIP_PLACES;
  const addRef = useRef<HTMLButtonElement>(null);
  return (
    <section className="panel-section quick-trips">
      <div className="panel-section__row">
        <h4 className="panel-section__title">Quick Trips</h4>
        <button
          ref={addRef}
          type="button"
          className="pin-drop-btn"
          disabled={isFull}
          title={
            isFull
              ? "Remove a place to add another"
              : "Add up to 3 places to see travel times from any area"
          }
          onClick={() => handlers.onStartAddPlace?.()}
        >
          Add a place
        </button>
      </div>
      {places.map((place, index) => (
        // Places have no IDs. Keeping each row's fields also means that a new
        // name taken on leaving its box doesn't lose the click that left it.
        <div key={index} className="quick-trips__row">
          <TypedBox
            text={place.label}
            maxLength={MAX_QUICK_TRIP_NAME_LENGTH}
            aria-label={`Name of quick trip ${index + 1}`}
            onTyped={(typed) => {
              const label = cleanQuickTripName(typed) || place.label;
              if (label === place.label) return;
              handlers.onQuickTripsChange?.(
                places.map((old) => (old === place ? { ...old, label } : old)),
              );
            }}
          />
          <button
            type="button"
            className="saved-searches-item__delete"
            aria-label={`Remove ${place.label}`}
            onClick={() => {
              handlers.onQuickTripsChange?.(
                places.filter((old) => old !== place),
              );
              addRef.current!.focus();
            }}
          >
            {"\u00d7"}
          </button>
        </div>
      ))}
      <p className="snap-caption">
        {"Each area's details say which day and time these are for. Kept only in this browser, never in links or saved searches. Reset doesn't remove them."}
      </p>
    </section>
  );
}

/** Move to the name of the place that was just added. */
export function focusLastTrip(panel: HTMLElement): void {
  const input = [
    ...panel.querySelectorAll<HTMLInputElement>(".quick-trips__row input"),
  ].at(-1)!;
  openFoldsAround(input);
  input.select();
  input.scrollIntoView?.({ block: "center" });
}
