import { RENT_RULE, parseListingRent } from "../state/listingRents";
import { explain } from "./figureInfo";
import { formatMonthlyGbp } from "./monthlyCost";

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
  /** Whether the user left the field with a press that isn't over yet. */
  private waiting = false;

  constructor(private readonly change: (gbp: number | null) => void) {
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
      if (this.gbp !== undefined) this.change(null);
      this.show(false);
      this.add.focus();
    });
    this.input.addEventListener("blur", () => {
      // Chrome also fires this, and "change", when the panel hides. Wait then,
      // or when only the window lost focus, as the rent can be half typed.
      const typing = document.activeElement === this.input;
      const shown = this.input.isConnected && !this.input.closest("[hidden]");
      if (!shown || typing) return;
      this.waiting = true;
      if (!pressing) this.settle();
    });
    // A new total can move what is being pressed, so let its click land first.
    // Menus can swallow the release, so opening one by right-click, or choosing
    // from one, counts as a release.
    let pressing = false;
    window.addEventListener("mousedown", () => (pressing = true), true);
    for (const type of ["mouseup", "dragend", "contextmenu", "change"]) {
      const release = ({ target }: Event) => {
        // The press itself makes this field report its own change.
        if (target === this.input && type === "change") return;
        pressing = false;
        if (this.waiting) setTimeout(() => this.settle());
      };
      window.addEventListener(type, release, true);
    }
    this.input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") this.input.blur();
      if (event.key !== "Escape") return;
      const saved = this.gbp !== undefined;
      // With nothing to undo, let Escape close the panel as usual.
      if (saved && parseListingRent(this.input.value) === this.gbp) return;
      event.stopPropagation();
      this.show(saved);
      if (!saved) this.add.focus();
    });
  }

  private settle(): void {
    if (!this.waiting) return;
    this.waiting = false;
    this.commit();
  }

  /** Use the typed rent, or say why it can't be used. */
  private commit(): void {
    const gbp = parseListingRent(this.input.value);
    if (gbp === undefined) {
      // Keep what was typed so it can be corrected, and say what counts.
      this.input.setAttribute("aria-invalid", "true");
      this.note.textContent = `${RENT_RULE} Still using ${this.format() || "the typical rent"}.`;
    } else if (gbp === (this.gbp ?? null)) {
      this.show(true);
    } else {
      this.change(gbp);
    }
  }

  /** Leave the field as if the user had moved on, dropping a refused rent. */
  public leave(): void {
    this.input.blur();
    this.settle();
    this.show(this.gbp !== undefined);
  }

  private format(): string {
    return this.gbp === undefined
      ? ""
      : formatMonthlyGbp(this.gbp).replace("/mo", "");
  }

  private show(open: boolean): void {
    this.waiting = false;
    this.add.hidden = open;
    this.row.hidden = this.note.hidden = !open;
    this.input.value = this.format().replace("\u00a3", "");
    this.input.removeAttribute("aria-invalid");
    this.note.textContent = NOTE;
  }

  /** Show an area's rent, leaving a half-typed one alone if nothing changed. */
  public update(h3Index: string, gbp: number | undefined): void {
    if (h3Index === this.h3Index && gbp === this.gbp) return;
    // Save a rent for the area it was typed for before moving to the next.
    if (h3Index !== this.h3Index) this.settle();
    this.h3Index = h3Index;
    this.gbp = gbp;
    this.show(gbp !== undefined);
  }
}
