// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { findWorst, listLosses } from "../src/ui/backupText";
import { buildTflStatusSnapshot, parseTflStatusResponse } from "../src/ui/tflStatus";
import { createComparisonPanel } from "../src/ui/comparison/panel";
import type {
  BackupJourney,
  Backups,
  HexExplanation,
  ResolvedPin,
  RouteLeg,
  ScheduledJourney,
  WeekdayTrip,
  WorkplaceBackups,
} from "../src/worker/types";
import { TestCard } from "./areaCard";

const ride = (routeName: string, mode: RouteLeg["mode"] = "tube"): RouteLeg => ({
  ...{ routeName, mode, fromStop: "Brixton", toStop: "Oxford Circus" },
  ...{ durationMins: 20, cancelRatePct: 1, p90DelayMins: 4 },
});
const VICTORIA = ride("Victoria line to Walthamstow Central");
const JUBILEE = ride("Jubilee line to Stratford");
const journey = (mins: number | null, more: Partial<ScheduledJourney> = {}) => ({
  ...{ mins, dayMins: mins ?? Infinity, legs: [VICTORIA], stationName: "Brixton", walkMins: 4 },
  ...{ officeStationName: "Oxford Circus", officeWalkMins: 0, accessMode: "walk" as const },
  ...(mins !== null && { leaveArriveMins: [540 - mins, 540] as const }),
  ...more,
});
const without = (
  mins: number | null,
  lossMins: number,
  more: Partial<BackupJourney> = {},
): BackupJourney => ({
  ...journey(mins, { legs: [ride("Northern line to Morden")] }),
  ...{ service: "Victoria line", lossMins, ...more },
});
const workplace = (...backups: BackupJourney[]): WorkplaceBackups => ({
  main: journey(27, { legs: [VICTORIA, JUBILEE] }),
  backups,
});

describe("what a line stopping costs", () => {
  const describeFirst = (
    backup: BackupJourney,
    { trip = "morning", at }: { trip?: WeekdayTrip; at?: number } = {},
  ) => {
    const tripMins = at ?? (trip === "morning" ? 540 : 1050);
    const edge = trip === "morning" ? 360 : 1350;
    const { time, change } = listLosses(workplace(backup), edge, trip, tripMins)[0]!;
    return [time, change].filter(Boolean).join(", ");
  };

  it.each([
    ["Victoria line to Brixton", "without the Victoria line"],
    ["DLR to Bank DLR", "without the DLR"],
    ["Mildmay to Stratford", "without the Mildmay line"],
    ["Gatwick Express to Gatwick Airport", "without the Gatwick Express"],
    ["Thameslink to Bedford", "without Thameslink"],
    ["Tram to Wimbledon Tram", "without the tram"],
    ["Bus 73", "without bus 73"],
  ])("names %s in a sentence", (routeName, words) => {
    const one = { main: journey(27, { legs: [ride(routeName)] }), backups: [] };
    expect(listLosses(one, 360, "morning", 540)[0]).toMatchObject({
      ...{ without: words, time: "About as long" },
    });
  });

  it("lists each service on the journey once, in order", () => {
    const one = {
      main: journey(27, { legs: [VICTORIA, { ...ride("Transfer"), mode: undefined }, JUBILEE, VICTORIA] }),
      backups: [without(38, 11)],
    };
    expect(listLosses(one, 360, "morning", 540).map((loss) => loss.without)).toEqual([
      "without the Victoria line",
      "without the Jubilee line",
    ]);
  });

  it("says how much longer it takes, or when to leave if that matters more", () => {
    expect(describeFirst(without(38, 11))).toBe("38 min, 11 longer");
    // It is 5 minutes quicker, but leaves 18 sooner.
    expect(describeFirst(without(22, 13))).toBe("22 min, leaving 18 min sooner");
    expect(describeFirst(without(28, 5))).toBe("28 min, leaving 5 min sooner");
    const evening = { trip: "evening" } as const;
    expect(describeFirst(without(22, 13), evening)).toBe("22 min, getting home 18 min later");
  });

  it("says when only the backup needs a car", () => {
    const drive = { accessMode: "drive" } as const;
    expect(describeFirst(without(22, -5, drive))).toBe("22 min, driving to the station");
    expect(describeFirst(without(38, 11, drive), { trip: "evening" })).toBe(
      "38 min, 11 longer, driving from the station",
    );
    const both = { main: { ...workplace().main, ...drive }, backups: [without(38, 11, drive)] };
    expect(listLosses(both, 360, "morning", 540)[0]!.change).toBe("11 longer");
  });

  it("doubts a missing or slow way near the edge of the timetable", () => {
    const none = without(null, Infinity);
    expect(describeFirst(none)).toBe("No other way within your limits");
    expect(describeFirst(none, { trip: "evening" })).toBe("No other way within your limits");
    // Allow for a journey half an hour longer than the usual 27 minutes.
    expect(describeFirst(none, { at: 360 + 87 })).toBe("Not certain");
    expect(describeFirst(none, { at: 360 + 88 })).toBe("No other way within your limits");
    expect(describeFirst(none, { trip: "evening", at: 1350 - 87 })).toBe("Not certain");
    expect(describeFirst(without(80, 53), { at: 470 })).toBe("At most 80 min, 53 longer");
    expect(describeFirst(without(80, 53), { at: 471 })).toBe("80 min, 53 longer");
    expect(describeFirst(without(32, 5), { at: 390 })).toBe("At most 32 min, 5 longer");
    // A few minutes more needs no missing train to explain it.
    expect(describeFirst(without(31, 4), { at: 390 })).toBe("31 min, 4 longer");
  });

  it("finds the worst, with no way at all above one that isn't certain", () => {
    const find = (...backups: BackupJourney[][]) =>
      findWorst(
        backups.map((some) => listLosses(workplace(...some), 360, "morning", 540)),
      );
    const jubilee = (mins: number | null, lossMins: number) =>
      without(mins, lossMins, { service: "Jubilee line" });
    expect(find([])).toBeUndefined();
    expect(find([without(38, 11), jubilee(40, 13)])).toMatchObject({
      ...{ without: "without the Jubilee line", workplace: "" },
    });
    expect(find([without(38, 11)], [jubilee(null, Infinity)])).toMatchObject({
      ...{ time: "No other way within your limits", workplace: "B: " },
    });
    const [certain] = listLosses(workplace(without(null, Infinity)), 360, "morning", 540);
    const [doubtful] = listLosses(workplace(without(null, Infinity)), 360, "morning", 420);
    expect(findWorst([[doubtful!, certain!]])!.isDoubtful).toBe(false);
  });
});

const PIN: ResolvedPin = {
  ...{ lng: -0.14, lat: 51.51, label: "Oxford Circus" },
  ...{ snappedStationId: "oxford_circus", snappedStationName: "Oxford Circus" },
  snapWalkMins: 0,
};
const HEX = "89194ad1683ffff";
const DETAILS = {
  ...{ h3Index: HEX, bestStationName: "Brixton", walkMins: 4, accessMode: "walk" },
  ...{ scheduledMins: 27, p50Mins: 29, p90Mins: 35, medianRentGbp: 1850 },
  legs: [VICTORIA, JUBILEE],
  ...{ degradationDriver: "", reliabilityNotice: "" },
} as unknown as HexExplanation;

describe("the section in the area details", () => {
  const root = document.createElement("aside");
  let card: TestCard | undefined;
  afterEach(() => {
    card?.dispose();
    card = undefined;
  });
  function show(
    backups: Backups | null | undefined,
    {
      details = {} as Partial<HexExplanation>,
      trip = "morning" as WeekdayTrip,
      pinB = null as ResolvedPin | null,
      source = "wasm" as "wasm" | "demo",
      status = undefined as number | undefined,
      am = 540,
    } = {},
  ) {
    card ??= new TestCard(root, () => {});
    card.change({ backups });
    const lines = status && [
      {
        ...{ name: "Victoria", modeName: "tube" },
        lineStatuses: [{ statusSeverity: status, statusSeverityDescription: "Part Suspended" }],
      },
    ];
    card.render(
      { ...DETAILS, ...details },
      ...(["p90", trip, PIN, pinB, source, { morningArriveMins: am }] as const),
      ...([undefined, undefined, undefined] as const),
      lines ? buildTflStatusSnapshot(parseTflStatusResponse(lines)).byLine : undefined,
    );
    const fold = root.querySelector<HTMLDetailsElement>('[data-section="backups"]');
    return {
      fold,
      line: fold?.querySelector(".fold__line")!.textContent,
      value: fold?.querySelector(":scope > summary > .fold__value")!.textContent,
      body: fold?.querySelector(".fold__body")!.textContent,
      note: fold?.querySelector(".fold__info")?.getAttribute("aria-description"),
      titles: [...(fold?.querySelectorAll("h5, h6") ?? [])].map(
        (title) => `${title.tagName} ${title.textContent}`,
      ),
      ways: [...(fold?.querySelectorAll<HTMLElement>(".backup") ?? [])],
      costs: [...(fold?.querySelectorAll(".backup__extra") ?? [])].map((cost) =>
        [...cost.childNodes].map((part) => part.textContent),
      ),
      pointer: root.querySelector(".normal-route")?.textContent,
      stations: [...root.querySelectorAll('[data-section="journey"] .other-station')],
    };
  }
  const answer = (...workplaces: WorkplaceBackups[]): Backups => ({
    ...{ workplaces, edgeMins: 360 },
  });

  it("starts closed after delays, and sums up the worst", () => {
    const { fold, line, value, titles, costs } = show(answer(workplace(without(38, 11))));
    expect(fold!.open).toBe(false);
    expect(fold!.previousElementSibling).toBe(root.querySelector('[data-section="reliability"]'));
    expect(line).toBe("Without the Victoria line\u2192Northern");
    expect(value).toBe("38m (+11m)");
    expect(titles).toEqual(["H5 Without the Victoria line", "H5 Without the Jubilee line"]);
    expect(costs).toEqual([["11 min longer", "38 min"], ["About as long"]]);
    const none = show(answer(workplace(without(null, Infinity))));
    expect(none.line).toBe("Without the Victoria line \u2192 No other way within your limits");
    expect(none.value).toBe("No route");
    expect(none.fold!.querySelector("ol")).toBeNull();
    expect(show(answer(workplace())).line).toBe("Another way takes about as long");
  });

  it.each<[string, BackupJourney, Parameters<typeof show>[1], string[]]>([
    ["leaves sooner", without(22, 13), {}, ["Leaving 18 min sooner", "22 min"]],
    [
      ...(["needs a car", without(38, 11, { accessMode: "drive" })] as const),
      ...([{}, ["11 min longer", "38 min, driving to the station"]] as const),
    ],
    [
      ...(["needs only a car", without(22, -5, { accessMode: "drive" })] as const),
      ...([{}, ["Driving to the station", "22 min"]] as const),
    ],
    ["is not certain", without(80, 53), { am: 470 }, ["At most 53 min longer", "80 min"]],
    ["does not exist", without(null, Infinity), {}, ["No other way within your limits"]],
  ] as [string, BackupJourney, Parameters<typeof show>[1], string[]][])(
    "leads with what matters about a way that %s",
    (_, backup, options, cost) => {
      expect(show(answer(workplace(backup)), options).costs[0]).toEqual(cost);
    },
  );

  it("folds each way, and keeps an open one open until another area", async () => {
    const some = answer(workplace(without(38, 11)));
    const first = () => show(some).ways[0] as HTMLDetailsElement;
    expect(show(some).ways.map(({ tagName }) => tagName)).toEqual(["DETAILS", "DIV"]);
    expect(first().open).toBe(false);
    first().open = true;
    await vi.waitFor(() => expect(first().open).toBe(true));
    await new Promise((resolve) => setTimeout(resolve));
    // The ways go while new ones are found, such as for another time.
    expect(show(undefined).ways).toEqual([]);
    expect(first().open).toBe(true);
    const other = { h3Index: "89194adb463ffff" };
    expect((show(some, { details: other }).ways[0] as HTMLDetailsElement).open).toBe(false);
  });

  it("marks a line in trouble on a way that is closed", () => {
    const legs = [VICTORIA, VICTORIA];
    const some = answer(workplace(without(38, 11, { legs, service: "Jubilee line" })));
    const readBadges = (status: number) =>
      [...show(some, { status }).ways[1]!.querySelectorAll("summary .leg-live-badge")].map(
        (badge) => badge.textContent,
      );
    expect(readBadges(3)).toEqual(["Victoria line: Part Suspended"]);
    expect(readBadges(10)).toEqual([]);
  });

  describe("another station", () => {
    const by = (mins: number, lossMins: number, more: Partial<ScheduledJourney> = {}) => ({
      ...workplace(),
      otherStation: {
        ...{ ...journey(mins, { stationName: "Stockwell" }), dayMins: mins + 5, lossMins },
        ...more,
      },
    });
    const read = (...args: Parameters<typeof show>) =>
      show(...args).stations.map((one) => one.querySelector("summary")?.textContent);

    it.each<[string, WorkplaceBackups, Parameters<typeof show>[1], string]>([
      ["takes longer", by(26, 4), {}, "Or walk to Stockwell: 31 min, 4 longer"],
      ["leaves sooner", by(23, 8), {}, "Or walk to Stockwell: 28 min, leaving 8 min sooner"],
      ["costs nothing", by(22, 0), {}, "Or walk to Stockwell: 27 min, about as long"],
      [
        ...(["is a drive home", by(23, 8, { accessMode: "drive" })] as const),
        ...([{ trip: "evening" }, "Or drive from Stockwell: 28 min, getting home 8 min later"] as const),
      ],
      [
        ...(["is near the start of the timetable", by(27, 5)] as const),
        ...([{ am: 420 }, "Or walk to Stockwell: at most 32 min, 5 longer"] as const),
      ],
    ])("offers one that %s", (_, one, options, text) => {
      expect(read(answer(one), options)).toEqual([text]);
    });

    it("opens to its steps, and closes for another area", () => {
      const { stations } = show(answer(by(26, 4)));
      const details = stations[0]!.querySelector("details")!;
      expect(details.open).toBe(false);
      details.open = true;
      expect([...details.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
        "Walk to Stockwell4 min",
        "TubeVictoria lineto Walthamstow Central20 minBrixton \u2192 Oxford Circus",
      ]);
      const other = { h3Index: "89194adb463ffff" };
      const next = show(answer(by(26, 4)), { details: other }).stations[0]!;
      expect(next.querySelector("details")!.open).toBe(false);
    });

    it("keeps an empty line for it, but none without a train or in the demo", () => {
      for (const backups of [undefined, null, answer(workplace())]) {
        const { stations } = show(backups);
        expect(stations.map((one) => one.childElementCount)).toEqual([0]);
      }
      expect(show(undefined, { details: { legs: [] } }).stations).toEqual([]);
      expect(show(answer(by(26, 4)), { source: "demo" }).stations).toEqual([]);
    });

    it("shows under the workplace that it is for", () => {
      const pinB = { ...PIN, label: "Bank" };
      const details = { pinBLegs: [JUBILEE] };
      const { stations } = show(answer(workplace(), by(26, 4)), { pinB, details });
      expect(stations.map((one) => one.childElementCount)).toEqual([0, 1]);
      expect(stations[1]!.closest("section")!.textContent).toMatch(/^Workplace B: Bank/);
      // The other workplace has no route, so its part has no line at all.
      const none = { main: journey(null, { legs: [] }), backups: [] };
      const missing = show(answer(by(26, 4), none), { pinB, details: { pinBLegs: [] } });
      expect(missing.stations.map((one) => one.childElementCount)).toEqual([1]);
    });
  });

  it("draws the other way in steps, without its delays", () => {
    const transfer = { ...ride("Transfer"), mode: undefined, durationMins: 3 };
    const legs = [ride("Northern line to Morden"), transfer];
    const { fold } = show(answer(workplace(without(38, 11, { legs }))));
    const [entry, similar] = fold!.querySelectorAll(".backup");
    expect(entry!.querySelector(".leave-arrive")!.textContent).toBe(
      "Leave 08:22, arrive 09:00 with no delays",
    );
    expect([...entry!.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
      "Walk to Brixton4 min",
      "TubeNorthern lineto Morden20 minBrixton \u2192 Oxford Circus",
      "Transfer3 min",
    ]);
    expect(similar!.querySelector("ol")).toBeNull();
    expect(root.querySelector('[data-section="journey"] .leg-item__metrics')).not.toBeNull();
  });

  it("draws the way home from work to the station, then the walk", () => {
    const { fold } = show(answer(workplace(without(38, 11))), { trip: "evening" });
    const steps = [...fold!.querySelectorAll(".backup li")].map((li) => li.textContent);
    expect(steps).toEqual([
      "TubeNorthern lineto Morden20 minBrixton \u2192 Oxford Circus",
      "Walk home from Brixton4 min",
    ]);
  });

  it("says which of two workplaces each part is for", () => {
    const walk = { main: journey(12, { legs: [] }), backups: [] };
    const pinB = { ...PIN, label: "Bank" };
    const { line, value, titles, body } = show(answer(workplace(without(38, 11)), walk), {
      ...{ pinB, details: { pinBLegs: [] } },
    });
    expect(line).toBe("A: Without the Victoria line\u2192Northern");
    expect(value).toBe("38m (+11m)");
    expect(titles).toEqual([
      "H5 Workplace A: Oxford Circus",
      "H6 Without the Victoria line",
      "H6 Without the Jubilee line",
      "H5 Workplace B: Bank",
    ]);
    expect(body).toContain("Workplace B: BankThis journey uses no trains or buses.");
  });

  it("tells a missing route from a walk", () => {
    const pinB = { ...PIN, label: "Bank" };
    const missing = { legs: [], bestStationName: undefined, walkMins: undefined };
    const { line, body } = show(undefined, { details: missing });
    expect([line, body]).toEqual(["No route available", "No route available."]);
    // With two workplaces, the missing one counts even if the other is a walk.
    const both = { ...missing, pinAWalkMins: 9, pinBLegs: [] };
    expect(show(undefined, { pinB, details: both }).line).toBe("No route available");

    const none = { main: journey(null, { legs: [] }), backups: [] };
    const one = show(answer(workplace(without(38, 11)), none), {
      ...{ pinB, details: { ...missing, legs: [VICTORIA], pinBLegs: [] } },
    });
    expect(one.body).toMatch(/Workplace B: BankNo route available\.$/);
    expect(one.line).toBe("A: Without the Victoria line\u2192Northern");
    expect(one.value).toBe("38m (+11m)");
  });

  it("says why it isn't certain near the start of the timetable", () => {
    const early = show(answer(workplace(without(null, Infinity))), { am: 420 });
    expect(early.line).toBe("Without the Victoria line \u2192 Not certain");
    expect(early.value).toBe("Not certain");
    expect(early.note).toContain("timetable starts at 06:00, so a quicker way may be missing.");
    expect(early.body).not.toContain("06:00");
    expect(show(answer(workplace(without(null, Infinity)))).note).not.toContain("06:00");
  });

  it("says why it isn't certain near the end of the timetable, going home", () => {
    const late = { ...answer(workplace(without(null, Infinity))), edgeMins: 1100 };
    const { line, value, body, note } = show(late, { trip: "evening" });
    expect(line).toBe("Without the Victoria line \u2192 Not certain");
    expect(value).toBe("Not certain");
    expect(note).toContain("timetable ends at 18:20, so a quicker way may be missing.");
    expect(body).not.toContain("18:20");
  });

  it("keeps its height while it looks again", () => {
    const height = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(200);
    const getHeight = ({ fold }: ReturnType<typeof show>) =>
      fold!.querySelector<HTMLElement>(".fold__body")!.style.minHeight;
    expect(getHeight(show(answer(workplace(without(38, 11)))))).toBe("");
    expect(getHeight(show(undefined))).toBe("200px");
    height.mockRestore();
  });

  it("holds its place while it loads, and says if it has nothing to show", () => {
    expect(show(undefined).line).toBe("Loading\u2026");
    expect(show(undefined, { details: { loading: true, legs: [] } }).line).toBe("Loading\u2026");
    expect(show(null).line).toBe("Couldn't look for other ways");
    expect(show(undefined, { details: { legs: [] } }).line).toBe(
      "This journey uses no trains or buses",
    );
    expect(show(null, { source: "demo" }).fold).toBeNull();
  });

  it("points to it only while a line on the journey has stopped or nearly has", () => {
    const some = answer(workplace(without(38, 11)));
    const now = "Victoria line: part suspended now. See 'If a line stops' below.";
    for (const status of [2, 3, 6]) expect(show(some, { status }).pointer).toBe(now);
    // Good service, minor delays, part closed as planned, and closed for the night.
    for (const status of [10, 9, 5, 20]) expect(show(some, { status }).pointer).toBeUndefined();
    expect(show(some, { status: 3, details: { legs: [JUBILEE] } }).pointer).toBeUndefined();
    expect(show(null, { status: 3 }).pointer).toBeUndefined();
    // The demo has no such section to point to.
    expect(show(some, { status: 3, source: "demo" }).pointer).toBeUndefined();
  });
});

it("compares the worst loss of each area", () => {
  const root = document.createElement("aside");
  const known = new Map<string, Backups | null>();
  const noop = () => {};
  const panel = createComparisonPanel(root, {
    ...{ onSelectHex: noop, onRemoveHex: noop, onClearAll: noop, onToggleOpen: noop },
    getBackups: (id) => known.get(id),
  });
  const ids = ["89194ad1683ffff", "89194ad11d7ffff", "89194adb463ffff"];
  const ridesRequest = { numStops: 1, rides: [] };
  const compare = (rides = true, trip: WeekdayTrip = "morning") => {
    panel.update({
      ...{ comparedHexIds: ids, cells: [], open: true, activeMode: "p90", trip },
      comparedExplanations: Object.fromEntries(
        ids.map((h3Index) => [h3Index, { ...DETAILS, h3Index, ...(rides && { ridesRequest }) }]),
      ),
      times: { morningArriveMins: 540, eveningDepartMins: 1300 },
      ...{ rentBedrooms: "1bed", maxRentGbp: 4000, coupleMode: false, engineSource: "wasm" },
      ...{ pinALabel: "A", pinBLabel: "B", selectedHexId: null, inspectorOpen: false },
      loading: false,
    } as Parameters<typeof panel.update>[0]);
    return [...root.querySelectorAll('[data-metric="backups"] td')].map(
      (cell) => cell.textContent + (cell.matches(".is-best") ? " (best)" : ""),
    );
  };
  const set = (id: number, ...workplaces: WorkplaceBackups[]) =>
    known.set(ids[id]!, { workplaces, edgeMins: 360 });

  known.set(ids[1]!, null);
  set(2, workplace());
  // The empty second line keeps the row from growing.
  expect(compare()).toEqual(["\u2026\u00a0", "Not known", "About as long"]);
  set(0, workplace(without(22, 13)));
  set(1, workplace(without(38, 11)));
  set(2, workplace(), workplace(without(null, Infinity)));
  expect(compare()).toEqual([
    "Leaving 18 min sooner22 min without the Victoria line",
    "+11 min38 min without the Victoria line (best)",
    "No other way within your limitsB: without the Victoria line",
  ]);
  expect(compare(false)).toEqual(["No trains", "No trains", "No trains"]);
  // Going home, judge it by when you leave work, here near the end at 22:30.
  known.set(ids[0]!, { workplaces: [workplace(without(null, Infinity))], edgeMins: 1350 });
  expect(compare(true, "evening")[0]).toBe("Not certainwithout the Victoria line");
  panel.dispose();
});
