import {
  MAX_QUICK_TRIP_NAME_LENGTH,
  MAX_QUICK_TRIP_PLACES,
  cleanQuickTripName,
} from "../state/appState";
import type { PinInput } from "../worker/types";
import { openFoldsAround } from "./fold";

/** Keep the fields mounted so committing a rename on blur preserves clicks. */
export class QuickTripsSection {
  public readonly root = document.createElement("section");
  private readonly add = document.createElement("button");
  private readonly inputs: HTMLInputElement[] = [];
  private places: readonly PinInput[] = [];

  constructor(start: () => void, change: (places: readonly PinInput[]) => void) {
    this.root.className = "panel-section quick-trips";
    this.root.innerHTML = `
      <div class="panel-section__row"><h4 class="panel-section__title">Quick Trips</h4></div>
      <p class="snap-caption">Each area's details say which day and time these are for. The page link includes these places and their names.</p>`;
    this.add.type = "button";
    this.add.className = "pin-drop-btn";
    this.add.textContent = "Add a place";
    this.add.addEventListener("click", start);
    this.root.firstElementChild!.append(this.add);

    for (let i = 0; i < MAX_QUICK_TRIP_PLACES; i++) {
      const row = document.createElement("div");
      row.className = "quick-trips__row";
      row.hidden = true;
      row.innerHTML = `<input type="text" class="saved-searches-form__input" autocomplete="off">
        <button type="button" class="saved-searches-item__delete">&times;</button>`;
      const input = row.querySelector("input")!;
      input.maxLength = MAX_QUICK_TRIP_NAME_LENGTH;
      input.setAttribute("aria-label", `Name of quick trip ${i + 1}`);
      input.addEventListener("change", () => {
        const current = this.places[i]!;
        const label = cleanQuickTripName(input.value) || current.label;
        input.value = label;
        if (label !== current.label) {
          const next = [...this.places];
          next[i] = { ...current, label };
          change(next);
        }
      });
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") input.blur();
      });
      row.querySelector("button")!.addEventListener("click", () => {
        change(this.places.filter((_, index) => i !== index));
        this.add.focus();
      });
      this.inputs.push(input);
      this.root.lastElementChild!.before(row);
    }
  }

  public update(places: readonly PinInput[]): void {
    if (places === this.places) return;
    this.places = places;
    this.inputs.forEach((input, index) => {
      const row = input.parentElement!;
      row.hidden = !places[index];
      input.value = places[index]?.label ?? "";
      row.querySelector("button")!
        .setAttribute("aria-label", `Remove ${input.value}`);
    });
    this.add.disabled = places.length >= MAX_QUICK_TRIP_PLACES;
    this.add.title = this.add.disabled
      ? "Remove a place to add another"
      : "Add up to 3 places to see travel times from any area";
  }

  public focusLastName(): void {
    openFoldsAround(this.root);
    const input = this.inputs[this.places.length - 1];
    input?.select();
    input?.scrollIntoView?.({ block: "center" });
  }
}
