// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { showLastTrain } from "../src/ui/lastTrainLine";
import { chooseLastTrain } from "../src/worker/lastTrains";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import type { RemoteSnapshotBundle } from "../src/worker/snapshotClient";
import type { LastTrainSearch, WorkerResponse } from "../src/worker/types";
import type { WasmRouterBindings } from "../src/worker/wasmEngine";
import { readGoldenTimetable } from "./goldenTimetable";

const at = (time: string) => {
  const [hours, mins] = time.split(":").map(Number);
  // A night runs from the evening to 04:00.
  return (hours! < 12 ? hours! + 24 : hours!) * 60 + mins!;
};
/** List journeys from the last to the first, as the engine does. */
const night = (...journeys: [string, number][]) =>
  journeys.reverse().flatMap(([leave, mins]) => [at(leave), at(leave) + mins]);

afterEach(() => vi.unstubAllGlobals());

describe("choosing the last train home", () => {
  it("takes the last one on an ordinary night", () => {
    const times = night(["22:30", 40], ["23:30", 45], ["00:34", 50]);
    expect(chooseLastTrain(times)).toEqual({ leaveMins: at("00:34") });
    expect(chooseLastTrain([])).toBeUndefined();
  });

  it("skips one that takes over half an hour longer than usual", () => {
    const start: [string, number][] = [["23:00", 33], ["23:30", 33], ["00:13", 33]];
    const last = (mins: number) => chooseLastTrain(night(...start, ["00:20", mins]));
    expect(last(63)).toEqual({ leaveMins: at("00:20") });
    expect(last(64)).toEqual({ leaveMins: at("00:13") });
  });

  it("never waits for the first trains of the morning", () => {
    const morning: [string, number][] = [["03:10", 30], ["03:20", 30]];
    const times = night(["23:30", 30], ["00:30", 30], ...morning);
    expect(chooseLastTrain(times)).toEqual({ leaveMins: at("00:30") });
    expect(chooseLastTrain(night(...morning))).toBeUndefined();
  });

  it("recognises trains that run all night", () => {
    const hourly = night(["23:40", 40], ["00:40", 40], ["01:35", 40], ["02:40", 40]);
    expect(chooseLastTrain(hourly)).toEqual({
      leaveMins: at("02:40"),
      nightGapMins: 65,
    });
  });
});

describe("the last train line", () => {
  const show = (...[train, workplace]: [Parameters<typeof showLastTrain>[1], string?]) => {
    const line = document.createElement("p");
    showLastTrain(line, train, workplace);
    return line;
  };

  it("rounds down and writes times after midnight as people say them", () => {
    const line = show({ leaveMins: at("00:39") });
    expect(line.textContent).toBe(
      "Last weeknight train home: leave by about 00:35",
    );
    const note = line.querySelector(".figure-info")!.getAttribute("aria-description");
    for (const text of [
      "skips a last journey that takes over 30 minutes longer than usual",
      "one weeknight's timetable",
      "Engineering work can make the real last train earlier or later",
      "check before you travel",
      "Buses aren't counted, and night buses may run later",
    ]) {
      expect(note).toContain(text);
    }
    expect(line.textContent + note!).not.toMatch(/Saturday/);
  });

  it("names the first of two workplaces, and says when trains run all night", () => {
    expect(show({ leaveMins: at("23:42") }, "Bank").textContent).toBe(
      "Last weeknight train home from Bank: leave by about 23:40",
    );
    expect(show({ leaveMins: at("02:40"), nightGapMins: 57 }).textContent).toBe(
      "Weeknight trains home run all night, up to 60 min apart",
    );
  });

  it("shows nothing when no time is known", () => {
    const line = show(undefined);
    expect(line.hidden).toBe(true);
    expect(line.textContent).toBe("");
  });
});

describe("finding last trains in the worker", () => {
  // Victoria, somewhere to live near King's Cross, somewhere with no trains,
  // and somewhere too far to walk to work, but near the same station.
  const [office, home, remote, sameStation] = [
    "89194ad1683ffff",
    "89195da6807ffff",
    "89195da6837ffff",
    "89195da680fffff",
  ] as const;
  const search: LastTrainSearch = {
    pin: { label: "Victoria", hubId: "victoria", lat: 51.4952, lng: -0.1439, officeWalkMins: 5 },
    accessMode: "walk",
    maxAccessMins: 30,
    maxChanges: 2,
    includeHighSpeed: true,
  };

  async function setUp({ hasLateTrains = true, canRead = true } = {}) {
    const journeys_home = vi.fn(() => Uint16Array.from(night(["23:30", 40], ["00:34", 40])));
    const fetchFile = vi.fn(async (_url: string) => new Response((await readGoldenTimetable()) as BodyInit));
    vi.stubGlobal("fetch", fetchFile);
    const messages: WorkerResponse[] = [];
    const walks = {
      header: { numStations: 2 },
      hexH3Indices: [office, home, remote, sameStation],
      stationEdgeOffsets: Uint32Array.of(0, 1, 5),
      edgeHexIds: Uint16Array.of(3, 0, 1, 2, 3),
      edgeWalkMins: Uint8Array.of(29, 29, 8, 31, 5),
    };
    const names = ["Victoria", "King's Cross St. Pancras"];
    const handle = createRouterWorkerHandler({
      postMessage: (message) => messages.push(message),
      loadSnapshots: async () =>
        ({
          timetableBytes: new Uint8Array(36),
          walks,
          rents: { header: { numHexes: 0 }, hexH3Indices: [] },
          manifest: { modes: [], coverageNote: "", stations: 2, hexes: 4, builtAtUtc: "2026-12-30T00:00:00Z", ...(hasLateTrains && { hasLateTrains }) },
        }) as unknown as RemoteSnapshotBundle,
      importWasm: async () =>
        ({
          default: async () => undefined,
          WasmRouter: {
            from_snapshots: () => ({
              num_stops: () => 2,
              num_hexes: () => 4,
              stop_name: (stop: number) => names[stop],
              has_cycles: () => false,
              hex_h3_indices_for_access: () =>
                walks.hexH3Indices.map((h3) => BigInt(`0x${h3}`)),
            }),
          },
          ...(canRead && {
            LateTrains: class {
              public readonly journeys_home = journeys_home;
            },
          }),
        }) as unknown as WasmRouterBindings,
    });
    const config = { snapshotBaseUrl: "https://r2.example.test/v1/" };
    await handle({ type: "INIT", requestId: 1, config });
    const ask = async (h3Indexes: string[], change: Partial<LastTrainSearch> = {}) => {
      await handle({
        type: "LAST_TRAINS",
        requestId: 2,
        h3Indexes,
        search: { ...search, ...change },
      });
      return messages.at(-1);
    };
    return { ask, fetchFile, journeys_home, ready: messages[0] };
  }

  it("downloads the late trains once, when first asked", async () => {
    const { ask, fetchFile, journeys_home, ready } = await setUp();
    expect(ready).toMatchObject({ engineSource: "wasm", hasLateTrains: true });
    expect(fetchFile).not.toHaveBeenCalled();
    // Allow five minutes to walk from the office to the station.
    const lastTrains = { [home]: { leaveMins: at("00:29") } };
    expect(await ask([home])).toMatchObject({ type: "LAST_TRAINS_RESULT", lastTrains });
    expect(journeys_home).toHaveBeenLastCalledWith(Uint16Array.of(1), 0, 4, 2);
    const downloads = fetchFile.mock.calls.length;
    expect(fetchFile.mock.calls.map(([url]) => url)).toContain(
      "https://r2.example.test/v1/timetable_late.bin",
    );
    await ask([home], { maxChanges: null });
    expect(journeys_home).toHaveBeenLastCalledWith(Uint16Array.of(1), 0, 4, undefined);
    expect(fetchFile).toHaveBeenCalledTimes(downloads);
  });

  it("gives no time near work, or too far from any station", async () => {
    const { ask, journeys_home } = await setUp();
    expect(await ask([office, remote, sameStation])).toMatchObject({
      lastTrains: { [office]: undefined, [remote]: undefined, [sameStation]: undefined },
    });
    expect(journeys_home).not.toHaveBeenCalled();
    await ask([remote], { maxAccessMins: 31 });
    expect(journeys_home).toHaveBeenCalledOnce();
  });

  it("tries the download again after a failure", async () => {
    const { ask, fetchFile } = await setUp();
    fetchFile.mockImplementation(async () => new Response("", { status: 503 }));
    expect(await ask([home])).toMatchObject({ type: "ERROR", requestId: 2 });
    fetchFile.mockImplementation(async () => new Response((await readGoldenTimetable()) as BodyInit));
    expect(await ask([home])).toMatchObject({ type: "LAST_TRAINS_RESULT" });
  });

  it.each([{ hasLateTrains: false }, { canRead: false }])(
    "offers nothing with older data or an older engine: %o",
    async (older) => {
      const { ready } = await setUp(older);
      expect(ready).toMatchObject({ engineSource: "wasm" });
      expect(ready).not.toHaveProperty("hasLateTrains");
    },
  );
});
