// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFlat, type Flat } from "../src/state/flats";
import { openFlatDialog } from "../src/ui/flatDialog";

const dialog = () => document.querySelector<HTMLDialogElement>(".flat-dialog");
const rent = () => dialog()!.querySelector<HTMLInputElement>("[name=rent]")!;
const press = (name: string) =>
  [...dialog()!.querySelectorAll("button")]
    .find(({ textContent }) => textContent === name)!
    .click();
const saved: Flat = {
  ...createFlat({ lat: 51.5, lng: -0.1, label: "Mine" }, 1),
  rentGbp: 1650,
};

let events: string[];
let isStored: boolean;
let unchanged: Partial<Flat>;
let sent: Flat;
/** Note what happened, and whether the form was closed by then. */
const note = (event: string) =>
  events.push(`${event} ${dialog()?.open ? "open" : "closed"}`);
const open = (flat: Parameters<typeof openFlatDialog>[0] = saved) =>
  openFlatDialog(flat, undefined, {
    onSave: (flat, opened) => {
      note("save");
      sent = flat;
      unchanged = opened;
      return isStored;
    },
    onSaved: () => note("saved"),
    onRemove: () => note("remove"),
    onMove: () => note("move"),
    onClose: () => note("close"),
  });

beforeEach(() => {
  events = [];
  isStored = true;
  // Focus what the browser would, as jsdom leaves out the modal methods.
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true;
      this.querySelector<HTMLElement>("[autofocus]")?.focus();
    },
    close(this: HTMLDialogElement) {
      this.open = false;
      this.dispatchEvent(new Event("close"));
    },
  });
});

afterEach(() => {
  dialog()?.close();
  vi.restoreAllMocks();
});

describe("flat form", () => {
  it("opens with the rent selected, ready to type over", () => {
    open();
    expect(document.activeElement).toBe(rent());
    expect([rent().selectionStart, rent().selectionEnd]).toEqual([0, 5]);
  });

  it("shows a flat's notes, with the cursor ready to add to them", () => {
    open({ ...saved, notes: "Quiet street" });
    const notes = dialog()!.querySelector("textarea")!;
    expect([notes.value, notes.selectionStart]).toEqual(["Quiet street", 12]);
  });

  it("keeps every detail of a flat that is saved unchanged", () => {
    // Give each field a value other than the one it has when left empty.
    const full: Flat = {
      ...saved,
      bedrooms: 4,
      name: "Top floor",
      link: "https://www.example.com/flat?id=1",
      size: 484.5,
      sizeUnit: "sqft",
      councilTaxBand: "E",
      notes: "Quiet street\nNo lift",
      compared: true,
    };
    open(full);
    press("Save");
    expect(sent).toEqual(full);
  });

  it("offers to move or remove only a flat that is saved", () => {
    const names = () =>
      [...dialog()!.querySelectorAll("button")].map((b) => b.textContent);
    open();
    expect(dialog()!.querySelector("h2")!.textContent).toBe("Edit flat");
    expect(names()).toEqual([
      "Save",
      "Cancel",
      "Save and change place",
      "Remove",
    ]);
    press("Cancel");
    open(createFlat({ lat: 51.5, lng: -0.1, label: "New" }, null));
    expect(dialog()!.querySelector("h2")!.textContent).toBe("Save a flat");
    expect(names()).toEqual(["Save", "Cancel"]);
  });

  it("closes before a flat is shown, moved or removed, so that the focus is back", () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    open();
    press("Save and change place");
    expect(events).toEqual([
      "save open",
      "close closed",
      "saved closed",
      "move closed",
    ]);
    expect(dialog()).toBeNull();
    events = [];
    open();
    press("Remove");
    expect(events).toEqual(["close closed", "remove closed"]);
  });

  it("stays open, with what was typed, when the browser can't store it", async () => {
    isStored = false;
    open();
    rent().value = "1,700";
    rent().dispatchEvent(new Event("input", { bubbles: true }));
    press("Save and change place");
    await vi.waitFor(() =>
      expect(dialog()!.querySelector("[role=status]")!.textContent).toContain(
        "couldn't store this",
      ),
    );
    expect(events).toEqual(["save open", "saved open"]);
    expect(rent().value).toBe("1,700");

    // Going back to the first rent is a change too, as 1,700 is in use by now.
    expect(unchanged.rentGbp).toBe(1650);
    rent().value = "1,650";
    press("Save");
    expect(unchanged).not.toHaveProperty("rentGbp");
    expect(unchanged.name).toBe("Mine");
  });
});
