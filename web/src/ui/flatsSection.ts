import { getHomeHex } from "../state/currentHome";
import {
  MAX_COMPARED_FLATS,
  MAX_FLATS,
  type Flat,
  type FlatStore,
} from "../state/flats";
import { downloadTextFile } from "./exportData";
import { formatMonthlyGbp } from "./monthlyCost";

export const FLATS_FULL = `${MAX_FLATS} flats are saved, which is the most the map keeps. Remove one to add another.`;

export interface FlatsSectionHandlers {
  readonly onAdd: () => void;
  readonly onEdit: (flat: Flat) => void;
  readonly onCompare: (flat: Flat, compared: boolean) => void;
  readonly onLoad: (text: string) => string;
}

/** Name a flat and its rent on a button that opens it. */
function flatButton(flat: Flat, onEdit: (flat: Flat) => void): HTMLElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "home-link";
  button.textContent = `${flat.name}, ${formatMonthlyGbp(flat.rentGbp)}`;
  button.title = "Edit this flat";
  button.addEventListener("click", () => onEdit(flat));
  return button;
}

/** List every saved flat, choose which to compare, and keep a copy in a file. */
export class FlatsSection {
  public readonly root = document.createElement("section");
  private readonly add: HTMLButtonElement;
  private readonly list: HTMLElement;
  private readonly note: HTMLElement;
  private readonly toFile: HTMLButtonElement;
  private store: FlatStore | undefined;
  private shown: readonly Flat[] | undefined;

  constructor(private readonly handlers: FlatsSectionHandlers) {
    this.root.className = "panel-section flats-section";
    this.root.innerHTML = `
      <div class="panel-section__row"><h2 class="panel-section__title">Flats</h2><button type="button" class="pin-drop-btn">Add a flat</button></div>
      <ul hidden></ul>
      <p class="snap-caption" role="status"></p>
      <div class="panel-section__row snap-caption"><button type="button" class="home-link">Save to a file</button><button type="button" class="home-link">Load from a file</button><input type="file" accept=".json,application/json" aria-label="File of saved flats" hidden></div>`;
    const [add, toFile, fromFile] = this.root.querySelectorAll("button");
    this.add = add!;
    this.toFile = toFile!;
    this.list = this.root.querySelector("ul")!;
    this.note = this.root.querySelector('[role="status"]')!;
    const file = this.root.querySelector("input")!;
    this.add.addEventListener("click", () => handlers.onAdd());
    this.toFile.addEventListener("click", () => {
      const date = new Date().toISOString().slice(0, 10);
      const name = `london-commute-map-flats-${date}.json`;
      downloadTextFile(this.store!.toFile(), name, "application/json");
    });
    fromFile!.addEventListener("click", () => file.click());
    file.addEventListener("change", async () => {
      const text = await file.files?.[0]?.text().catch(() => "");
      // Let the same file be chosen again.
      file.value = "";
      if (text !== undefined) this.note.textContent = handlers.onLoad(text);
    });
  }

  public update(store: FlatStore): void {
    this.store = store;
    const { flats, saved, full } = store;
    if (flats === this.shown) return;
    this.shown = flats;
    const focused = document.activeElement?.id;
    this.list.replaceChildren(
      ...flats.map((flat) => {
        const row = document.createElement("li");
        const tick = document.createElement("input");
        tick.type = "checkbox";
        tick.id = `compare-${flat.id}`;
        tick.checked = flat.compared;
        tick.setAttribute("aria-label", `Compare ${flat.name}`);
        tick.addEventListener("change", () =>
          this.handlers.onCompare(flat, tick.checked),
        );
        const edit = flatButton(flat, this.handlers.onEdit);
        edit.id = `edit-${flat.id}`;
        row.append(tick, edit);
        return row;
      }),
    );
    this.list.hidden = this.toFile.hidden = flats.length === 0;
    this.add.disabled = full;
    this.add.title = full ? FLATS_FULL : "Search for a flat's postcode";
    this.note.textContent = !saved
      ? "Your browser couldn't store your latest change, so save your flats to a file before you close the page."
      : flats.length === 0
        ? "Save flats you find and compare their rent, commute and total cost."
        : `Tick up to ${MAX_COMPARED_FLATS} to compare. Kept only in this browser, never in links, so save a copy to a file now and then.`;
    // Drawing the list again drops the focus of what was just pressed.
    if (focused) {
      document.getElementById(focused)?.focus({ preventScroll: true });
    }
  }
}

/** Save a flat in the open area, or edit those already saved there. */
export class FlatsHere {
  public readonly root = document.createElement("div");
  private readonly add = document.createElement("button");
  private h3Index = "";
  private flats: readonly Flat[] = [];

  constructor(
    onAdd: (h3Index: string) => void,
    private readonly onEdit: (flat: Flat) => void,
  ) {
    this.root.className = "flats-here";
    this.add.type = "button";
    this.add.className = "home-link";
    this.add.textContent = "Save a flat here";
    this.add.addEventListener("click", () => onAdd(this.h3Index));
    this.root.append(this.add);
  }

  /** Show an area's flats, leaving them alone if nothing changed. */
  public update({ flats, full }: FlatStore, h3Index = this.h3Index): void {
    if (h3Index === this.h3Index && flats === this.flats) return;
    this.h3Index = h3Index;
    this.flats = flats;
    this.add.disabled = full;
    this.add.title = full ? FLATS_FULL : "";
    // Leave the first button where it is, so that it keeps the focus.
    while (this.add.nextSibling) this.add.nextSibling.remove();
    const here = flats.filter((flat) => getHomeHex(flat) === h3Index);
    this.root.append(...here.map((flat) => flatButton(flat, this.onEdit)));
  }
}
