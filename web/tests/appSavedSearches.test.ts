// @vitest-environment jsdom
import {
  chooseTrip,
  cleanupAppHarness,
  clickMap,
  el,
  engine,
  h3Index,
  kindsOfDay,
  listeners,
  next,
  noPeople,
  reply,
  requests,
  resetAppHarness,
  route,
  secondH3Index,
  selectedHexOnMap,
  setClickedH3Index,
  setLoadPeople,
} from "./appTestHarness";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import type { PeopleLookup } from "../src/app/people";
import { LAST_SEARCH_STORAGE_KEY, readLastSearch } from "../src/state/lastSearch";
import type { WorkerRequest } from "../src/worker/types";
import { moveSlider } from "./moveSlider";
import { installPopovers, removePopovers } from "./popovers";
import { chooseOffice, workplaceBox } from "./workplaceBoxes";

describe("Best match weights, export, and saved searches integration", () => {
  beforeEach(() =>
    resetAppHarness({ appShell: true, clearSavedSearches: true }),
  );
  afterEach(() => cleanupAppHarness({ clearLocalStorage: true }));

  it("gives nearby stations one row once the worker says which they are", async () => {
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId,
      engineSource: "wasm",
      extrasLoading: true,
    });
    const near = ["barking", "stratford", "ilford", "whitechapel"];
    const { payload } = next("COMPUTE_ISOCHRONE");
    const result = engine.computeIsochrone(payload);
    const cells = result.cells.filter(({ h3Index: id }) =>
      near.some((station) => engine.getStationHex(station) === id),
    );
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: { ...result, engineSource: "wasm", cells },
    });
    await reply({
      type: "EXTRAS_READY",
      extras: {
        nearStations: {
          byStation: new Map(near.map((station) => [station, new Set(near)])),
          southBank: new Set(),
        },
      },
      crimeRates: new Map(),
    });
    el(".shortlist-toggle").click();
    expect(document.querySelectorAll(".shortlist-row")).toHaveLength(1);
    expect(el(".shortlist-row__station").textContent).toBe("Ilford");
    const names = el(".shortlist-nearby").textContent;
    expect(names).toMatch(/^also .+ \+[12]$/);

    el("#shortlist-panel .expand-button").click();
    const headings = document.querySelectorAll("#shortlist-panel .comparison-col");
    expect(headings).toHaveLength(1);
    // The headings cover the figures as they scroll, so open the rest apart.
    const button = headings[0]!.querySelector<HTMLElement>(
      ".comparison-col__nearby",
    )!;
    expect(button.textContent).toBe(names);
    const { textContent } = headings[0]!;
    button.click();
    expect(el(".figure-tip").textContent).toMatch(
      /^(?=.*Stratford)(?=.*Barking)(?=.*Whitechapel).* are nearby\./,
    );
    expect(headings[0]!.textContent).toBe(textContent);
  });

  it("syncs Best match weight presets and custom Tune sliders to URL and restores Balanced on Reset", async () => {
    // Load with ?sort=best&w=60,30,10 in URL.
    window.history.replaceState(null, "", "/?sort=best&w=60,30,10");
    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
      hasCrime: true,
    });
    await route("demo", [h3Index, secondH3Index]);

    const toggleBtn = el(".shortlist-toggle") as HTMLButtonElement;
    toggleBtn.click();

    const weightsSection = el(".shortlist-weights");
    expect(weightsSection.hidden).toBe(false);

    const tuneBtn = el(".shortlist-weights__tune") as HTMLButtonElement;
    expect(el(".shortlist-caption").textContent).toContain("Tuned");
    tuneBtn.click();
    const commuteSlider = el(
      '[data-weight-slider="commute"]',
    ) as HTMLInputElement;
    const rentSlider = el('[data-weight-slider="rent"]') as HTMLInputElement;
    const crimeSlider = el('[data-weight-slider="crime"]') as HTMLInputElement;
    expect(commuteSlider.value).toBe("60");
    expect(rentSlider.value).toBe("30");
    expect(crimeSlider.value).toBe("10");

    // Clicking a named preset updates the URL to ?w=budget.
    const budgetBtn = el(
      '[data-weight-preset="budget"]',
    ) as HTMLButtonElement;
    budgetBtn.click();
    expect(window.location.search).toBe("?w=budget");
    expect(el(".shortlist-caption").textContent).toContain("Budget");
    expect(budgetBtn.getAttribute("aria-pressed")).toBe("true");

    // Tuning a slider updates URL to a custom triple.
    moveSlider(commuteSlider, 50);
    expect(window.location.search).toBe("?w=50,60,15");

    // Reset restores Balanced and clears URL query string.
    const resetBtn = el(".header-action-btn--reset") as HTMLButtonElement;
    expect(resetBtn.disabled).toBe(false);
    resetBtn.click();
    await route("demo", [h3Index, secondH3Index]);
    expect(window.location.search).toBe("");
    expect(resetBtn.disabled).toBe(true);
    expect(el(".shortlist-weights").hidden).toBe(false);
  });

  it("keeps what matters in the link and in saved searches until Reset", async () => {
    window.history.replaceState(null, "", "/?matters=quiet,parks");
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });
    await route("demo", [h3Index, secondH3Index]);
    expect(window.location.search).toBe("?matters=quiet,parks");

    el(".header-action-btn--saved").click();
    el(".saved-searches-form").dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
    el(".header-action-btn--reset").click();
    await route("demo", [h3Index, secondH3Index]);
    expect(window.location.search).toBe("");

    el(".header-action-btn--saved").click();
    el(".saved-searches-item__apply").click();
    await route("demo", [h3Index, secondH3Index]);
    expect(window.location.search).toBe("?matters=quiet,parks");
  });

  it("coerces w=safety to Balanced and hides Low crime when hasCrime is false", async () => {
    window.history.replaceState(null, "", "/?sort=best&w=safety");
    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
      hasCrime: false,
    });
    await route("demo", [h3Index, secondH3Index]);

    expect(window.location.search).toBe("?a=kings_cross");
    el(".shortlist-toggle").click();
    const safetyBtn = el(
      '[data-weight-preset="safety"]',
    ) as HTMLButtonElement;
    const balancedBtn = el(
      '[data-weight-preset="balanced"]',
    ) as HTMLButtonElement;
    expect(safetyBtn.hidden).toBe(true);
    expect(safetyBtn.disabled).toBe(true);
    expect(balancedBtn.getAttribute("aria-pressed")).toBe("true");
  });

  it("exports Top areas to CSV and copies Markdown table with brief button feedback", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const createObjectURL = vi.fn(() => "blob:shortlist-csv");
    const revokeObjectURL = vi.fn();
    const originalCreateObjectURL = Object.getOwnPropertyDescriptor(
      URL,
      "createObjectURL",
    );
    const originalRevokeObjectURL = Object.getOwnPropertyDescriptor(
      URL,
      "revokeObjectURL",
    );
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      writable: true,
      value: createObjectURL,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      writable: true,
      value: revokeObjectURL,
    });
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});

    try {
      // Say how far each office is from its preset.
      window.history.replaceState(null, "", "/?aw=6&couple=1&bw=12");
      await import("../src/main");
      const initReq = next("INIT");
      await reply({
        type: "INIT_READY",
        requestId: initReq.requestId,
        engineSource: "wasm",
        hasCrime: true,
      });
      await route("wasm", [h3Index, secondH3Index]);

      el(".shortlist-toggle").click();
      const csvBtn = el('[data-shortlist-export="csv"]') as HTMLButtonElement;
      const mdBtn = el('[data-shortlist-export="markdown"]') as HTMLButtonElement;
      expect(csvBtn.disabled).toBe(false);
      expect(mdBtn.disabled).toBe(false);

      csvBtn.click();
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(anchorClickSpy).toHaveBeenCalledTimes(1);
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:shortlist-csv");

      mdBtn.click();
      await vi.waitFor(() => expect(mdBtn.textContent).toBe("Copied"));
      expect(writeText).toHaveBeenCalledTimes(1);
      const copiedMd = (writeText.mock.calls[0] as unknown as [string])[0];
      expect(copiedMd).toContain(
        "### Top areas (King's Cross (6 min walk) + Canary Wharf (12 min walk)",
      );
      expect(copiedMd).toContain("Bad day (P90)");
      expect(copiedMd).toContain(
        "| Rank | Area | Commute (min) | Rent (GBP/mo) | Crime (/1k/yr) |",
      );

      vi.advanceTimersByTime(2000);
      await vi.waitFor(() => expect(mdBtn.textContent).toBe("Copy list"));
    } finally {
      if (originalCreateObjectURL) {
        Object.defineProperty(URL, "createObjectURL", originalCreateObjectURL);
      } else {
        Reflect.deleteProperty(URL, "createObjectURL");
      }
      if (originalRevokeObjectURL) {
        Object.defineProperty(URL, "revokeObjectURL", originalRevokeObjectURL);
      } else {
        Reflect.deleteProperty(URL, "revokeObjectURL");
      }
    }
  });

  it("saves, applies, and deletes named searches in localStorage and restores focus on Escape", async () => {
    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
      hasCrime: true,
    });
    await route("demo", [h3Index, secondH3Index]);

    // Configure non-default search: Bank, 45m cutoff, Best match + Budget preset.
    chooseOffice("Bank");
    await route("demo", [h3Index, secondH3Index]);

    const cutoffSlider = el("#cutoff-slider") as HTMLInputElement;
    moveSlider(cutoffSlider, 45);

    el(".shortlist-toggle").click();
    el('[data-weight-preset="budget"]').click();
    expect(window.location.search).toBe(
      "?cutoff=45&w=budget&a=bank_monument",
    );

    // Open Saved popover, save current search with custom name.
    const savedBtn = el(".header-action-btn--saved") as HTMLButtonElement;
    const popover = el("#saved-searches-popover");
    savedBtn.click();
    expect(savedBtn.getAttribute("aria-expanded")).toBe("true");
    expect(popover.hidden).toBe(false);

    const input = el(".saved-searches-form__input") as HTMLInputElement;
    input.value = "Bank Budget 45m";
    el(".saved-searches-form").dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
    expect(
      [...document.querySelectorAll(".saved-searches-item__name")].map(
        (n) => n.textContent,
      ),
    ).toEqual(["Bank Budget 45m"]);
    expect(window.localStorage.getItem("lcm.savedSearches.v1")).toContain(
      "Bank Budget 45m",
    );

    // Escape closes popover and restores focus to Saved button.
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", cancelable: true }),
    );
    expect(popover.hidden).toBe(true);
    expect(savedBtn.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(savedBtn);

    // Reset back to defaults.
    el(".header-action-btn--reset").click();
    await route("demo", [h3Index, secondH3Index]);
    expect(window.location.search).toBe("");

    // Re-open Saved popover and click saved item to restore URL state and recompute.
    savedBtn.click();
    el(".saved-searches-item__apply").click();
    await route("demo", [h3Index, secondH3Index]);
    expect(popover.hidden).toBe(true);
    expect(window.location.search).toBe(
      "?cutoff=45&w=budget&a=bank_monument",
    );

    // Re-open Saved popover and delete the saved search.
    savedBtn.click();
    el(".saved-searches-item__delete").click();
    expect(document.querySelectorAll(".saved-searches-item")).toHaveLength(0);
    expect(popover.hidden).toBe(false);
    expect(JSON.parse(window.localStorage.getItem("lcm.savedSearches.v1")!)).toEqual(
      [],
    );
  });

  const settle = () => new Promise((resolve) => setTimeout(resolve));
  const chooseBedrooms = (label: string) => {
    [...document.querySelectorAll<HTMLElement>("button")]
      .find(({ textContent }) => textContent === label)!
      .click();
    return settle();
  };

  let lastTrainRequests: Extract<WorkerRequest, { type: "LAST_TRAINS" }>[] = [];
  beforeEach(() => {
    lastTrainRequests = [];
  });

  /** Answer every request for area details, and return those for names. */
  async function answerDetails() {
    const asked: Extract<WorkerRequest, { type: "NEAREST_PLACES" }>[] = [];
    while (requests.length > 0) {
      if (requests[0]!.type === "LAST_TRAINS") {
        lastTrainRequests.push(next("LAST_TRAINS"));
        continue;
      }
      if (requests[0]!.type === "NEAREST_PLACES") {
        asked.push(next("NEAREST_PLACES"));
        continue;
      }
      const { requestId, h3Index: id, mode, trip, pinA, pinB } = next("EXPLAIN_HEX");
      const explanation = {
        ...engine.explainHex(id, mode, trip, pinA, pinB),
        neighbourhood: { parkWalkMins: 6 },
      };
      await reply({ type: "EXPLAIN_RESULT", requestId, explanation });
      await settle();
    }
    return asked;
  }

  /** Open one area and a comparison of two, then return requests for names. */
  async function openWithPlaces() {
    const hexes = [h3Index, secondH3Index];
    window.history.replaceState(null, "", `/?hex=${h3Index}&cmp=${hexes.join(",")}`);
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "wasm", hasPlaces: true });
    // The link opens the comparison, so it needs names straight away.
    const first = next("NEAREST_PLACES");
    await route("wasm", hexes);
    return [first, ...(await answerDetails())];
  }

  async function sendPlaces(requestId: number) {
    const place = (name: string) => ({ park: { name, lat: 51.5, lng: -0.16 } });
    await reply({
      type: "NEAREST_PLACES_RESULT",
      requestId,
      places: {
        [h3Index]: place("Hyde Park"),
        [secondH3Index]: place("Kew Gardens"),
      },
    });
    await settle();
  }

  /** Open an area with a link, up to the request for its last train home. */
  async function openWithLateTrains(query = "") {
    window.history.replaceState(null, "", `/?hex=${h3Index}${query}`);
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "wasm", hasLateTrains: true });
    await redrawLastTrains();
    // Look it up each time, as the details close while a new map loads.
    return () => el("#inspector-card .last-train");
  }

  /** Answer everything but last trains, which stay in `lastTrainRequests`. */
  async function redrawLastTrains() {
    while (requests.length > 0) {
      const { type } = requests[0]!;
      if (type === "SET_WALK_SPEED") requests.shift();
      else if (type === "LAST_TRAINS") lastTrainRequests.push(next(type));
      else if (type === "COMPUTE_ISOCHRONE") await route("wasm", [h3Index, secondH3Index]);
      else await answerDetails();
    }
  }

  async function sendLastTrain(leaveMins: number, asked = lastTrainRequests.at(-1)!) {
    const lastTrains = Object.fromEntries(asked.h3Indexes.map((id) => [id, { weeknight: { leaveMins } }]));
    await reply({ type: "LAST_TRAINS_RESULT", requestId: asked.requestId, lastTrains });
    await settle();
  }

  function choose(selector: string, value: string) {
    const menu = el(selector) as HTMLSelectElement;
    menu.value = value;
    menu.dispatchEvent(new Event("change", { bubbles: true }));
  }

  it("asks for last trains home once, and never shows one from old settings", async () => {
    const line = await openWithLateTrains();
    expect(line()).toBeNull();
    expect(lastTrainRequests.at(-1)).toMatchObject({
      h3Indexes: [h3Index],
      search: { maxAccessMins: 30 },
    });
    await sendLastTrain(1476);
    expect(line().textContent).toBe("Last weeknight train home: leave by about 00:35");

    // A redraw keeps the time without asking again.
    const count = lastTrainRequests.length;
    await chooseBedrooms("2-bed");
    expect(line()).not.toBeNull();
    expect(lastTrainRequests).toHaveLength(count);

    // A new limit on changes hides it until the new answer arrives.
    choose("#max-changes-select", "0");
    await redrawLastTrains();
    expect(line()).toBeNull();
    expect(lastTrainRequests.at(-1)!.search.maxChanges).toBe(0);
  });

  it("checks an open area again while the commute limit is dragged", async () => {
    await openWithLateTrains();
    const slider = el("#cutoff-slider") as HTMLInputElement;
    const drag = (mins: number) => {
      moveSlider(slider, mins);
      return (
        document.querySelector(".area-answer__limits") ??
        document.querySelector(".verdict-badge .sr-only")
      )?.textContent;
    };
    const mins = parseInt(el('.horizon-stat[aria-pressed="true"] strong').textContent!);
    expect(drag(90)).toMatch(/^Within your 90 min limit on a /);
    expect(drag(15)).toMatch(new RegExp(`^${mins - 15} min over your 15 min limit on a `));
  });

  it("drops a last train if the walking speed changed while it downloaded", async () => {
    const line = await openWithLateTrains("&speed=slower");
    const first = lastTrainRequests.at(-1)!;
    choose("#walk-speed-select", "faster");
    await sendLastTrain(1481, first);
    expect(line()?.hidden ?? true).toBe(true);

    // Going back to the slower speed must ask again, not use that answer.
    choose("#walk-speed-select", "slower");
    await redrawLastTrains();
    expect(line()).toBeNull();
    expect(lastTrainRequests.at(-1)).not.toBe(first);
    await sendLastTrain(1471);
    expect(line().textContent).toContain("00:30");

    choose("#walk-speed-select", "faster");
    await redrawLastTrains();
    expect(line()).toBeNull();
  });

  it("sends the walking speed before a linked comparison asks for last trains", async () => {
    const hexes = `${h3Index},${secondH3Index}`;
    window.history.replaceState(null, "", `/?cmp=${hexes}&speed=slower`);
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "wasm", hasLateTrains: true });
    expect(requests.slice(0, 2)).toMatchObject([
      { type: "SET_WALK_SPEED", walkSpeed: "slower" },
      { type: "LAST_TRAINS" },
    ]);
  });

  it("asks for a last train again after a failure", async () => {
    const line = await openWithLateTrains();
    const { requestId } = lastTrainRequests.at(-1)!;
    await reply({ type: "ERROR", requestId, message: "Offline" });
    await settle();
    await chooseBedrooms("2-bed");
    await redrawLastTrains();
    await sendLastTrain(1476);
    expect(line()).not.toBeNull();
  });

  it("names the first workplace, and adds last trains to an open comparison", async () => {
    const line = await openWithLateTrains(
      `&a=bank&couple=1&b=victoria&cmp=${h3Index},${secondH3Index}`,
    );
    const row = () => document.querySelector('[data-metric="last-train"]');
    expect(row()).toBeNull();
    await sendLastTrain(1476);
    expect(line().textContent).toBe("Last weeknight train home from Bank: leave by about 00:35");
    expect(row()!.textContent).toContain("00:35");
  });

  it("asks for the names of places once, and adds them without a redraw", async () => {
    const last = (await openWithPlaces()).at(-1)!;
    expect([...new Set(last.h3Indexes)].sort()).toEqual([h3Index, secondH3Index].sort());
    expect(document.querySelector(".place-figure")).toBeNull();
    await sendPlaces(last.requestId);
    expect(el("#inspector-card .place-figure").dataset.name).toBe("Hyde Park");
    expect(
      [...document.querySelectorAll('[data-metric="amenities"] td')].map(
        (cell) => cell.querySelector<HTMLElement>(".place-figure")?.dataset.name,
      ),
    ).toEqual(["Hyde Park", "Kew Gardens"]);

    // Redraw both panels: the names stay, and nothing is asked again.
    await chooseBedrooms("2-bed");
    expect(requests).toHaveLength(0);
    expect(document.querySelectorAll(".place-figure")).toHaveLength(3);
  });

  it("adds who lives nearby to open details and an open comparison once it arrives", async () => {
    let arrive!: (lookup: PeopleLookup) => void;
    setLoadPeople(() => new Promise((resolve) => (arrive = resolve)));
    onTestFinished(() => setLoadPeople(noPeople));
    await openWithPlaces();
    const details = () => document.querySelector('#inspector-card [data-section="people"]');
    const row = () => document.querySelector('[data-metric="people-adults"]');
    expect(el("#inspector-card").textContent).toContain("Park 6m");
    expect(document.querySelector('[data-metric="amenities"]')).not.toBeNull();
    expect([details(), row()]).toEqual([null, null]);

    arrive((id) => ({
      twenties: { value: id === h3Index ? 34 : 9, moreThanPct: 50 },
    }));
    await settle();
    expect(details()!.textContent).toContain("In their 20s34%");
    expect([...row()!.querySelectorAll("td")].map((cell) => cell.textContent)).toEqual([
      "34% / \u2014",
      "9% / \u2014",
    ]);

    // Another area shows its own figures, not the last one's.
    listeners.get("style.load")?.({});
    setClickedH3Index(secondH3Index);
    clickMap();
    await answerDetails();
    expect(details()!.textContent).toContain("In their 20s9%");
  });

  it("asks for names again at the next redraw after a failed download", async () => {
    const last = (await openWithPlaces()).at(-1)!;
    await reply({ type: "ERROR", requestId: last.requestId, message: "HTTP 503" });
    await settle();
    // Keep the plain figures, and don't retry in a loop.
    expect(requests).toHaveLength(0);
    expect(document.querySelector(".place-figure")).toBeNull();
    expect(el("#inspector-card").textContent).toContain("Park 6m");

    await chooseBedrooms("2-bed");
    const retry = next("NEAREST_PLACES");
    expect([...new Set(retry.h3Indexes)].sort()).toEqual(
      [h3Index, secondH3Index].sort(),
    );
    // Both panels were redrawn, but one request covers them.
    expect(requests).toHaveLength(0);
    await sendPlaces(retry.requestId);
    expect(document.querySelectorAll(".place-figure")).toHaveLength(3);
  });

  it("asks for names once when a pinned area is opened with the comparison closed", async () => {
    const last = (await openWithPlaces()).at(-1)!;
    await reply({ type: "ERROR", requestId: last.requestId, message: "HTTP 503" });
    await settle();
    el(".comparison-tray__close").click();
    el(".inspector-card__close").click();
    await settle();
    requests.length = 0;

    listeners.get("style.load")?.({});
    setClickedH3Index(secondH3Index);
    clickMap();
    await settle();
    const asked = await answerDetails();
    expect(asked.map(({ h3Indexes }) => h3Indexes)).toEqual([[secondH3Index]]);
    await sendPlaces(asked[0]!.requestId);
    expect(el("#inspector-card .place-figure").dataset.name).toBe("Kew Gardens");
    expect(requests).toHaveLength(0);
  });

  it("shares one school setting between area details, comparison, link, saved searches, and Reset", async () => {
    installPopovers();
    try {
      const hexes = [h3Index, secondH3Index];
      window.history.replaceState(
        null,
        "",
        `/?school=outstanding_any&hex=${h3Index}&cmp=${hexes.join(",")}`,
      );
      const answer = async () => {
        while (requests.length > 0) {
          const { requestId, h3Index: id, mode, trip, pinA, pinB } =
            next("EXPLAIN_HEX");
          const explanation = {
            ...engine.explainHex(id, mode, trip, pinA, pinB),
            neighbourhood: {
              schoolWalks: {
                good_any: 5,
                good_primary: 5,
                good_secondary: 8,
                outstanding_any: 14,
                outstanding_primary: 16,
                outstanding_secondary: id === h3Index ? null : 14,
              },
            },
          };
          await reply({ type: "EXPLAIN_RESULT", requestId, explanation });
          await new Promise((resolve) => setTimeout(resolve));
        }
      };
      const details = () => el(".school-figure").textContent;
      const comparison = () =>
        [...el('[data-metric="school-health"]').children].map(
          (cell) => cell.textContent,
        );
      const choose = (text: string) =>
        [...document.querySelectorAll<HTMLElement>(".school-options button")]
          .find(
            (button) =>
              button.textContent === text &&
              button.closest(".school-options")!.matches(":popover-open"),
          )!
          .click();

      await import("../src/main");
      const { requestId } = next("INIT");
      await reply({ type: "INIT_READY", requestId, engineSource: "demo" });
      await route("demo", hexes);
      await answer();
      expect(details()).toBe("School (Outstanding) 14m");
      expect(comparison()[0]).toBe("School (Outstanding) / GP / Hospital");

      // Change it from area details without asking the worker for anything.
      el("#inspector-card .school-options-btn").click();
      choose("Secondary");
      expect(requests).toHaveLength(0);
      expect(details()).toBe("School (Outstanding, secondary) none within 5\u00a0km");
      expect(comparison()).toEqual([
        "School (Outstanding, secondary) / GP / Hospital",
        "none within 5\u00a0km / \u2014 / \u2014",
        "14m / \u2014 / \u2014",
      ]);
      expect(window.location.search).toContain("school=outstanding_secondary");
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      expect(el("#inspector-card").hidden).toBe(false);
      expect(el("#comparison-tray").hidden).toBe(false);

      // Then from the comparison, which redraws under the open pop-out.
      el("#comparison-panel .school-options-btn").click();
      choose("Good or better");
      choose("Primary");
      expect(details()).toBe("School (Good+, primary) 5m");
      expect(comparison()[1]).toBe("5m / \u2014 / \u2014");
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));

      el(".header-action-btn--saved").click();
      el(".saved-searches-form").dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
      const reset = el(".header-action-btn--reset") as HTMLButtonElement;
      reset.click();
      await route("demo", hexes);
      expect(window.location.search).toBe("");
      expect(reset.disabled).toBe(true);

      el(".header-action-btn--saved").click();
      el(".saved-searches-item__apply").click();
      expect(window.location.search).toContain("school=good_primary");
      await route("demo", hexes);
      await answer();
      expect(details()).toBe("School (Good+, primary) 5m");
      expect(comparison()[0]).toBe("School (Good+, primary) / GP / Hospital");
    } finally {
      removePopovers();
    }
  });

  it("shares the office days and railcard between area details, comparison, Copy list, link, saved searches, and Reset", async () => {
    const hexes = [h3Index, secondH3Index];
    window.history.replaceState(
      null,
      "",
      `/?days=3&hex=${h3Index}&cmp=${hexes.join(",")}`,
    );
    const answer = async () => {
      while (requests.length > 0) {
        const { requestId, h3Index: id, mode, trip, pinA, pinB } =
          next("EXPLAIN_HEX");
        const ride = {
          ...{ routeName: "Victoria", mode: "tube" as const, viaStops: [] },
          ...{ fromStop: "Brixton", toStop: "Victoria", durationMins: 10 },
          ...{ cancelRatePct: 1, p90DelayMins: 2 },
        };
        const explanation = {
          ...engine.explainHex(id, mode, trip, pinA, pinB),
          legs: [ride],
          medianRent1BedGbp: 2000,
          neighbourhood: { councilTaxBandDGbp: 1200 },
        };
        await reply({ type: "EXPLAIN_RESULT", requestId, explanation });
        await new Promise((resolve) => setTimeout(resolve));
      }
    };
    const menu = (panel: string, name = "Days in the office") =>
      el(
        `${panel} .label-menu select[aria-label="${name}"]`,
      ) as HTMLSelectElement;
    const choose = (panel: string, value: string, name?: string) => {
      menu(panel, name).focus();
      menu(panel, name).value = value;
      menu(panel, name).dispatchEvent(new Event("change", { bubbles: true }));
    };
    const shown = () => [
      el(".cost-assumptions .label-menu > span").textContent,
      el(".tax-metric--travel .tax-metric__value").textContent,
      el(".verdict-tile__total").textContent!.replace(" total", "/mo"),
      el('[data-metric="travel"] .label-menu > span').textContent,
      el('[data-metric="travel"] .comparison-cell__value').textContent,
      el('[data-metric="est-total"] .comparison-cell__value').textContent,
    ];
    const costs = (days: string, travel: string, total: string) => [
      ...[days, `\u00a3${travel}/mo`, `\u00a3${total}/mo`],
      ...[days, `\u00a3${travel}/mo`, `\u00a3${total}/mo`],
    ];

    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "wasm" });
    await route("wasm", hexes);
    await answer();
    expect(shown()).toEqual(costs("3 days a week", "93.60", "2,194"));

    // Change it in either place without asking the worker for anything, and
    // keep the focus on the menu that was used.
    choose("#inspector-card", "1");
    expect(requests).toHaveLength(0);
    expect(shown()).toEqual(costs("1 day a week", "31.20", "2,131"));
    // The closed section says so too, as the menu is hidden inside it.
    expect(
      el('[data-section="cost"] .mv-cost-key[data-cost-part="travel"]').textContent,
    ).toBe("Travel \u00a331.20");
    expect(el('[data-section="cost"] .mv-cost-note').textContent).toBe(
      "1 day a week",
    );
    expect(window.location.search).toContain("days=1");
    expect(document.activeElement).toBe(menu("#inspector-card"));
    choose("#comparison-panel", "2");
    expect(requests).toHaveLength(0);
    expect(shown()).toEqual(costs("2 days a week", "62.40", "2,162"));
    expect(document.activeElement).toBe(menu("#comparison-panel"));
    // Describe the row without reading out every choice in the menu.
    expect(
      el('[data-metric="travel"] th').getAttribute("aria-label"),
    ).toBe("Travel (adult), 2 days a week, no railcard");

    // A railcard works the same way. The trip is at peak times, so only the
    // Disabled Persons Railcard cuts it: 3.60 becomes 2.35 each way.
    choose("#comparison-panel", "anytime", "Railcard");
    expect(shown()).toEqual(costs("2 days a week", "62.40", "2,162"));
    expect(el(".tax-metric--travel .tax-metric__meta").textContent).toBe(
      "Pay as you go, Zones 1-2 (no railcard saving)",
    );
    choose("#inspector-card", "disabled", "Railcard");
    expect(requests).toHaveLength(0);
    expect(shown()).toEqual(costs("2 days a week", "40.73", "2,141"));
    expect(menu("#comparison-panel", "Railcard").value).toBe("disabled");
    expect(document.activeElement).toBe(menu("#inspector-card", "Railcard"));
    expect(el('[data-section="cost"] .mv-cost-note').textContent).toBe(
      "2 days a week, with Disabled Persons Railcard",
    );
    expect(window.location.search).toContain("railcard=disabled");

    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    el('[data-shortlist-export="markdown"]').click();
    expect(writeText.mock.calls[0]![0].split("\n")[0]).toContain(
      "2 days a week",
    );

    el(".header-action-btn--saved").click();
    el(".saved-searches-form").dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
    el(".header-action-btn--reset").click();
    await route("wasm", hexes);
    expect(window.location.search).toBe("");

    el(".header-action-btn--saved").click();
    el(".saved-searches-item__apply").click();
    expect(window.location.search).toContain("days=2");
    expect(window.location.search).toContain("railcard=disabled");
    await route("wasm", hexes);
    await answer();
    expect(shown()).toEqual(costs("2 days a week", "40.73", "2,141"));
  });

  it("uses the limit on changes in the comparison, Top areas and Copy list", async () => {
    const hexes = [h3Index, secondH3Index];
    window.history.replaceState(null, "", `/?changes=1&cmp=${hexes.join(",")}`);
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "wasm" });
    await route("wasm", hexes);
    for (const id of hexes) {
      const request = next("EXPLAIN_HEX");
      expect([request.h3Index, request.maxChanges]).toEqual([id, 1]);
      const { mode, trip, pinA, pinB } = request;
      await reply({
        type: "EXPLAIN_RESULT",
        requestId: request.requestId,
        explanation: engine.explainHex(id, mode, trip, pinA, pinB),
      });
    }

    expect(el(".shortlist-drawer__subtitle").textContent).toContain(
      "up to 1 change",
    );
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    el('[data-shortlist-export="markdown"]').click();
    expect(writeText.mock.calls[0]![0].split("\n")[0]).toContain(
      "Up to 1 change",
    );
  });

  it("applies a saved late Saturday search as the default trip", async () => {
    localStorage.setItem(
      "lcm.savedSearches.v1",
      JSON.stringify([
        {
          id: "old",
          name: "Late Saturday",
          query: "?mode=sat_late&trip=evening&sat=0000&cutoff=45",
          savedAt: 1,
        },
      ]),
    );
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });
    await route();
    chooseTrip("evening");
    await route();

    el(".header-action-btn--saved").click();
    el(".saved-searches-item__apply").click();
    expect(window.location.search).toBe("?cutoff=45");
    await route();
    expect((el('select[aria-label="Trip"]') as HTMLSelectElement).value).toBe(
      "morning",
    );
    expect(kindsOfDay()).toEqual(["Scheduled", "Typical day", "Bad day*"]);
  });

  it("keeps session-only searches through later saves and deletes when storage is full", async () => {
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });
    await route();
    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new DOMException("QuotaExceededError");
      });
    const names = () =>
      [...document.querySelectorAll(".saved-searches-item__name")].map(
        (n) => n.textContent,
      );
    const save = (name: string) => {
      (el(".saved-searches-form__input") as HTMLInputElement).value = name;
      el(".saved-searches-form").dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    };

    el(".header-action-btn--saved").click();
    save("First");
    const note = el(".saved-searches-note");
    expect(note.hidden).toBe(false);
    expect(note.textContent).toContain("only last for this session");
    save("Second");
    expect(names()).toEqual(["Second", "First"]);

    el('[aria-label="Delete Second"]').click();
    expect(names()).toEqual(["First"]);
    expect(note.hidden).toBe(false);

    // A delete clears the warning once storage accepts changes again.
    save("Third");
    setItem.mockRestore();
    el('[aria-label="Delete Third"]').click();
    expect(note.hidden).toBe(true);
    expect(window.localStorage.getItem("lcm.savedSearches.v1")).toContain(
      "First",
    );
  });

  it("shows searches saved in another tab when Saved is reopened", async () => {
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });
    await route();
    el(".header-action-btn--saved").click();
    expect(document.querySelector(".saved-searches-item__apply")).toBeNull();
    el(".header-action-btn--saved").click();

    window.localStorage.setItem(
      "lcm.savedSearches.v1",
      JSON.stringify([{ id: "s1", name: "Other tab", query: "", savedAt: 1 }]),
    );
    el(".header-action-btn--saved").click();
    expect(el(".saved-searches-item__name").textContent).toBe("Other tab");
  });

  const storeSearch = (query: string) =>
    window.localStorage.setItem(
      "lcm.savedSearches.v1",
      JSON.stringify([{ id: "s1", name: "Stored", query, savedAt: 1 }]),
    );
  const applyStoredSearch = () => {
    el(".header-action-btn--saved").click();
    const applyBtn = el(".saved-searches-item__apply");
    applyBtn.focus();
    applyBtn.click();
  };

  it("collapses Top areas when an applied search opens the comparison", async () => {
    storeSearch(`?cmp=${h3Index},${secondH3Index}`);
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });
    await route("demo", [h3Index, secondH3Index]);
    el(".shortlist-toggle").click();
    expect(el("#shortlist-drawer").hidden).toBe(false);

    applyStoredSearch();
    await route("demo", [h3Index, secondH3Index]);
    expect(el("#comparison-panel").hidden).toBe(false);
    expect(el("#shortlist-drawer").hidden).toBe(true);
    expect(document.activeElement).toBe(el(".header-action-btn--saved"));
  });

  it("opens a search saved with the old Soho / Mayfair preset as Mayfair", async () => {
    storeSearch("?a=soho_mayfair");
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });
    await route();

    applyStoredSearch();
    expect(next("COMPUTE_ISOCHRONE").payload.pinA.hubId).toBe("mayfair");
    expect(window.location.search).toBe("?a=mayfair");
    expect(workplaceBox()!.value).toBe("Mayfair");
  });

  it("falls back when an applied search needs crime or cycling data that is missing", async () => {
    storeSearch("?access=cycle&overlay=crime&maxCrime=50&sort=commute&w=safety");
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId,
      engineSource: "demo",
      hasCrime: false,
      hasCycles: false,
    });
    await route("demo", [h3Index, secondH3Index]);

    applyStoredSearch();
    expect(window.location.search).toBe("?sort=commute");
    expect(requests[0]).toMatchObject({
      type: "COMPUTE_ISOCHRONE",
      payload: { accessMode: "walk" },
    });
    await route("demo", [h3Index, secondH3Index]);
    expect(
      el('[data-weight-preset="balanced"]').getAttribute("aria-pressed"),
    ).toBe("true");
    expect(document.querySelectorAll(".shortlist-row")).toHaveLength(2);
  });

  it("moves focus to the Filters chip when a search is applied on mobile", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 768px)",
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    storeSearch("?cutoff=45");
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "demo" });
    await route();
    const filtersChip = el('[data-mobile-chip="filters"]');
    filtersChip.click();
    expect(filtersChip.getAttribute("aria-expanded")).toBe("true");

    applyStoredSearch();
    await route();
    expect(window.location.search).toBe("?cutoff=45");
    expect(filtersChip.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(filtersChip);
  });

  it("resets only active filter chips on Reset all while preserving Workplace A, selection, overlay, and lastSearch", async () => {
    const storedBefore = "?a=kings_cross";
    window.localStorage.setItem(
      LAST_SEARCH_STORAGE_KEY,
      JSON.stringify({ query: storedBefore }),
    );
    const fullQuery =
      `?mode=p50&trip=evening&pm=1800&cutoff=45&access=walk,drive&walk=25&speed=faster` +
      `&changes=0&buses=0&highspeed=0&beds=2&rent=1800&maxCrime=60&maxTotal=2200` +
      `&maxPark=10&maxNo2=18&school=good_primary&days=4&railcard=anytime&parking=5` +
      `&sort=rent&w=budget&matters=quiet,parks&overlay=rent&lines=1` +
      `&aw=6&a=canary_wharf&couple=1&bw=4&b=bank_monument` +
      `&hex=${h3Index}&cmp=${h3Index},${secondH3Index}`;
    window.history.replaceState(null, "", `/${fullQuery}`);

    await import("../src/main");
    listeners.get("style.load")?.({});
    const { requestId } = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId,
      engineSource: "wasm",
      hasBuses: true,
      hasHighSpeed: true,
      hasCrime: true,
      hasCycles: true,
      hasDrives: true,
    });
    await reply({ type: "BUSES_READY", available: true });
    expect(next("SET_WALK_SPEED").walkSpeed).toBe("faster");
    await route("wasm", [h3Index, secondH3Index]);

    expect(workplaceBox("A")!.value).toBe("Canary Wharf");
    expect(workplaceBox("B")!.value).toBe("Bank");
    expect(document.querySelectorAll(".active-chip").length).toBeGreaterThan(5);
    expect(selectedHexOnMap()).toBe(h3Index);

    // Clear any background area-explanation requests queued on startup.
    requests.length = 0;

    const resetAllBtn = el(".active-chips__reset") as HTMLButtonElement;
    resetAllBtn.focus();
    resetAllBtn.click();

    // Every active filter chip disappears in one batched recompute.
    expect(document.querySelector(".active-chips")).toBeNull();
    expect(document.activeElement).toBe(workplaceBox("A"));

    expect(next("SET_WALK_SPEED").walkSpeed).toBe("normal");
    const recompute = next("COMPUTE_ISOCHRONE");
    expect(recompute.payload).toMatchObject({
      mode: "p90",
      trip: "morning",
      morningArriveMins: 9 * 60,
      eveningDepartMins: 17 * 60 + 30,
      maxCutoffMins: 60,
      accessMode: "walk",
      maxAccessMins: 30,
      maxChanges: null,
      includeBuses: true,
      includeHighSpeed: true,
      pinA: { hubId: "canary_wharf" },
      pinB: null,
    });
    expect(recompute.payload.pinA.officeWalkMins).toBeUndefined();

    const result = engine.computeIsochrone(recompute.payload);
    await reply({
      type: "ISOCHRONE_RESULT",
      payload: {
        ...result,
        engineSource: "wasm",
        cells: result.cells.filter(
          (cell) => cell.h3Index === h3Index || cell.h3Index === secondH3Index,
        ),
      },
    });

    // Workplace A, selection, comparison, overlay, non-chip settings, and lastSearch survive.
    expect(workplaceBox("A")!.value).toBe("Canary Wharf");
    expect(workplaceBox("B")).toBeNull();
    expect(selectedHexOnMap()).toBe(h3Index);
    const params = new URLSearchParams(window.location.search);
    expect(params.get("a")).toBe("canary_wharf");
    expect(params.get("aw")).toBeNull();
    expect(params.get("couple")).toBeNull();
    expect(params.get("b")).toBeNull();
    expect(params.get("cutoff")).toBeNull();
    expect(params.get("rent")).toBeNull();
    expect(params.get("beds")).toBeNull();
    expect(params.get("maxTotal")).toBeNull();
    expect(params.get("maxPark")).toBeNull();
    expect(params.get("maxNo2")).toBeNull();
    expect(params.get("changes")).toBeNull();
    expect(params.get("buses")).toBeNull();
    expect(params.get("highspeed")).toBeNull();
    expect(params.get("lines")).toBeNull();
    expect(params.get("access")).toBeNull();
    expect(params.get("walk")).toBeNull();
    expect(params.get("speed")).toBeNull();
    expect(params.get("parking")).toBeNull();
    expect(params.get("matters")).toBeNull();
    expect(params.get("mode")).toBeNull();
    expect(params.get("trip")).toBeNull();
    expect(params.get("pm")).toBeNull();
    // Preserved non-chip state:
    expect(params.get("overlay")).toBe("rent");
    expect(params.get("school")).toBe("good_primary");
    expect(params.get("days")).toBe("4");
    expect(params.get("railcard")).toBe("anytime");
    expect(params.get("sort")).toBe("rent");
    expect(params.get("w")).toBe("budget");
    expect(params.get("maxCrime")).toBe("60");
    expect(params.get("hex")).toBe(h3Index);
    expect(params.get("cmp")).toBe(`${h3Index},${secondH3Index}`);
    expect(readLastSearch()).toBe(storedBefore);
    expect(window.history.state?.isOwn).not.toBe(true);

    // Header Reset still performs the full reset and clears lastSearch.
    requests.length = 0;
    const headerResetBtn = el(".header-action-btn--reset") as HTMLButtonElement;
    expect(headerResetBtn.disabled).toBe(false);
    headerResetBtn.click();
    const fullResetReq = next("COMPUTE_ISOCHRONE");
    expect(fullResetReq.payload.pinA.hubId).toBe("kings_cross");
    expect(window.location.search).toBe("");
    expect(selectedHexOnMap()).toBe("");
    expect(readLastSearch()).toBeNull();
  });

  it("keeps restored lastSearch populated on Reset all while header Reset clears it", async () => {
    window.localStorage.setItem(
      LAST_SEARCH_STORAGE_KEY,
      JSON.stringify({
        query: "?cutoff=45&rent=1800&overlay=rent&a=canary_wharf",
      }),
    );
    await import("../src/main");
    const { requestId } = next("INIT");
    await reply({ type: "INIT_READY", requestId, engineSource: "wasm" });
    await route("wasm", [h3Index, secondH3Index]);

    expect(workplaceBox("A")!.value).toBe("Canary Wharf");
    expect(document.querySelectorAll(".active-chip")).toHaveLength(2);

    el(".active-chips__reset").click();
    expect(document.querySelector(".active-chips")).toBeNull();
    expect(workplaceBox("A")!.value).toBe("Canary Wharf");
    expect(readLastSearch()).toBe("?overlay=rent&a=canary_wharf");

    el(".header-action-btn--reset").click();
    expect(readLastSearch()).toBeNull();
    expect(workplaceBox("A")!.value).toBe("King's Cross");
  });
});
