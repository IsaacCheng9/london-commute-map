// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInitialAppState } from "../src/state/appState";
import {
  MAX_SAVED_SEARCHES,
  MAX_SAVED_SEARCH_NAME_LENGTH,
  SAVED_SEARCHES_STORAGE_KEY,
  deleteSavedSearch,
  formatDefaultSavedSearchName,
  loadSavedSearches,
  sanitizeSavedSearchName,
  sanitizeSavedSearchQuery,
  saveSavedSearch,
} from "../src/ui/savedSearches";
import { getOfficeHub, hubToPinInput } from "../src/worker/types";

describe("savedSearches", () => {
  afterEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it("saves, loads, orders newest-first, caps at 10 entries, and deletes cleanly", () => {
    expect(loadSavedSearches()).toEqual([]);

    for (let i = 1; i <= MAX_SAVED_SEARCHES + 2; i += 1) {
      const res = saveSavedSearch({
        id: `id_${i}`,
        name: `Search ${i}`,
        query: `?cutoff=${20 + i}&w=budget`,
        now: 1_700_000_000_000 + i,
      });
      expect(res.persisted).toBe(true);
      expect(res.saved.id).toBe(`id_${i}`);
    }

    const loaded = loadSavedSearches();
    expect(loaded).toHaveLength(MAX_SAVED_SEARCHES);
    expect(loaded[0]!.id).toBe(`id_${MAX_SAVED_SEARCHES + 2}`);
    expect(loaded.at(-1)!.id).toBe("id_3");
    expect(window.localStorage.getItem(SAVED_SEARCHES_STORAGE_KEY)).toBeTruthy();

    const afterDelete = deleteSavedSearch("id_10");
    expect(afterDelete.persisted).toBe(true);
    expect(afterDelete.searches).toHaveLength(MAX_SAVED_SEARCHES - 1);
    expect(afterDelete.searches.some((s) => s.id === "id_10")).toBe(false);
    expect(loadSavedSearches()).toHaveLength(MAX_SAVED_SEARCHES - 1);
  });

  it("sanitizes search names, queries, and generates readable defaults for single and couple mode", () => {
    const initial = createInitialAppState();
    expect(formatDefaultSavedSearchName(initial)).toBe(
      "King's Cross \u00b7 \u226460m \u00b7 1-bed",
    );

    const coupleShort = {
      ...initial,
      coupleMode: true,
      maxCutoffMins: 45,
      rentBedrooms: "2bed" as const,
      pinA: hubToPinInput(getOfficeHub("bank_monument")),
      pinB: hubToPinInput(getOfficeHub("victoria")),
    };
    expect(formatDefaultSavedSearchName(coupleShort)).toBe(
      "Bank + Victoria \u00b7 \u226445m \u00b7 2-bed",
    );

    const coupleLong = {
      ...initial,
      coupleMode: true,
      pinA: {
        lat: 51.5,
        lng: -0.1,
        label: "Very Long First Workplace Office Name",
      },
      pinB: {
        lat: 51.51,
        lng: -0.09,
        label: "Very Long Second Workplace Office Name",
      },
    };
    expect(formatDefaultSavedSearchName(coupleLong)).toBe(
      "2 workplaces \u00b7 \u226460m \u00b7 1-bed",
    );

    expect(sanitizeSavedSearchName("   ", "Fallback Name")).toBe(
      "Fallback Name",
    );
    expect(sanitizeSavedSearchName("  My   Commute  ")).toBe("My Commute");
    const longEmojiName = `${"a".repeat(MAX_SAVED_SEARCH_NAME_LENGTH - 1)}\u{1F3E0}extra`;
    expect(Array.from(sanitizeSavedSearchName(longEmojiName))).toHaveLength(
      MAX_SAVED_SEARCH_NAME_LENGTH,
    );

    expect(sanitizeSavedSearchQuery("")).toBe("");
    expect(sanitizeSavedSearchQuery("?")).toBe("");
    expect(sanitizeSavedSearchQuery("a=bank&cutoff=45#hash")).toBe(
      "?a=bank&cutoff=45",
    );
    expect(sanitizeSavedSearchQuery("?a=bank\r\n&w=budget")).toBe(
      "?a=bank&w=budget",
    );
  });

  it("handles corrupt JSON, malformed items, quota exceeded, and unavailable storage without throwing", () => {
    window.localStorage.setItem(SAVED_SEARCHES_STORAGE_KEY, "{not valid json");
    expect(loadSavedSearches()).toEqual([]);

    window.localStorage.setItem(
      SAVED_SEARCHES_STORAGE_KEY,
      JSON.stringify({ not: "an array" }),
    );
    expect(loadSavedSearches()).toEqual([]);

    window.localStorage.setItem(
      SAVED_SEARCHES_STORAGE_KEY,
      JSON.stringify([
        null,
        { id: "", name: "Empty id", query: "", savedAt: 1 },
        { id: "ok", name: "Valid Search", query: "a=bank", savedAt: 100 },
        { id: "ok", name: "Duplicate id", query: "a=victoria", savedAt: 200 },
        { id: "nan", name: "Bad time", query: "", savedAt: "nope" },
      ]),
    );
    expect(loadSavedSearches()).toEqual([
      { id: "ok", name: "Valid Search", query: "?a=bank", savedAt: 100 },
    ]);

    // QuotaExceededError on setItem never throws and reports persisted: false.
    const throwingStorage: Storage = {
      length: 0,
      clear: vi.fn(),
      key: vi.fn(() => null),
      removeItem: vi.fn(),
      getItem: vi.fn(() => {
        throw new DOMException("SecurityError");
      }),
      setItem: vi.fn(() => {
        throw new DOMException("QuotaExceededError");
      }),
    };

    expect(loadSavedSearches(throwingStorage)).toEqual([]);
    const saveRes = saveSavedSearch(
      { name: "Blocked", query: "?w=budget" },
      throwingStorage,
    );
    expect(saveRes.persisted).toBe(false);
    expect(saveRes.searches).toHaveLength(1);
    expect(saveRes.saved.name).toBe("Blocked");

    // Unavailable (null) storage never throws.
    expect(loadSavedSearches(null)).toEqual([]);
    expect(
      saveSavedSearch({ name: "Null", query: "" }, null).persisted,
    ).toBe(false);
    expect(deleteSavedSearch("missing", null).searches).toEqual([]);
  });
});
