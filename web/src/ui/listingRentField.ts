import { RENT_RULE, parseListingRent } from "../state/listingRents";
import { explain } from "./figureInfo";

const NOTE =
  "Council tax is still typical. The walk and commute are for the area around the postcode, not the exact door.";
const DETAILS =
  "The listing's rent replaces the typical rent in this area's total, its difference from home and the comparison. It belongs to one home, so changing the bedrooms doesn't change it. Each area holds one rent, so a second listing here replaces the first.\n\nMap colours, Top areas, filters and exports keep using typical rents. The rent is kept only in this browser, never in links or saved searches.";

/** Enter a listing's rent for the open area, or go back to the typical one. */
export class ListingRentField {
  public readonly root = document.createElement("div");
  private readonly add: HTMLButtonElement;
  private readonly row: HTMLElement;
  private readonly input: HTMLInputElement;
  private readonly note: HTMLElement;
  private h3Index = "";
  private gbp: number | undefined;

  constructor(change: (gbp: number | null) => void) {
    this.root.className = "listing-rent";
    this.root.innerHTML = `
      <button type="button" class="home-link">Add a listing's rent</button>
      <div class="listing-rent__row" hidden><span class="listing-rent__label"><label for="listing-rent">Listing's rent, \u00a3 a month</label></span><input id="listing-rent" type="text" inputmode="decimal" autocomplete="off" maxlength="12" aria-describedby="listing-rent-note" class="saved-searches-form__input"><button type="button" class="home-link">Use typical</button></div>
      <p id="listing-rent-note" class="snap-caption" role="status" hidden></p>`;
    const [add, useTypical] = this.root.querySelectorAll("button");
    this.add = add!;
    this.row = this.root.querySelector(".listing-rent__row")!;
    this.input = this.root.querySelector("input")!;
    this.note = this.root.querySelector(".snap-caption")!;
    explain(this.row.querySelector("span")!, DETAILS, "the listing's rent");
    this.add.addEventListener("click", () => {
      this.show(true);
      this.input.focus();
    });
    useTypical!.addEventListener("click", () => {
      if (this.gbp !== undefined) change(null);
      this.show(false);
      this.add.focus();
    });
    this.input.addEventListener("change", () => {
      const gbp = parseListingRent(this.input.value);
      if (gbp === undefined) {
        // Keep what was typed so it can be corrected, and say what counts.
        this.input.setAttribute("aria-invalid", "true");
        this.note.textContent = `${RENT_RULE} Still using ${this.gbp === undefined ? "the typical rent" : `\u00a3${this.format()}`}.`;
        return;
      }
      if (gbp !== (this.gbp ?? null)) change(gbp);
      this.show(gbp !== null);
    });
    this.input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") this.input.blur();
    });
  }

  private format(): string {
    return this.gbp?.toLocaleString("en-GB") ?? "";
  }

  private show(open: boolean): void {
    this.add.hidden = open;
    this.row.hidden = this.note.hidden = !open;
    this.input.value = this.format();
    this.input.removeAttribute("aria-invalid");
    this.note.textContent = NOTE;
  }

  /** Show an area's rent, leaving a half-typed one alone if nothing changed. */
  public update(h3Index: string, gbp: number | undefined): void {
    if (h3Index === this.h3Index && gbp === this.gbp) return;
    this.h3Index = h3Index;
    this.gbp = gbp;
    this.show(gbp !== undefined);
  }
}
