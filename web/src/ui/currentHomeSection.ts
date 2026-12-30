import { parseHousingGbp, type CurrentHome } from "../state/currentHome";
import type { HomeView } from "./homeComparison";

/** Set, change or remove the home that every area is compared with. */
export class CurrentHomeSection {
  public readonly root = document.createElement("section");
  private readonly set: HTMLButtonElement;
  private readonly details: HTMLElement;
  private readonly name: HTMLElement;
  private readonly cost: HTMLInputElement;
  private readonly note: HTMLElement;
  private home: CurrentHome | null = null;

  constructor(start: () => void, change: (home: CurrentHome | null) => void) {
    this.root.className = "panel-section current-home";
    this.root.innerHTML = `
      <div class="panel-section__row"><h2 class="panel-section__title">Current Home</h2><button type="button" class="pin-drop-btn"></button></div>
      <div class="current-home__details" hidden>
        <div class="current-home__row"><strong></strong><button type="button" class="saved-searches-item__delete" aria-label="Remove current home">&times;</button></div>
        <label class="current-home__row"><span>Rent and council tax, \u00a3 a month</span><input type="text" inputmode="decimal" autocomplete="off" maxlength="10" placeholder="Typical" class="saved-searches-form__input"></label>
      </div>
      <p class="snap-caption"></p>`;
    const [set, remove] = this.root.querySelectorAll("button");
    this.set = set!;
    this.details = this.root.querySelector(".current-home__details")!;
    this.name = this.root.querySelector("strong")!;
    this.cost = this.root.querySelector("input")!;
    this.note = this.root.querySelector(".snap-caption")!;
    this.set.addEventListener("click", start);
    remove!.addEventListener("click", () => {
      change(null);
      this.set.focus();
    });
    this.cost.addEventListener("change", () => {
      const housingGbp = parseHousingGbp(this.cost.value);
      if (this.home && housingGbp !== undefined) {
        change({ ...this.home, housingGbp });
      }
      // Go back to the amount in use, so a rejected one never looks accepted.
      this.showCost();
    });
    this.cost.addEventListener("keydown", (event) => {
      if (event.key === "Enter") this.cost.blur();
    });
  }

  private showCost(): void {
    this.cost.value = this.home?.housingGbp?.toLocaleString("en-GB") ?? "";
  }

  public update({ home, homeDetails }: HomeView): void {
    this.details.hidden = !home;
    this.set.textContent = home ? "Change" : "Set home";
    this.name.textContent = home?.label ?? "";
    this.note.textContent = !home
      ? "See how each area compares with where you live now. Kept only in this browser."
      : `${
          homeDetails === "off-map"
            ? "The map has no station near here, so areas can't be compared with it. "
            : ""
        }Kept only in this browser, never in links or saved searches. Reset doesn't remove it.`;
    // Leave a half-typed amount alone when other settings refresh the panel.
    if (home === this.home) return;
    this.home = home;
    this.showCost();
  }

  public focusCost(): void {
    // A field inside a closed section cannot take focus.
    const fold = this.root.closest("details");
    if (fold) fold.open = true;
    this.cost.focus();
    this.cost.select();
    // On phones, focusing it while the sheet slides up leaves it out of view.
    this.cost.scrollIntoView?.({ block: "center" });
  }
}
