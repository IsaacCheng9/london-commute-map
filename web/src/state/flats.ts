import { isValidCell, isValidRes9Cell, tryGetHexCenter } from "../shared/h3";
import { parseCouncilTaxBand, type CouncilTaxBand } from "./councilTax";
import {
  MAX_HOUSING_GBP,
  parseHousingGbp,
  readPrivate,
  savePrivate,
} from "./currentHome";

export type SizeUnit = "sqm" | "sqft";

/**
 * A flat the user found. Never put any of it in a link, a saved search or an
 * export.
 */
export interface Flat {
  readonly id: string;
  readonly name: string;
  readonly lat: number;
  readonly lng: number;
  /** Cached resolution-9 H3 cell when already resolved. */
  readonly h3Index?: string;
  readonly rentGbp: number;
  /** 0 for a studio, 4 for four or more, or null when not known. */
  readonly bedrooms: number | null;
  readonly link: string | null;
  /** Size as the listing gives it, so that editing shows the same number. */
  readonly size: number | null;
  readonly sizeUnit: SizeUnit;
  /** Null when not known. Never guess it, such as from the bedrooms. */
  readonly councilTaxBand: CouncilTaxBand | null;
  readonly notes: string;
  /** Whether the flat has a column in the comparison. */
  readonly compared: boolean;
  /** When it was last edited, so that the newest copy wins. */
  readonly savedAt: number;
}

export const FLATS_STORAGE_KEY = "lcm.flats.v1";
/**
 * Each flat's council tax band again, as pages opened before bands were added
 * drop them from the flats whenever they save.
 */
export const FLAT_BANDS_STORAGE_KEY = "lcm.flatBands.v1";
/** One rent for each area, from before flats could be saved. */
export const OLD_RENTS_STORAGE_KEY = "lcm.listingRents.v1";
/** Years of viewings, while the list is still short enough to scan. */
export const MAX_FLATS = 50;
/** With five areas, the most columns that fit a full screen on a laptop. */
export const MAX_COMPARED_FLATS = 5;
export const MAX_FLAT_NAME_LENGTH = 40;
export const MAX_FLAT_NOTES_LENGTH = 500;

/** Low enough for any room, but high enough to catch "1.65" for "1,650". */
const MIN_RENT_GBP = 100;
const SQM_PER_SQFT = 0.09290304;
/** Low enough at the top to catch square feet entered as square metres. */
const SIZE_SQM = [5, 300] as const;

export const RENT_RULE = `Enter a monthly rent from \u00a3${MIN_RENT_GBP} to \u00a3${MAX_HOUSING_GBP.toLocaleString("en-GB")}, in numbers only, such as 1,650.`;
export const SIZE_RULE =
  "Enter a size from 5 to 300 m\u00b2, or 54 to 3,229 sq ft, in numbers only.";
export const LINK_RULE = "Enter a web address that starts with https://.";
export const NOT_STORED =
  "Your browser couldn't store your latest change, so save your flats to a file before you close the page.";

/** Read a typed rent: null when empty, or undefined when it breaks the rule. */
export function parseRent(text: string): number | null | undefined {
  const gbp = parseHousingGbp(text);
  return typeof gbp === "number" && gbp < MIN_RENT_GBP ? undefined : gbp;
}

export function toSqm(size: number, unit: SizeUnit): number {
  return unit === "sqft" ? size * SQM_PER_SQFT : size;
}

/** Read a typed size: null when empty, or undefined when it can't be right. */
export function parseSize(
  text: string,
  unit: SizeUnit,
): number | null | undefined {
  const size = parseHousingGbp(text);
  if (typeof size !== "number") return size;
  const sqm = toSqm(size, unit);
  return sqm >= SIZE_SQM[0] && sqm <= SIZE_SQM[1] ? size : undefined;
}

/** Read a typed link, allowing web pages only: null empty, undefined refused. */
export function parseLink(text: string): string | null | undefined {
  const typed = text.trim();
  if (!typed) return null;
  // Phones and address bars often leave out the start.
  const full = /^[\w-]+(\.[\w-]+)+([/?#]|$)/.test(typed)
    ? `https://${typed}`
    : typed;
  try {
    const { protocol, href } = new URL(full);
    return /^https?:$/.test(protocol) && href.length <= 2000 ? href : undefined;
  } catch {
    return undefined;
  }
}

/** Shorten text, dropping control and text-direction characters. */
function cleanText(raw: unknown, max: number, lines = false): string {
  const text = String(raw ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/gu, (character) =>
      character === "\n" && lines ? character : " ",
    );
  const spaced = lines ? text : text.replace(/\s+/g, " ");
  return Array.from(spaced.trim()).slice(0, max).join("").trim();
}

export const cleanFlatName = (raw: unknown) =>
  cleanText(raw, MAX_FLAT_NAME_LENGTH);
export const cleanFlatNotes = (raw: unknown) =>
  cleanText(raw, MAX_FLAT_NOTES_LENGTH, true);

/** Start a flat at a place, with everything else still to be entered. */
export function createFlat(
  {
    lat,
    lng,
    label,
    h3Index,
  }: { lat: number; lng: number; label: string; h3Index?: string },
  bedrooms: number | null,
): Omit<Flat, "rentGbp"> {
  const validHex =
    typeof h3Index === "string" && isValidRes9Cell(h3Index)
      ? h3Index
      : undefined;
  return {
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`,
    name: cleanFlatName(label),
    lat,
    lng,
    ...(validHex ? { h3Index: validHex } : {}),
    bedrooms,
    link: null,
    size: null,
    sizeUnit: "sqm",
    councilTaxBand: null,
    notes: "",
    compared: true,
    savedAt: 0,
  };
}

/**
 * Check a stored flat, dropping any optional part that is malformed. Look for
 * its band in the known ones if the page that wrote it had no bands.
 */
function parseFlat(value: any, bands: any = {}): Flat | null {
  const { id, lat, lng, rentGbp, bedrooms, link, size, savedAt } = value ?? {};
  const name = cleanFlatName(value?.name);
  const isNumber = (item: unknown) => typeof item === "number";
  if (
    typeof id !== "string" ||
    !id ||
    !name ||
    !(isNumber(lat) && Math.abs(lat) <= 90) ||
    !(isNumber(lng) && Math.abs(lng) <= 180) ||
    !(isNumber(rentGbp) && parseRent(String(rentGbp)))
  ) {
    return null;
  }
  const sizeUnit = value.sizeUnit === "sqft" ? "sqft" : "sqm";
  const validHex =
    typeof value.h3Index === "string" && isValidRes9Cell(value.h3Index)
      ? value.h3Index
      : undefined;
  return {
    id,
    name,
    lat,
    lng,
    ...(validHex ? { h3Index: validHex } : {}),
    rentGbp,
    bedrooms: [0, 1, 2, 3, 4].includes(bedrooms) ? bedrooms : null,
    link: (typeof link === "string" && parseLink(link)) || null,
    size: (isNumber(size) && parseSize(String(size), sizeUnit)) || null,
    sizeUnit,
    councilTaxBand: parseCouncilTaxBand(
      value.councilTaxBand === undefined ? bands[id] : value.councilTaxBand,
    ),
    notes: cleanFlatNotes(value.notes),
    compared: value.compared === true,
    savedAt: isNumber(savedAt) ? savedAt : 0,
  };
}

/** Join two lists, keeping the newest copy of a flat that is in both. */
function mergeFlats(
  first: readonly Flat[],
  second: readonly Flat[],
): readonly Flat[] {
  const flats = new Map(first.map((flat) => [flat.id, flat]));
  for (const flat of second) {
    const known = flats.get(flat.id);
    if (!known || flat.savedAt >= known.savedAt) flats.set(flat.id, flat);
  }
  return [...flats.values()];
}

/** Read flats from storage or a file, counting any that are malformed. */
function parseFlats(value: any, bands: any = {}) {
  const list: unknown[] = Array.isArray(value?.flats) ? value.flats : [];
  const read = list.flatMap((item) => parseFlat(item, bands) ?? []);
  return { flats: mergeFlats([], read), unread: list.length - read.length };
}

interface PendingOldRent {
  readonly h3Index: string;
  readonly rentGbp: unknown;
  readonly index: number;
}

/** Read legacy area rents from storage, keeping valid H3 cell entries. */
function readOldRentEntries(): readonly PendingOldRent[] {
  return Object.entries(readPrivate(OLD_RENTS_STORAGE_KEY) ?? {})
    .filter(([h3Index]) => isValidCell(h3Index))
    .map(([h3Index, rentGbp], index) => ({ h3Index, rentGbp, index }));
}

/**
 * Turn each legacy area rent whose centre is known into a flat in the middle
 * of that area, deferring any whose centre has not arrived from the worker yet.
 */
function convertOldRents(entries: readonly PendingOldRent[]): {
  readonly migrated: readonly Flat[];
  readonly pending: readonly PendingOldRent[];
} {
  const migrated: Flat[] = [];
  const pending: PendingOldRent[] = [];
  for (const entry of entries) {
    const center = tryGetHexCenter(entry.h3Index);
    if (!center) {
      pending.push(entry);
      continue;
    }
    const [lat, lng] = center;
    const flat = createFlat(
      {
        lat,
        lng,
        label: `Listing ${entry.index + 1}`,
        ...(isValidRes9Cell(entry.h3Index) ? { h3Index: entry.h3Index } : {}),
      },
      null,
    );
    // Give the same rent the same ID, so moving it twice adds it once.
    const parsed = parseFlat({
      ...flat,
      id: `${entry.h3Index}-${entry.rentGbp}`,
      rentGbp: entry.rentGbp,
    });
    if (parsed) migrated.push(parsed);
  }
  return { migrated, pending };
}

/** Take the oldest flats off the comparison once it is full. */
function limitCompared(flats: readonly Flat[], keepId = ""): readonly Flat[] {
  const compared = flats.filter((flat) => flat.compared);
  const others = compared.filter(({ id }) => id !== keepId);
  const extra = others.slice(0, Math.max(0, compared.length - MAX_COMPARED_FLATS));
  return flats.map((flat) =>
    extra.includes(flat) ? { ...flat, compared: false } : flat,
  );
}

/** Fields that only make sense together, such as a size and its unit. */
const PAIRED: Partial<Record<keyof Flat, keyof Flat>> = {
  lat: "lng",
  lng: "lat",
  size: "sizeUnit",
  sizeUnit: "size",
};

/** Saved flats, kept in this browser and followed across its tabs. */
export class FlatStore {
  public flats: readonly Flat[] = [];
  /** False when the browser refused the last save, so a reload loses it. */
  public saved = true;
  private readonly oldRents: Flat[];
  private pendingOldRents: PendingOldRent[];

  constructor() {
    const { migrated, pending } = convertOldRents(readOldRentEntries());
    this.oldRents = [...migrated];
    this.pendingOldRents = [...pending];
    this.refresh();
    if (this.oldRents.length > 0) {
      this.save(limitCompared(mergeFlats(this.oldRents, this.flats)));
    }
  }

  /** Legacy rent hexes still waiting for worker-resolved centres. */
  public get pendingOldRentHexes(): readonly string[] {
    return [...new Set(this.pendingOldRents.map(({ h3Index }) => h3Index))];
  }

  /**
   * Finish migrating any legacy area rents whose centres are now registered.
   * Return true if the saved flat list changed.
   */
  public finishOldRentsMigration(): boolean {
    if (this.pendingOldRents.length === 0) return false;
    const { migrated, pending } = convertOldRents(this.pendingOldRents);
    this.pendingOldRents = [...pending];
    if (migrated.length > 0) {
      this.oldRents.push(...migrated);
      this.refresh();
      this.save(limitCompared(mergeFlats(this.oldRents, this.flats)));
      return true;
    }
    if (this.pendingOldRents.length === 0 && this.saved) {
      savePrivate(OLD_RENTS_STORAGE_KEY, null);
    }
    return false;
  }

  public get full(): boolean {
    return this.flats.length >= MAX_FLATS;
  }

  public get compared(): readonly Flat[] {
    return this.flats.filter((flat) => flat.compared);
  }

  /** Read what other tabs saved, without dropping what this one couldn't. */
  public refresh(): void {
    const bands = readPrivate(FLAT_BANDS_STORAGE_KEY) ?? {};
    const stored = parseFlats(readPrivate(FLATS_STORAGE_KEY), bands).flats;
    this.flats = this.saved ? stored : mergeFlats(stored, this.flats);
  }

  private get bands() {
    return Object.fromEntries(
      this.flats.map(({ id, councilTaxBand }) => [id, councilTaxBand]),
    );
  }

  private save(flats: readonly Flat[]): boolean {
    this.flats = flats;
    // Store the flats first, so that removing one works in a full browser.
    this.saved =
      savePrivate(FLATS_STORAGE_KEY, flats.length ? { flats } : null) &&
      savePrivate(FLAT_BANDS_STORAGE_KEY, flats.length ? this.bands : null);
    // Keep the old rents until the flats that replace them are safely stored.
    if (
      this.saved &&
      this.pendingOldRents.length === 0 &&
      this.oldRents.splice(0).length > 0
    ) {
      savePrivate(OLD_RENTS_STORAGE_KEY, null);
    }
    return this.saved;
  }

  /**
   * Add a flat, or change only what differs from when it was opened, as
   * another tab may have changed the rest. If that tab removed it, saving it
   * here puts it back, so that nothing typed is lost.
   */
  public put(edited: Flat, opened: Partial<Flat> = {}): boolean {
    this.refresh();
    const differs = (key?: keyof Flat) => key && edited[key] !== opened[key];
    const moved = Boolean(differs("lat") || differs("lng"));
    const changes = Object.entries(edited).filter(([name]) => {
      const key = name as keyof Flat;
      return differs(key) || differs(PAIRED[key]) || (moved && key === "h3Index");
    });
    const known = this.flats.find(({ id }) => id === edited.id);
    const merged: Flat = {
      ...(known ?? edited),
      ...Object.fromEntries(changes),
      // Stay newer than the old copy even if the clock has gone back.
      savedAt: Math.max(Date.now(), (known?.savedAt ?? 0) + 1),
    };
    const flat: Flat =
      moved && edited.h3Index === undefined
        ? (({ h3Index: _, ...rest }) => rest)(merged)
        : merged;
    const flats = known
      ? this.flats.map((old) => (old === known ? flat : old))
      : [...this.flats, flat];
    return this.save(limitCompared(flats, flat.id));
  }

  public remove(flatId: string): void {
    this.refresh();
    this.save(this.flats.filter(({ id }) => id !== flatId));
  }

  /** Give a flat a column in the comparison, or take it away. */
  public compare(flatIds: readonly string[], compared: boolean): void {
    if (flatIds.length === 0) return;
    this.refresh();
    const flats = this.flats.map((flat) =>
      flatIds.includes(flat.id) ? { ...flat, compared } : flat,
    );
    this.save(limitCompared(flats, flatIds[0]));
  }

  public toFile(): string {
    return JSON.stringify({ flats: this.flats }, null, 2);
  }

  /** Add the flats from a file, and say what happened. */
  public addFile(text: string): string {
    this.refresh();
    let file = parseFlats(null);
    try {
      file = parseFlats(JSON.parse(text), this.bands);
    } catch {
      // Say the same for any file that isn't one of these.
    }
    const { flats: found, unread } = file;
    if (found.length === 0) return "No saved flats were found in that file.";
    const flats = mergeFlats(this.flats, found);
    const added = flats.length - this.flats.length;
    // Take back a full copy, even one from two tabs that went over the limit.
    if (flats.length > MAX_FLATS && added > 0 && this.flats.length > 0) {
      return `Nothing was loaded, because that would make more than ${MAX_FLATS} flats. Remove some first.`;
    }
    if (!this.save(limitCompared(flats))) return NOT_STORED;
    const loaded = `Loaded ${found.length} ${found.length === 1 ? "flat" : "flats"}, ${added} of them new.`;
    return unread ? `${loaded} Entries that couldn't be read: ${unread}.` : loaded;
  }
}
