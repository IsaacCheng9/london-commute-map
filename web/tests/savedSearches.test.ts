// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInitialAppState } from "../src/state/appState";
import { serializeUrlState } from "../src/state/urlState";
import {
  MAX_SAVED_SEARCHES,
  MAX_SAVED_SEARCH_NAME_LENGTH,
  SAVED_SEARCHES_STORAGE_KEY,
  createUnsyncedSearches,
  deleteSavedSearch,
  formatDefaultSavedSearchName,
  isSavedSearchActive,
  loadSavedSearches,
  sanitizeSavedSearchName,
  sanitizeSavedSearchQuery,
  saveSavedSearch,
  summarizeSavedSearchTags,
} from "../src/ui/savedSearches";
import { getOfficeHub, hubToPinInput } from "../src/worker/types";

describe("savedSearches", () => {
  afterEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it("saves, loads, orders newest-first, caps at 10 entries, and deletes cleanly", () => {
    const unsynced = createUnsyncedSearches();
    expect(loadSavedSearches()).toEqual([]);

    for (let i = 1; i <= MAX_SAVED_SEARCHES + 2; i += 1) {
      const res = saveSavedSearch(
        {
          id: `id_${i}`,
          name: `Search ${i}`,
          query: `?cutoff=${20 + i}&w=budget`,
          now: 1_700_000_000_000 + i,
        },
        unsynced,
      );
      expect(res.persisted).toBe(true);
      expect(res.saved.id).toBe(`id_${i}`);
    }

    const loaded = loadSavedSearches();
    expect(loaded).toHaveLength(MAX_SAVED_SEARCHES);
    expect(loaded[0]!.id).toBe(`id_${MAX_SAVED_SEARCHES + 2}`);
    expect(loaded.at(-1)!.id).toBe("id_3");
    expect(window.localStorage.getItem(SAVED_SEARCHES_STORAGE_KEY)).toBeTruthy();

    const afterDelete = deleteSavedSearch("id_10", unsynced);
    expect(afterDelete.persisted).toBe(true);
    expect(afterDelete.searches).toHaveLength(MAX_SAVED_SEARCHES - 1);
    expect(afterDelete.searches.some((s) => s.id === "id_10")).toBe(false);
    expect(loadSavedSearches()).toHaveLength(MAX_SAVED_SEARCHES - 1);
  });

  it("bounds the stored query length", () => {
    const query = `?al=${"a".repeat(10_000)}`;
    expect(sanitizeSavedSearchQuery(query)).toHaveLength(4096);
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
      createUnsyncedSearches(),
      throwingStorage,
    );
    expect(saveRes.persisted).toBe(false);
    expect(saveRes.searches).toHaveLength(1);
    expect(saveRes.saved.name).toBe("Blocked");

    // Unavailable (null) storage never throws.
    expect(loadSavedSearches(null)).toEqual([]);
    expect(
      saveSavedSearch(
        { name: "Null", query: "" },
        createUnsyncedSearches(),
        null,
      ).persisted,
    ).toBe(false);
    expect(
      deleteSavedSearch("missing", createUnsyncedSearches(), null).searches,
    ).toEqual([]);
  });

  it("keeps edits storage refused and writes them once storage recovers", () => {
    const names = (searches: readonly { name: string }[]) =>
      searches.map((search) => search.name);
    const save = (name: string, unsynced = tab, storage = store) =>
      saveSavedSearch({ id: name, name, query: "" }, unsynced, storage);
    const store = window.localStorage;
    const tab = createUnsyncedSearches();
    save("Stored 1");
    save("Stored 2");

    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new DOMException("QuotaExceededError");
      });
    save("First");
    expect(names(save("Second").searches)).toEqual([
      "Second",
      "First",
      "Stored 2",
      "Stored 1",
    ]);
    deleteSavedSearch("Second", tab, store);
    const refused = deleteSavedSearch("Stored 1", tab, store);
    expect(refused.persisted).toBe(false);
    expect(names(refused.searches)).toEqual(["First", "Stored 2"]);

    setItem.mockRestore();
    expect(save("Third").persisted).toBe(true);
    expect(names(loadSavedSearches())).toEqual(["Third", "First", "Stored 2"]);

    // Unavailable storage keeps the same session-only behaviour.
    const nullTab = createUnsyncedSearches();
    saveSavedSearch({ id: "A", name: "A", query: "" }, nullTab, null);
    saveSavedSearch({ id: "B", name: "B", query: "" }, nullTab, null);
    expect(names(deleteSavedSearch("A", nullTab, null).searches)).toEqual([
      "B",
    ]);
  });

  it("keeps searches saved by another tab and does not restore ones it deleted", () => {
    const tabA = createUnsyncedSearches();
    const tabB = createUnsyncedSearches();
    const save = (name: string, unsynced: typeof tabA) =>
      saveSavedSearch({ id: name, name, query: "" }, unsynced).searches.map(
        (search) => search.name,
      );
    save("A1", tabA);
    save("A2", tabA);
    save("B1", tabB);
    deleteSavedSearch("A1", tabB);

    expect(save("A3", tabA)).toEqual(["A3", "B1", "A2"]);
    expect(
      deleteSavedSearch("A2", tabA).searches.map((search) => search.name),
    ).toEqual(["A3", "B1"]);
  });

  it("summarizes saved search preview tags across workplaces, budgets, constraints, and legacy queries", () => {
    const tagsFor = (query: string) =>
      summarizeSavedSearchTags({
        id: "t",
        name: "Test",
        query,
        savedAt: 1,
      });

    // Single workplace + rent cap + direct-only.
    expect(
      tagsFor("?a=canary_wharf&cutoff=45&beds=2&rent=1800&changes=0"),
    ).toEqual(["Canary Wharf", "\u226445m", "2-bed \u2264\u00a31.8k", "Direct"]);

    // Non-round rent preserves exact GBP value.
    expect(tagsFor("?a=victoria&cutoff=50&beds=1&rent=1850")).toEqual([
      "Victoria",
      "\u226450m",
      "1-bed \u2264\u00a31,850",
    ]);

    // Couple mode + total-budget cap + no buses.
    expect(
      tagsFor(
        "?a=bank_monument&couple=1&b=kings_cross&cutoff=45&beds=2&maxTotal=2600&buses=0",
      ),
    ).toEqual([
      "Bank + King's Cross",
      "\u226445m",
      "2-bed \u2264\u00a32.6k total",
      "No buses",
    ]);

    // Long custom couple names fall back to "2 workplaces".
    expect(
      tagsFor(
        "?a=51.5,-0.1&al=Very%20Long%20First%20Office%20Name&couple=1&b=51.51,-0.09&bl=Very%20Long%20Second%20Office%20Name",
      ),
    ).toEqual(["2 workplaces", "\u226460m", "1-bed"]);

    // Total-budget mode enabled without a numeric total cap.
    expect(tagsFor("?a=bank_monument&beds=2&maxTotal=any")).toEqual([
      "Bank",
      "\u226460m",
      "2-bed",
      "Total",
    ]);

    // Evening + drive + exact round thousand rent cap.
    expect(
      tagsFor(
        "?a=victoria&trip=evening&cutoff=50&access=walk,drive&beds=1&rent=2000",
      ),
    ).toEqual([
      "Victoria",
      "\u226450m",
      "1-bed \u2264\u00a32k",
      "Evening",
      "Drive",
    ]);

    // Caps total tags at 5 when many constraints are active.
    expect(
      tagsFor(
        "?a=canary_wharf&cutoff=40&beds=3&rent=2500&changes=1&buses=0&trip=evening&access=walk,drive&mode=p50",
      ),
    ).toEqual([
      "Canary Wharf",
      "\u226440m",
      "3-bed \u2264\u00a32.5k",
      "\u22641 change",
      "No buses",
    ]);

    // Remaining constraint tag branches: <=2 changes, Cycle + drive, Scheduled,
    // Typical day, No HS1, and Crime cap.
    expect(
      tagsFor("?a=victoria&changes=2&access=walk,cycle,drive"),
    ).toEqual([
      "Victoria",
      "\u226460m",
      "1-bed",
      "\u22642 changes",
      "Cycle + drive",
    ]);
    expect(tagsFor("?a=victoria&mode=scheduled&highspeed=0")).toEqual([
      "Victoria",
      "\u226460m",
      "1-bed",
      "Scheduled",
      "No HS1",
    ]);
    expect(tagsFor("?a=victoria&mode=p50&maxCrime=80")).toEqual([
      "Victoria",
      "\u226460m",
      "1-bed",
      "Typical day",
      "Crime \u226480",
    ]);

    // Legacy aliases and minimal/empty queries resolve cleanly.
    expect(
      tagsFor("?a=soho_mayfair&mode=sat_late&trip=evening&cutoff=45&access=both"),
    ).toEqual(["Mayfair", "\u226445m", "1-bed", "Cycle"]);
    expect(tagsFor("")).toEqual(["King's Cross", "\u226460m", "1-bed"]);
    expect(tagsFor("?unknown=1#frag")).toEqual([
      "King's Cross",
      "\u226460m",
      "1-bed",
    ]);
  });

  it("matches active saved searches against normalized live state", () => {
    const base = createInitialAppState();
    const activeState = {
      ...base,
      pinA: hubToPinInput(getOfficeHub("canary_wharf")),
      maxCutoffMins: 45,
      rentBedrooms: "2bed" as const,
      maxRentGbp: 1800,
      maxChanges: 0 as const,
    };

    // Identical canonical query matches.
    expect(
      isSavedSearchActive(
        {
          id: "s1",
          name: "Canary Direct",
          query: "?cutoff=45&changes=0&beds=2&rent=1800&a=canary_wharf",
          savedAt: 1,
        },
        activeState,
      ),
    ).toBe(true);

    // Parameter order, aliases (2bed, bank), and redundant defaults normalize cleanly.
    expect(
      isSavedSearchActive(
        {
          id: "s2",
          name: "Reordered",
          query: "?a=canary_wharf&beds=2bed&rent=1800&cutoff=45&changes=0&mode=p90",
          savedAt: 1,
        },
        activeState,
      ),
    ).toBe(true);

    // Default state matches empty query and explicit default workplace query.
    expect(
      isSavedSearchActive(
        { id: "d1", name: "Default", query: "", savedAt: 1 },
        base,
      ),
    ).toBe(true);
    expect(
      isSavedSearchActive(
        { id: "d2", name: "Default named", query: "?a=kings_cross&cutoff=60", savedAt: 1 },
        base,
      ),
    ).toBe(true);

    // Transient map selection, comparison, and sheet state do not affect matching
    // in either direction (live selection vs. saved query with hex/cmp).
    const hexA = "89194ad14d3ffff";
    const hexB = "89194ad14d7ffff";
    const hexC = "89194ad32c7ffff";
    const stateWithSelection = {
      ...activeState,
      selectedHexId: hexA,
      comparedHexIds: [hexA, hexB],
      comparisonOpen: true,
      mobileSheetExpanded: true,
    };
    const serializedSelection = serializeUrlState(stateWithSelection);
    expect(serializedSelection).toContain(`hex=${hexA}`);
    expect(serializedSelection).toContain(`cmp=${hexA},${hexB}`);

    expect(
      isSavedSearchActive(
        {
          id: "plain-saved",
          name: "Canary Direct",
          query: "?cutoff=45&changes=0&beds=2&rent=1800&a=canary_wharf",
          savedAt: 1,
        },
        stateWithSelection,
      ),
    ).toBe(true);
    expect(
      isSavedSearchActive(
        {
          id: "saved-with-selection",
          name: "Canary Direct",
          query: `?cutoff=45&changes=0&beds=2&rent=1800&a=canary_wharf&hex=${hexA}&cmp=${hexA},${hexB}`,
          savedAt: 1,
        },
        activeState,
      ),
    ).toBe(true);
    expect(
      isSavedSearchActive(
        {
          id: "saved-with-other-selection",
          name: "Canary Direct",
          query: `?cutoff=45&changes=0&beds=2&rent=1800&a=canary_wharf&hex=${hexC}&cmp=${hexC}`,
          savedAt: 1,
        },
        stateWithSelection,
      ),
    ).toBe(true);

    // Differing cutoff, workplace, or budget does not match.
    expect(
      isSavedSearchActive(
        {
          id: "diff-cutoff",
          name: "Slower",
          query: "?cutoff=50&changes=0&beds=2&rent=1800&a=canary_wharf",
          savedAt: 1,
        },
        activeState,
      ),
    ).toBe(false);
    expect(
      isSavedSearchActive(
        {
          id: "diff-workplace",
          name: "Bank",
          query: "?cutoff=45&changes=0&beds=2&rent=1800&a=bank_monument",
          savedAt: 1,
        },
        activeState,
      ),
    ).toBe(false);
    expect(
      isSavedSearchActive(
        {
          id: "diff-budget",
          name: "Cheaper",
          query: "?cutoff=45&changes=0&beds=2&rent=1600&a=canary_wharf",
          savedAt: 1,
        },
        activeState,
      ),
    ).toBe(false);
    expect(
      isSavedSearchActive(
        {
          id: "diff-total",
          name: "Total budget",
          query: "?cutoff=45&changes=0&beds=2&maxTotal=1800&a=canary_wharf",
          savedAt: 1,
        },
        activeState,
      ),
    ).toBe(false);
  });
});
