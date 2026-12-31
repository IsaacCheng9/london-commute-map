import { COUNCIL_TAX_BANDS, parseCouncilTaxBand } from "../state/councilTax";
import {
  LINK_RULE,
  MAX_FLAT_NAME_LENGTH,
  MAX_FLAT_NOTES_LENGTH,
  RENT_RULE,
  SIZE_RULE,
  cleanFlatName,
  cleanFlatNotes,
  parseLink,
  parseRent,
  parseSize,
  type Flat,
  type SizeUnit,
} from "../state/flats";

export interface FlatDialogHandlers {
  /** Store what changed since opening, or return false if refused. */
  readonly onSave: (flat: Flat, opened: Partial<Flat>) => boolean;
  /** Show it, once the focus is back where it was. */
  readonly onSaved: (flat: Flat) => void;
  readonly onRemove: (flat: Flat) => void;
  /** Look for another place for a flat that was just saved. */
  readonly onMove: (flat: Flat) => void;
  readonly onClose: () => void;
}

/**
 * Enter or edit one flat. This sits outside the panels, so nothing they redraw
 * can interrupt typing.
 */
export class FlatDialog {
  private readonly dialog = document.createElement("dialog");
  private readonly form: HTMLFormElement;
  private flat: Omit<Flat, "rentGbp"> | undefined;
  /** The flat before any changes, which another tab may have made too. */
  private opened: Partial<Flat> = {};

  constructor(private readonly handlers: FlatDialogHandlers) {
    this.dialog.className = "flat-dialog";
    this.dialog.setAttribute("aria-labelledby", "flat-dialog-title");
    this.dialog.innerHTML = `
      <form autocomplete="off">
        <h2 id="flat-dialog-title"></h2>
        <label>Rent, \u00a3 a month<input name="rent" type="text" inputmode="decimal" maxlength="12" required autofocus></label>
        <label>Bedrooms<select name="bedrooms" required><option value="">Choose</option><option value="0">Studio</option><option>1</option><option>2</option><option>3</option><option value="4">4 or more</option></select></label>
        <label class="flat-dialog__wide">Name<input name="name" type="text" maxlength="${MAX_FLAT_NAME_LENGTH}" required></label>
        <label class="flat-dialog__wide">Link to the listing (optional)<input name="link" type="text" inputmode="url" maxlength="2000"></label>
        <label>Size (optional)<input name="size" type="text" inputmode="decimal" maxlength="8"></label>
        <label>Size in<select name="unit"><option value="sqm">Square metres</option><option value="sqft">Square feet</option></select></label>
        <label>Council tax band<select name="band"><option value="">Not set</option>${COUNCIL_TAX_BANDS.map((band) => `<option>${band}</option>`).join("")}</select></label>
        <a class="home-link" href="https://www.gov.uk/council-tax-bands" target="_blank" rel="noopener noreferrer">Look it up on GOV.UK</a>
        <label class="flat-dialog__wide">Notes (optional)<textarea name="notes" rows="3" maxlength="${MAX_FLAT_NOTES_LENGTH}"></textarea></label>
        <p class="flat-dialog__wide" role="status"></p>
        <div class="flat-dialog__wide flat-dialog__buttons">
          <button class="flat-dialog__save">Save</button>
          <button type="button" class="home-link" data-action="cancel">Cancel</button>
          <button value="move" class="home-link">Save and change place</button>
          <button type="button" class="home-link" data-action="remove">Remove</button>
        </div>
      </form>`;
    this.form = this.dialog.querySelector("form")!;
    this.form.addEventListener("input", () => this.check());
    this.form.addEventListener("submit", (event) => {
      event.preventDefault();
      this.save((event.submitter as HTMLButtonElement | null)?.value === "move");
    });
    this.form.addEventListener("click", ({ target }) => {
      const action = (target as HTMLElement).dataset.action;
      if (action === "cancel") this.dialog.close();
      if (action !== "remove") return;
      const flat = this.flat as Flat;
      if (window.confirm(`Remove ${flat.name} and everything saved with it?`)) {
        this.dialog.close();
        this.handlers.onRemove(flat);
      }
    });
    this.dialog.addEventListener("close", () => {
      window.removeEventListener("keydown", this.onKeyDown, true);
      this.handlers.onClose();
    });
    document.body.append(this.dialog);
  }

  /** Open a saved flat, perhaps to move it, or one that still needs its rent. */
  public open(
    opened: Omit<Flat, "rentGbp"> & { readonly rentGbp?: number },
    place?: Pick<Flat, "lat" | "lng">,
  ): void {
    if (this.dialog.open) return;
    const flat = { ...opened, ...place };
    this.opened = opened;
    this.flat = flat;
    const saved = flat.rentGbp !== undefined;
    this.dialog.querySelector("h2")!.textContent = saved
      ? "Edit flat"
      : "Save a flat";
    this.showStatus(
      "Kept only in this browser. The map never opens the listing's page.",
    );
    for (const selector of ['[value="move"]', '[data-action="remove"]']) {
      this.form.querySelector<HTMLElement>(selector)!.hidden = !saved;
    }
    const values = {
      rent: flat.rentGbp?.toLocaleString("en-GB"),
      bedrooms: flat.bedrooms,
      name: flat.name,
      link: flat.link,
      size: flat.size,
      unit: flat.sizeUnit,
      band: flat.councilTaxBand,
      notes: flat.notes,
    };
    for (const [name, value] of Object.entries(values)) {
      this.field(name).value = String(value ?? "");
    }
    this.check();
    window.addEventListener("keydown", this.onKeyDown, true);
    this.dialog.showModal();
    this.field("rent").select();
  }

  private showStatus(text: string): void {
    this.form.querySelector('[role="status"]')!.textContent = text;
  }

  private field(name: string): HTMLInputElement {
    return this.form.elements.namedItem(name) as HTMLInputElement;
  }

  private read() {
    const text = (name: string) => this.field(name).value;
    const sizeUnit = text("unit") as SizeUnit;
    return {
      rentGbp: parseRent(text("rent")),
      bedrooms: Number(text("bedrooms")),
      name: cleanFlatName(text("name")),
      link: parseLink(text("link")),
      size: parseSize(text("size"), sizeUnit),
      sizeUnit,
      councilTaxBand: parseCouncilTaxBand(text("band")),
      notes: cleanFlatNotes(text("notes")),
    };
  }

  /** Let the browser point at the first field it can't accept, and say why. */
  private check() {
    const values = this.read();
    const refuse = (name: string, refused: boolean, rule: string) =>
      this.field(name).setCustomValidity(refused ? rule : "");
    refuse("rent", !values.rentGbp, RENT_RULE);
    refuse("name", !values.name, "Enter a name.");
    refuse("link", values.link === undefined, LINK_RULE);
    refuse("size", values.size === undefined, SIZE_RULE);
    return values;
  }

  private save(move: boolean): void {
    const flat = { ...this.flat!, ...this.check() } as Flat;
    const stored = this.handlers.onSave(flat, this.opened);
    // Count what was typed as a change again if this has to be saved twice.
    this.opened = Object.fromEntries(
      Object.entries(this.opened).filter(
        ([key, value]) => flat[key as keyof Flat] === value,
      ),
    );
    if (stored) this.dialog.close();
    this.handlers.onSaved(flat);
    if (!stored) {
      // Stay open, as this is the only chance to say so where it is seen.
      this.showStatus(
        "Your browser couldn't store this, so it will be lost when you close the page. To keep it, choose Save to a file in More options, under Home, flats and quick trips.",
      );
      return;
    }
    if (move) this.handlers.onMove(flat);
  }

  // Capture Escape first so the panels behind do not close as well.
  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Escape" || event.isComposing) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    this.dialog.close();
  };
}
