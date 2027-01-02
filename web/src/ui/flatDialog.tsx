import { useLayoutEffect, useRef, useState, type SubmitEvent } from "react";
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
import { focusFirst, showDialog } from "./dialog";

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

/** A saved flat, or one that still needs its rent. */
type OpenedFlat = Omit<Flat, "rentGbp"> & { readonly rentGbp?: number };

function readForm(form: HTMLFormElement) {
  const data = new FormData(form);
  const text = (name: string) => String(data.get(name));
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
function checkForm(form: HTMLFormElement): void {
  const values = readForm(form);
  const refuse = (name: string, refused: boolean, rule: string) =>
    (form.elements.namedItem(name) as HTMLInputElement).setCustomValidity(
      refused ? rule : "",
    );
  refuse("rent", !values.rentGbp, RENT_RULE);
  refuse("name", !values.name, "Enter a name.");
  refuse("link", values.link === undefined, LINK_RULE);
  refuse("size", values.size === undefined, SIZE_RULE);
}

interface FlatFormProps {
  readonly opened: OpenedFlat;
  /** Where to move it to, if that has just been chosen. */
  readonly place?: Pick<Flat, "lat" | "lng" | "h3Index">;
  readonly handlers: FlatDialogHandlers;
  readonly close: () => void;
}

/** The page's own fields keep what is typed, so no redraw can change it. */
function FlatForm({ opened, place, handlers, close }: FlatFormProps) {
  const formRef = useRef<HTMLFormElement>(null);
  /** The flat before any changes, which another tab may have made too. */
  const unchanged = useRef<Partial<Flat>>(opened);
  const [status, setStatus] = useState(
    "Kept only in this browser. The map never opens the listing's page.",
  );
  const isSaved = opened.rentGbp !== undefined;
  useLayoutEffect(() => {
    const form = formRef.current!;
    // Setting the notes here puts the cursor after them, to add some more.
    form.querySelector("textarea")!.value = opened.notes;
    checkForm(form);
  }, [opened]);

  function save(event: SubmitEvent<HTMLFormElement>): void {
    event.preventDefault();
    const { submitter } = event.nativeEvent;
    const flat = {
      ...opened,
      ...place,
      ...readForm(event.currentTarget),
    } as Flat;
    const isStored = handlers.onSave(flat, unchanged.current);
    // Count what was typed as a change again if this has to be saved twice.
    unchanged.current = Object.fromEntries(
      Object.entries(unchanged.current).filter(
        ([key, value]) => flat[key as keyof Flat] === value,
      ),
    );
    if (isStored) close();
    handlers.onSaved(flat);
    if (!isStored) {
      // Stay open, as this is the only chance to say so where it is seen.
      setStatus(
        "Your browser couldn't store this, so it will be lost when you close the page. To keep it, choose Save to a file in More options, under Home, flats and quick trips.",
      );
    } else if ((submitter as HTMLButtonElement | null)?.value === "move") {
      handlers.onMove(flat);
    }
  }

  function remove(): void {
    const flat = opened as Flat;
    if (window.confirm(`Remove ${flat.name} and everything saved with it?`)) {
      close();
      handlers.onRemove(flat);
    }
  }

  return (
    <form
      ref={formRef}
      autoComplete="off"
      onInput={(event) => checkForm(event.currentTarget)}
      onSubmit={save}
    >
      <h2 id="flat-dialog-title">{isSaved ? "Edit flat" : "Save a flat"}</h2>
      <label>
        {"Rent, \u00a3 a month"}
        <input
          ref={focusFirst}
          name="rent"
          type="text"
          inputMode="decimal"
          maxLength={12}
          required
          defaultValue={opened.rentGbp?.toLocaleString("en-GB")}
        />
      </label>
      <label>
        Bedrooms
        <select name="bedrooms" required defaultValue={opened.bedrooms ?? ""}>
          <option value="">Choose</option>
          <option value="0">Studio</option>
          <option>1</option>
          <option>2</option>
          <option>3</option>
          <option value="4">4 or more</option>
        </select>
      </label>
      <label className="flat-dialog__wide">
        Name
        <input
          name="name"
          type="text"
          maxLength={MAX_FLAT_NAME_LENGTH}
          required
          defaultValue={opened.name}
        />
      </label>
      <label className="flat-dialog__wide">
        Link to the listing (optional)
        <input
          name="link"
          type="text"
          inputMode="url"
          maxLength={2000}
          defaultValue={opened.link ?? ""}
        />
      </label>
      <label>
        Size (optional)
        <input
          name="size"
          type="text"
          inputMode="decimal"
          maxLength={8}
          defaultValue={opened.size ?? ""}
        />
      </label>
      <label>
        Size in
        <select name="unit" defaultValue={opened.sizeUnit}>
          <option value="sqm">Square metres</option>
          <option value="sqft">Square feet</option>
        </select>
      </label>
      <label>
        Council tax band
        <select name="band" defaultValue={opened.councilTaxBand ?? ""}>
          <option value="">Not set</option>
          {COUNCIL_TAX_BANDS.map((band) => (
            <option key={band}>{band}</option>
          ))}
        </select>
      </label>
      <a
        className="home-link"
        href="https://www.gov.uk/council-tax-bands"
        target="_blank"
        rel="noopener noreferrer"
      >
        Look it up on GOV.UK
      </a>
      <label className="flat-dialog__wide">
        Notes (optional)
        <textarea name="notes" rows={3} maxLength={MAX_FLAT_NOTES_LENGTH} />
      </label>
      <p className="flat-dialog__wide" role="status">
        {status}
      </p>
      <div className="flat-dialog__wide flat-dialog__buttons">
        <button className="flat-dialog__save">Save</button>
        <button type="button" className="home-link" onClick={close}>
          Cancel
        </button>
        {isSaved && (
          <>
            <button value="move" className="home-link">
              Save and change place
            </button>
            <button type="button" className="home-link" onClick={remove}>
              Remove
            </button>
          </>
        )}
      </div>
    </form>
  );
}

/**
 * Enter or edit one flat, perhaps to move it. This sits outside the panels, so
 * nothing they redraw can interrupt typing.
 */
export function openFlatDialog(
  opened: OpenedFlat,
  place: Pick<Flat, "lat" | "lng" | "h3Index"> | undefined,
  handlers: FlatDialogHandlers,
): void {
  const { dialog } = showDialog(
    document.body,
    {
      className: "flat-dialog",
      labelledBy: "flat-dialog-title",
      onClose: handlers.onClose,
    },
    <FlatForm
      opened={opened}
      place={place}
      handlers={handlers}
      close={() => dialog.close()}
    />,
  );
  dialog.querySelector<HTMLInputElement>('[name="rent"]')!.select();
}
