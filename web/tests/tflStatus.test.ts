// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_TFL_STATUS_URL,
  TflStatusPoller,
  buildTflStatusSnapshot,
  classifyTflSeverity,
  fetchTflStatus,
  formatStatusTime,
  matchLineLiveStatus,
  parseTflStatusResponse,
  resolveCanonicalTflLineName,
  resolveTflStatusUrl,
  summarizeDisruptionReason,
  type LineLiveStatus,
  type TflStatusSnapshot,
} from "../src/ui/tflStatus";
import { createMapNotices } from "../src/ui/mapNotices";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("classifyTflSeverity", () => {
  it("maps TfL Unified API numeric severity codes to good, minor, and severe", () => {
    for (const code of [10, 18, 19]) {
      expect(classifyTflSeverity(code), `code ${code}`).toBe("good");
    }
    for (const code of [0, 7, 8, 9, 12, 13, 14, 15, 17]) {
      expect(classifyTflSeverity(code), `code ${code}`).toBe("minor");
    }
    for (const code of [1, 2, 3, 4, 5, 6, 11, 16, 20]) {
      expect(classifyTflSeverity(code), `code ${code}`).toBe("severe");
    }

    // Unknown codes fall back using description or threshold.
    expect(classifyTflSeverity(99, "Good Service")).toBe("good");
    expect(classifyTflSeverity(99, "Part Suspended")).toBe("severe");
    expect(classifyTflSeverity(-1, "Delays")).toBe("minor");
  });
});

describe("parseTflStatusResponse", () => {
  it("returns an empty array for non-arrays and malformed entries", () => {
    expect(parseTflStatusResponse(null)).toEqual([]);
    expect(parseTflStatusResponse(undefined)).toEqual([]);
    expect(parseTflStatusResponse({})).toEqual([]);
    expect(parseTflStatusResponse("Good Service")).toEqual([]);
    expect(
      parseTflStatusResponse([
        null,
        123,
        [],
        { id: "bad-no-statuses", name: "Northern", modeName: "tube" },
        {
          id: "bad-empty-statuses",
          name: "Victoria",
          modeName: "tube",
          lineStatuses: [],
        },
        {
          id: "bad-code",
          name: "Central",
          modeName: "tube",
          lineStatuses: [{ statusSeverity: "10" }],
        },
        {
          id: "bus-38",
          name: "38",
          modeName: "bus",
          lineStatuses: [{ statusSeverity: 10 }],
        },
      ]),
    ).toEqual([]);
  });

  it("extracts worst severity per line, official colours, and sorts disrupted lines first", () => {
    const parsed = parseTflStatusResponse([
      {
        id: "victoria",
        name: "Victoria",
        modeName: "tube",
        lineStatuses: [
          {
            statusSeverity: 10,
            statusSeverityDescription: "Good Service",
          },
        ],
      },
      {
        id: "northern",
        name: "Northern",
        modeName: "tube",
        lineStatuses: [
          {
            statusSeverity: 10,
            statusSeverityDescription: "Good Service",
          },
          {
            statusSeverity: 9,
            statusSeverityDescription: "Minor Delays",
            reason: "Northern Line: Minor delays on Bank branch.",
          },
          {
            statusSeverity: 6,
            statusSeverityDescription: "Severe Delays",
            reason:
              "Northern Line: Severe delays between Camden Town and Edgware due to signal failure.",
          },
        ],
      },
      {
        id: "dlr",
        name: "DLR",
        modeName: "dlr",
        lineStatuses: [
          {
            statusSeverity: 9,
            statusSeverityDescription: "Minor Delays",
            reason: "DLR: Minor delays between Bank and Lewisham.",
          },
        ],
      },
      {
        id: "hammersmith-city",
        name: "Hammersmith & City",
        modeName: "tube",
        lineStatuses: [
          {
            statusSeverity: 3,
            statusSeverityDescription: "Part Suspended",
            reason: "No service between Baker Street and Barking.",
          },
          {
            statusSeverity: 6,
            statusSeverityDescription: "Severe Delays",
            reason: "Severe delays on rest of line.",
          },
        ],
      },
      {
        id: "waterloo-city",
        name: "Waterloo & City",
        modeName: "tube",
        lineStatuses: [
          {
            statusSeverity: 18,
            statusSeverityDescription: "No Issues",
          },
        ],
      },
    ]);

    expect(parsed.map((line) => line.lineName)).toEqual([
      "Hammersmith & City",
      "Northern",
      "DLR",
      "Victoria",
      "Waterloo & City",
    ]);

    expect(parsed[0]).toMatchObject({
      lineName: "Hammersmith & City",
      mode: "tube",
      color: "#F3A9BB",
      severity: "severe",
      severityCode: 3,
      statusDescription: "Part Suspended",
      reason: "No service between Baker Street and Barking.",
    });

    expect(parsed[1]).toMatchObject({
      lineName: "Northern",
      mode: "tube",
      color: "#000000",
      severity: "severe",
      severityCode: 6,
      statusDescription: "Severe Delays",
    });

    expect(parsed[2]).toMatchObject({
      lineName: "DLR",
      mode: "dlr",
      color: "#00A4A7",
      severity: "minor",
      severityCode: 9,
      statusDescription: "Minor Delays",
    });

    expect(parsed[3]).toMatchObject({
      lineName: "Victoria",
      color: "#0098D4",
      severity: "good",
      severityCode: 10,
    });
    expect(parsed[3]?.reason).toBeUndefined();

    expect(parsed[4]).toMatchObject({
      lineName: "Waterloo & City",
      color: "#95CDBA",
      severity: "good",
      severityCode: 18,
    });
  });

  it("deduplicates duplicate canonical lines keeping the worse status", () => {
    const parsed = parseTflStatusResponse([
      {
        id: "central",
        name: "Central",
        modeName: "tube",
        lineStatuses: [
          { statusSeverity: 10, statusSeverityDescription: "Good Service" },
        ],
      },
      {
        id: "central-dup",
        name: "Central line",
        modeName: "tube",
        lineStatuses: [
          {
            statusSeverity: 9,
            statusSeverityDescription: "Minor Delays",
            reason: "Central Line: Train cancellation.",
          },
        ],
      },
    ]);

    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.severity).toBe("minor");
    expect(parsed[0]?.statusDescription).toBe("Minor Delays");
  });
});

describe("canonical line matching and helpers", () => {
  const sampleStatuses: ReadonlyMap<string, LineLiveStatus> =
    buildTflStatusSnapshot(
      parseTflStatusResponse([
        {
          id: "northern",
          name: "Northern",
          modeName: "tube",
          lineStatuses: [
            { statusSeverity: 6, statusSeverityDescription: "Severe Delays" },
          ],
        },
        {
          id: "dlr",
          name: "DLR",
          modeName: "dlr",
          lineStatuses: [
            { statusSeverity: 9, statusSeverityDescription: "Minor Delays" },
          ],
        },
        {
          id: "hammersmith-city",
          name: "Hammersmith & City",
          modeName: "tube",
          lineStatuses: [
            { statusSeverity: 3, statusSeverityDescription: "Part Suspended" },
          ],
        },
        {
          id: "waterloo-city",
          name: "Waterloo & City",
          modeName: "tube",
          lineStatuses: [
            { statusSeverity: 20, statusSeverityDescription: "Service Closed" },
          ],
        },
        {
          id: "bakerloo",
          name: "Bakerloo",
          modeName: "tube",
          lineStatuses: [
            { statusSeverity: 10, statusSeverityDescription: "Good Service" },
          ],
        },
      ]),
    ).byLine;

  it("matches route names robustly across Tube and DLR formats", () => {
    expect(
      resolveCanonicalTflLineName("Northern line to Golders Green", "tube"),
    ).toBe("Northern");
    expect(resolveCanonicalTflLineName("DLR to Bank", "dlr")).toBe("DLR");
    expect(
      resolveCanonicalTflLineName("Hammersmith & City line to Barking", "tube"),
    ).toBe("Hammersmith & City");
    expect(
      resolveCanonicalTflLineName("Hammersmith and City", "tube"),
    ).toBe("Hammersmith & City");
    expect(
      resolveCanonicalTflLineName("Waterloo & City line to Bank", "tube"),
    ).toBe("Waterloo & City");
    expect(resolveCanonicalTflLineName("Waterloo and City", "tube")).toBe(
      "Waterloo & City",
    );
    expect(resolveCanonicalTflLineName("DLR to Stratford", "dlr")).toBe("DLR");

    // Destination station names must not hijack line matching.
    expect(
      matchLineLiveStatus("Bakerloo line to Waterloo", "tube", sampleStatuses)
        ?.lineName,
    ).toBe("Bakerloo");
    expect(
      matchLineLiveStatus(
        "Northern line to Golders Green",
        "tube",
        sampleStatuses,
      )?.statusDescription,
    ).toBe("Severe Delays");
    expect(
      matchLineLiveStatus("DLR to Bank", "dlr", sampleStatuses)
        ?.statusDescription,
    ).toBe("Minor Delays");
  });

  it("never matches National Rail, Bus, or unrecognised Underground routes", () => {
    expect(
      matchLineLiveStatus("Northern Rail to Leeds", "national_rail", sampleStatuses),
    ).toBeNull();
    expect(
      matchLineLiveStatus("Northern Express", "bus", sampleStatuses),
    ).toBeNull();
    expect(
      matchLineLiveStatus("Night Underground Shuttle", "tube", sampleStatuses),
    ).toBeNull();
    expect(matchLineLiveStatus("Northern", undefined, sampleStatuses)).toBeNull();
    expect(matchLineLiveStatus("", "tube", sampleStatuses)).toBeNull();
  });

  it("strips redundant line prefixes and truncates long disruption reasons", () => {
    expect(
      summarizeDisruptionReason(
        "Northern Line:   Minor delays between Camden Town and Edgware.",
        "Northern",
      ),
    ).toBe("Minor delays between Camden Town and Edgware.");

    const longReason =
      "Severe delays across the entire line due to an earlier signal failure at Kennington causing knock-on congestion across both branches throughout the morning peak.";
    const summary = summarizeDisruptionReason(longReason, "Northern", 80);
    expect(summary.length).toBeLessThanOrEqual(80);
    expect(summary.endsWith("...")).toBe(true);
  });

  it("formats HH:MM timestamps and resolves default or explicit URLs", () => {
    expect(formatStatusTime(new Date(2026, 5, 1, 8, 5))).toBe("08:05");
    expect(formatStatusTime(new Date(2026, 5, 1, 17, 42))).toBe("17:42");
    expect(resolveTflStatusUrl()).toBe(DEFAULT_TFL_STATUS_URL);
    expect(resolveTflStatusUrl("https://proxy.example.com/tfl")).toBe(
      "https://proxy.example.com/tfl",
    );
  });
});

describe("fetchTflStatus and TflStatusPoller", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("resolves VITE_TFL_STATUS_URL and falls back to the default URL when blank", async () => {
    vi.stubEnv("VITE_TFL_STATUS_URL", "https://proxy.example.test/tfl");
    expect(resolveTflStatusUrl()).toBe("https://proxy.example.test/tfl");
    expect(resolveTflStatusUrl("https://override.example.test/tfl")).toBe(
      "https://override.example.test/tfl",
    );

    const fetchMock = vi.fn(async () =>
      jsonResponse([
        {
          id: "victoria",
          name: "Victoria",
          modeName: "tube",
          lineStatuses: [
            { statusSeverity: 10, statusSeverityDescription: "Good Service" },
          ],
        },
      ]),
    );
    const snapshot = await fetchTflStatus({
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(snapshot).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      "https://proxy.example.test/tfl",
      expect.objectContaining({
        signal: expect.any(AbortSignal),
      }),
    );

    vi.stubEnv("VITE_TFL_STATUS_URL", "   ");
    expect(resolveTflStatusUrl()).toBe(DEFAULT_TFL_STATUS_URL);
  });

  it("fetches and parses live status and degrades silently on errors, 500, bad JSON, or timeout", async () => {
    const okFetch = vi.fn(async () =>
      jsonResponse([
        {
          id: "victoria",
          name: "Victoria",
          modeName: "tube",
          lineStatuses: [
            { statusSeverity: 10, statusSeverityDescription: "Good Service" },
          ],
        },
        {
          id: "dlr",
          name: "DLR",
          modeName: "dlr",
          lineStatuses: [
            {
              statusSeverity: 9,
              statusSeverityDescription: "Minor Delays",
              reason: "DLR: Minor delays.",
            },
          ],
        },
      ]),
    );

    const snapshot = await fetchTflStatus({
      fetchImpl: okFetch as unknown as typeof fetch,
      now: () => Date.UTC(2026, 5, 1, 9, 15),
    });
    expect(snapshot).not.toBeNull();
    expect(snapshot?.lines).toHaveLength(2);
    expect(snapshot?.disruptedCount).toBe(1);
    expect(snapshot?.worstSeverity).toBe("minor");
    expect(okFetch).toHaveBeenCalledWith(
      DEFAULT_TFL_STATUS_URL,
      expect.objectContaining({
        signal: expect.any(AbortSignal),
      }),
    );

    // HTTP 500 / 429
    expect(
      await fetchTflStatus({
        fetchImpl: vi.fn(async () =>
          jsonResponse({ message: "error" }, 500),
        ) as unknown as typeof fetch,
      }),
    ).toBeNull();

    // Malformed JSON
    expect(
      await fetchTflStatus({
        fetchImpl: vi.fn(
          async () => new Response("{not-json", { status: 200 }),
        ) as unknown as typeof fetch,
      }),
    ).toBeNull();

    // Network failure
    expect(
      await fetchTflStatus({
        fetchImpl: vi.fn(async () => {
          throw new TypeError("Failed to fetch");
        }) as unknown as typeof fetch,
      }),
    ).toBeNull();

    // Timeout aborts via AbortController
    vi.useFakeTimers();
    let observedAbort = false;
    const stalledFetch = vi.fn(
      (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            observedAbort = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
    );
    const pending = fetchTflStatus({
      fetchImpl: stalledFetch as unknown as typeof fetch,
      timeoutMs: 5000,
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toBeNull();
    expect(observedAbort).toBe(true);
  });

  it("polls at most every 5 minutes only while document is visible and cleans up on dispose", async () => {
    vi.useFakeTimers();
    let visibilityState: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibilityState,
    });

    let currentNow = Date.UTC(2026, 5, 1, 9, 0);
    const fetchMock = vi.fn(async () =>
      jsonResponse([
        {
          id: "victoria",
          name: "Victoria",
          modeName: "tube",
          lineStatuses: [
            { statusSeverity: 10, statusSeverityDescription: "Good Service" },
          ],
        },
      ]),
    );
    const updates: Array<number | null> = [];
    const loadingEvents: boolean[] = [];

    const poller = new TflStatusPoller({
      fetchImpl: fetchMock as unknown as typeof fetch,
      refreshIntervalMs: 300_000,
      now: () => currentNow,
      onUpdate: (snap) => updates.push(snap ? snap.lines.length : null),
      onLoadingChange: (loading) => loadingEvents.push(loading),
    });

    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(updates).toEqual([1]);
    expect(loadingEvents).toEqual([true, false]);

    // While hidden, 5-minute interval ticks must not fetch.
    visibilityState = "hidden";
    currentNow += 300_000;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Becoming visible after >= 5 minutes triggers a single catch-up refresh.
    visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Rapid visibility flips within < 5 minutes do not re-fetch.
    visibilityState = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    currentNow += 60_000;
    visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // After another 5 minutes while visible, background interval refreshes.
    currentNow += 300_000;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Dispose stops future ticks and ignores visibility changes.
    poller.dispose();
    currentNow += 600_000;
    await vi.advanceTimersByTimeAsync(600_000);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("emits null via onUpdate when a later refresh fails so callers clear stale status", async () => {
    let shouldFail = false;
    const fetchMock = vi.fn(async () => {
      if (shouldFail) {
        return jsonResponse({ message: "upstream failure" }, 500);
      }
      return jsonResponse([
        {
          id: "northern",
          name: "Northern",
          modeName: "tube",
          lineStatuses: [
            { statusSeverity: 6, statusSeverityDescription: "Severe Delays" },
          ],
        },
      ]);
    });
    const snapshots: Array<number | null> = [];
    const poller = new TflStatusPoller({
      fetchImpl: fetchMock as unknown as typeof fetch,
      onUpdate: (snap) => snapshots.push(snap ? snap.lines.length : null),
    });

    await poller.refresh();
    expect(snapshots).toEqual([1]);

    shouldFail = true;
    await poller.refresh();
    expect(snapshots).toEqual([1, null]);

    poller.dispose();
  });

  it("reschedules cleanly after manual refresh, tolerates timer jitter, and uses remaining interval on visibility return", async () => {
    vi.useFakeTimers();
    let visibilityState: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibilityState,
    });

    let currentNow = Date.UTC(2026, 5, 1, 10, 0);
    const fetchMock = vi.fn(async () =>
      jsonResponse([
        {
          id: "victoria",
          name: "Victoria",
          modeName: "tube",
          lineStatuses: [
            { statusSeverity: 10, statusSeverityDescription: "Good Service" },
          ],
        },
      ]),
    );

    const poller = new TflStatusPoller({
      fetchImpl: fetchMock as unknown as typeof fetch,
      refreshIntervalMs: 300_000,
      now: () => currentNow,
      onUpdate: () => {},
    });

    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Minor wall-clock jitter (299_999ms elapsed when 300_000ms timer fires) must not skip the poll.
    currentNow += 299_999;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Manual refresh at +120_000ms resets the cadence to 300_000ms after the manual refresh.
    currentNow += 120_000;
    await vi.advanceTimersByTimeAsync(120_000);
    await poller.refresh();
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // At +180_000ms (where the old timer would have fired), no extra poll runs.
    currentNow += 180_000;
    await vi.advanceTimersByTimeAsync(180_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // At +300_000ms after manual refresh (another +120_000ms), the next poll runs on time.
    currentNow += 120_000;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // Hiding then returning after 60_000ms schedules for the remaining 240_000ms.
    visibilityState = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    currentNow += 60_000;
    await vi.advanceTimersByTimeAsync(60_000);
    visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(239_999);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    currentNow += 240_000;
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(5);

    poller.dispose();
  });
});

describe("TflStatusControl", () => {
  type Control = ReturnType<typeof createControl>;
  const controls: Control[] = [];

  function createControl(host: HTMLElement, onRefresh: () => void) {
    const notices = createMapNotices(host, { onOpen: vi.fn(), onRefresh });
    return {
      setLoading: notices.setLoading,
      dispose: notices.dispose,
      update(status: TflStatusSnapshot | null, suppressed = false): void {
        notices.update({
          notices: [],
          news: [],
          gap: { label: "Tube only", detail: "No trains." },
          status,
          isStatusHidden: suppressed,
        });
      },
    };
  }

  function mountControl(onRefresh = vi.fn()): {
    host: HTMLDivElement;
    control: Control;
    root: HTMLDivElement;
    toggleBtn: HTMLButtonElement;
    popover: HTMLDivElement;
    refreshBtn: HTMLButtonElement;
    onRefresh: ReturnType<typeof vi.fn>;
  } {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const control = createControl(host, onRefresh);
    controls.push(control);
    return {
      host,
      control,
      root: host.querySelector<HTMLDivElement>(".tfl-status")!,
      toggleBtn: host.querySelector<HTMLButtonElement>(".tfl-status__toggle")!,
      popover: host.querySelector<HTMLDivElement>(".tfl-status__popover")!,
      refreshBtn: host.querySelector<HTMLButtonElement>(
        ".tfl-status__refresh",
      )!,
      onRefresh,
    };
  }

  afterEach(() => {
    while (controls.length > 0) {
      controls.pop()!.dispose();
    }
    document.body.innerHTML = "";
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("renders All good and disrupted pill states, popover rows, timestamp, and Refresh", () => {
    const { control, root, toggleBtn, popover, refreshBtn, onRefresh } =
      mountControl();
    expect(root.hidden).toBe(true);

    const allGood = buildTflStatusSnapshot(
      parseTflStatusResponse([
        {
          id: "victoria",
          name: "Victoria",
          modeName: "tube",
          lineStatuses: [
            { statusSeverity: 10, statusSeverityDescription: "Good Service" },
          ],
        },
      ]),
      new Date(2026, 5, 1, 9, 5),
    );
    control.update(allGood);
    expect(root.hidden).toBe(false);
    expect(toggleBtn.textContent).toBe("TfL Live: All good");
    expect(
      root.querySelector(".tfl-status__dot--good"),
    ).not.toBeNull();
    expect(root.querySelector(".tfl-status__updated")?.textContent).toBe(
      "Updated 09:05",
    );

    const disrupted = buildTflStatusSnapshot(
      parseTflStatusResponse([
        {
          id: "northern",
          name: "Northern",
          modeName: "tube",
          lineStatuses: [
            {
              statusSeverity: 6,
              statusSeverityDescription: "Severe Delays",
              reason: "Northern Line: Signal failure at Camden Town.",
            },
          ],
        },
        {
          id: "dlr",
          name: "DLR",
          modeName: "dlr",
          lineStatuses: [
            {
              statusSeverity: 9,
              statusSeverityDescription: "Minor Delays",
              reason: "DLR: Minor delays between Bank and Lewisham.",
            },
          ],
        },
        {
          id: "victoria",
          name: "Victoria",
          modeName: "tube",
          lineStatuses: [
            { statusSeverity: 10, statusSeverityDescription: "Good Service" },
          ],
        },
      ]),
      new Date(2026, 5, 1, 9, 12),
    );
    control.update(disrupted);
    expect(toggleBtn.textContent).toBe("TfL Live: 2 disrupted");
    expect(root.querySelector(".tfl-status__dot--severe")).not.toBeNull();
    expect(root.querySelector(".tfl-status__updated")?.textContent).toBe(
      "Updated 09:12",
    );

    toggleBtn.click();
    expect(popover.hidden).toBe(false);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");

    const disruptedList = popover.querySelector<HTMLUListElement>(
      "ul.tfl-status__disrupted-list",
    );
    expect(disruptedList).not.toBeNull();
    expect(disruptedList?.getAttribute("aria-label")).toBe("Disrupted lines");

    const cards = Array.from(
      popover.querySelectorAll<HTMLLIElement>(".tfl-status__disrupted-card"),
    );
    expect(cards).toHaveLength(2);
    expect(cards[0]?.textContent).toContain("Northern");
    expect(cards[0]?.textContent).toContain("Severe Delays");
    expect(cards[0]?.style.borderLeftColor).toBe("rgb(0, 0, 0)");
    expect(cards[0]?.querySelector(".tfl-status__reason")?.textContent).toBe(
      "Signal failure at Camden Town.",
    );
    expect(
      (cards[0]?.querySelector(".tfl-status__reason") as HTMLElement)?.title,
    ).toBe("Northern Line: Signal failure at Camden Town.");
    expect(cards[1]?.textContent).toContain("DLR");
    expect(cards[1]?.textContent).toContain("Minor Delays");
    expect(cards[1]?.style.borderLeftColor).toBe("rgb(0, 164, 167)");

    const goodSection = popover.querySelector(".tfl-status__good-section");
    expect(
      goodSection?.classList.contains("tfl-status__good-section--all-good"),
    ).toBe(false);
    const goodHeading = popover.querySelector(".tfl-status__good-heading");
    expect(goodHeading?.textContent).toBe("Running well (1)");
    const goodChipsList = popover.querySelector<HTMLUListElement>(
      "ul.tfl-status__good-chips",
    );
    expect(goodChipsList).not.toBeNull();
    expect(goodChipsList?.getAttribute("aria-labelledby")).toBe(goodHeading?.id);

    const goodChips = Array.from(
      popover.querySelectorAll<HTMLLIElement>(".tfl-status__good-chip"),
    );
    expect(goodChips).toHaveLength(1);
    expect(goodChips[0]?.textContent).toBe("Victoria");
    expect(goodChips[0]?.title).toBe("Victoria: Good Service");
    const goodDot = goodChips[0]?.querySelector<HTMLElement>(
      ".tfl-status__good-dot",
    );
    expect(goodDot?.style.backgroundColor).toBe("rgb(0, 152, 212)");
    expect(goodDot?.getAttribute("aria-hidden")).toBe("true");
    expect(
      disruptedList!.compareDocumentPosition(goodChipsList!) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeGreaterThan(0);

    refreshBtn.focus();
    refreshBtn.click();
    expect(onRefresh).toHaveBeenCalledTimes(1);

    control.setLoading(true);
    expect(refreshBtn.disabled).toBe(false);
    expect(refreshBtn.getAttribute("aria-disabled")).toBe("true");
    expect(refreshBtn.textContent).toBe("Refreshing...");
    expect(document.activeElement).toBe(refreshBtn);
    refreshBtn.click();
    expect(onRefresh).toHaveBeenCalledTimes(1);

    // Clicks stay ignored for 30 seconds after a load.
    vi.useFakeTimers();
    control.setLoading(false);
    expect(refreshBtn.textContent).toBe("Refresh");
    expect(refreshBtn.title).toContain("30 seconds");
    vi.advanceTimersByTime(29_999);
    refreshBtn.click();
    expect(onRefresh).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    expect(refreshBtn.disabled).toBe(false);
    expect(refreshBtn.getAttribute("aria-disabled")).toBe("false");
    expect(refreshBtn.title).toBe("");
    expect(document.activeElement).toBe(refreshBtn);
    refreshBtn.click();
    expect(onRefresh).toHaveBeenCalledTimes(2);
  });

  it("clears the Refresh cooldown timer on dispose", () => {
    vi.useFakeTimers();
    const { control } = mountControl();
    const timersBefore = vi.getTimerCount();
    control.setLoading(true);
    control.setLoading(false);
    expect(vi.getTimerCount()).toBe(timersBefore + 1);
    control.dispose();
    expect(vi.getTimerCount()).toBe(timersBefore);
  });

  it("closes on Escape restoring focus to pill without bubbling, and closes on outside click", () => {
    const windowEscape = vi.fn();
    window.addEventListener("keydown", windowEscape);

    try {
      const { control, toggleBtn, popover, refreshBtn } = mountControl();
      const snapshot = buildTflStatusSnapshot(
        parseTflStatusResponse([
          {
            id: "dlr",
            name: "DLR",
            modeName: "dlr",
            lineStatuses: [
              {
                statusSeverity: 9,
                statusSeverityDescription: "Minor Delays",
              },
            ],
          },
        ]),
      );
      control.update(snapshot);

      // Re-applying the same snapshot skips rebuilding disrupted cards.
      const initialCard = popover.querySelector(".tfl-status__disrupted-card");
      expect(initialCard).not.toBeNull();
      control.update(snapshot);
      expect(popover.querySelector(".tfl-status__disrupted-card")).toBe(
        initialCard,
      );

      toggleBtn.click();
      expect(popover.hidden).toBe(false);
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");

      // Inside click keeps popover open.
      popover.click();
      expect(popover.hidden).toBe(false);

      // Escape from inside popover closes it and restores focus to pill.
      refreshBtn.focus();
      refreshBtn.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
      expect(popover.hidden).toBe(true);
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(toggleBtn);
      expect(windowEscape).not.toHaveBeenCalled();

      // Outside click closes an open popover.
      toggleBtn.click();
      expect(popover.hidden).toBe(false);
      document.body.click();
      expect(popover.hidden).toBe(true);
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");

      // Suppression hides pill and closes popover; clearing restores it without rebuilding rows.
      toggleBtn.click();
      expect(popover.hidden).toBe(false);
      control.update(snapshot, true);
      expect(popover.hidden).toBe(true);
      expect(toggleBtn.closest<HTMLElement>(".tfl-status")?.hidden).toBe(true);
      control.update(snapshot, false);
      expect(toggleBtn.closest<HTMLElement>(".tfl-status")?.hidden).toBe(false);
      expect(popover.hidden).toBe(true);
      expect(popover.querySelector(".tfl-status__disrupted-card")).toBe(
        initialCard,
      );
    } finally {
      window.removeEventListener("keydown", windowEscape);
    }
  });

  it("keeps its box open and its focus through a new answer, and closes when TfL fails", () => {
    const { control, root, toggleBtn, popover, refreshBtn } = mountControl();
    const answer = (severity: number, hour: number) =>
      buildTflStatusSnapshot(
        parseTflStatusResponse([
          {
            name: "Victoria",
            modeName: "tube",
            lineStatuses: [{ statusSeverity: severity }],
          },
        ]),
        new Date(2026, 5, 1, hour),
      );
    control.update(answer(9, 9));
    toggleBtn.click();
    refreshBtn.focus();

    control.update(answer(10, 10));
    expect(popover.hidden).toBe(false);
    expect(popover.textContent).toContain("Updated 10:00");
    expect(popover.textContent).toContain("All lines running well (1)");
    expect(
      popover.querySelector<HTMLLIElement>(".tfl-status__good-chip")?.title,
    ).toBe("Victoria: Good Service");
    expect(document.activeElement).toBe(refreshBtn);

    control.update(null);
    expect(root.hidden).toBe(true);
    expect(popover.hidden).toBe(true);

    // The next answer shows only the pill.
    control.update(answer(10, 11));
    expect(root.hidden).toBe(false);
    expect(popover.hidden).toBe(true);
  });

  it("opens one box at a time, and returns a lost focus to TfL's pill alone", () => {
    const { host, control, toggleBtn, popover } = mountControl();
    control.update(buildTflStatusSnapshot([]));
    const find = (part: string) =>
      host.querySelector<HTMLElement>(`.coverage-badge__${part}`)!;
    const pressEscape = () =>
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );

    toggleBtn.click();
    find("toggle").click();
    expect(popover.hidden).toBe(true);
    expect(find("popover").hidden).toBe(false);
    pressEscape();
    expect(find("popover").hidden).toBe(true);
    expect(document.activeElement).toBe(document.body);

    find("toggle").click();
    toggleBtn.click();
    expect(find("popover").hidden).toBe(true);
    expect(popover.hidden).toBe(false);
    pressEscape();
    expect(popover.hidden).toBe(true);
    expect(document.activeElement).toBe(toggleBtn);
  });

  it("renders all-good state with no disrupted list and all lines in the good chip strip", () => {
    const { control, toggleBtn, popover } = mountControl();
    const allGood = buildTflStatusSnapshot(
      parseTflStatusResponse([
        {
          id: "central",
          name: "Central",
          modeName: "tube",
          lineStatuses: [
            { statusSeverity: 10, statusSeverityDescription: "Good Service" },
          ],
        },
        {
          id: "victoria",
          name: "Victoria",
          modeName: "tube",
          lineStatuses: [
            { statusSeverity: 18, statusSeverityDescription: "No Issues" },
          ],
        },
        {
          id: "dlr",
          name: "DLR",
          modeName: "dlr",
          lineStatuses: [
            { statusSeverity: 10, statusSeverityDescription: "Good Service" },
          ],
        },
      ]),
      new Date(2026, 5, 1, 8, 30),
    );
    control.update(allGood);
    toggleBtn.click();

    expect(popover.querySelector(".tfl-status__disrupted-list")).toBeNull();
    expect(popover.querySelector(".tfl-status__disrupted-card")).toBeNull();
    expect(
      popover
        .querySelector(".tfl-status__good-section")
        ?.classList.contains("tfl-status__good-section--all-good"),
    ).toBe(true);
    expect(popover.querySelector(".tfl-status__good-heading")?.textContent).toBe(
      "All lines running well (3)",
    );
    const chips = Array.from(
      popover.querySelectorAll<HTMLLIElement>(".tfl-status__good-chip"),
    );
    expect(chips.map((chip) => chip.textContent)).toEqual([
      "Central",
      "DLR",
      "Victoria",
    ]);
    expect(chips.map((chip) => chip.title)).toEqual([
      "Central: Good Service",
      "DLR: Good Service",
      "Victoria: No Issues",
    ]);
  });

  it("renders all-disrupted state without a Running well section and preserves severity order", () => {
    const { control, toggleBtn, popover } = mountControl();
    const allDisrupted = buildTflStatusSnapshot(
      parseTflStatusResponse([
        {
          id: "district",
          name: "District",
          modeName: "tube",
          lineStatuses: [
            {
              statusSeverity: 9,
              statusSeverityDescription: "Minor Delays",
            },
          ],
        },
        {
          id: "central",
          name: "Central",
          modeName: "tube",
          lineStatuses: [
            {
              statusSeverity: 3,
              statusSeverityDescription: "Part Suspended",
              reason: "Central Line: No service between White City and Ealing Broadway.",
            },
          ],
        },
      ]),
      new Date(2026, 5, 1, 18, 45),
    );
    control.update(allDisrupted);
    toggleBtn.click();

    expect(popover.querySelector(".tfl-status__good-section")).toBeNull();
    expect(popover.querySelector(".tfl-status__good-heading")).toBeNull();
    expect(popover.querySelector(".tfl-status__good-chips")).toBeNull();

    const cards = Array.from(
      popover.querySelectorAll<HTMLLIElement>(".tfl-status__disrupted-card"),
    );
    expect(cards).toHaveLength(2);
    expect(cards[0]?.classList.contains("tfl-status__disrupted-card--severe")).toBe(
      true,
    );
    expect(cards[0]?.style.borderLeftColor).toBe("rgb(227, 32, 23)");
    expect(cards[0]?.querySelector(".tfl-status__line-name")?.textContent).toBe(
      "Central",
    );
    expect(cards[0]?.querySelector(".tfl-status__badge")?.textContent).toBe(
      "Part Suspended",
    );
    expect(cards[0]?.querySelector(".tfl-status__reason")?.textContent).toBe(
      "No service between White City and Ealing Broadway.",
    );

    expect(cards[1]?.classList.contains("tfl-status__disrupted-card--minor")).toBe(
      true,
    );
    expect(cards[1]?.style.borderLeftColor).toBe("rgb(0, 120, 42)");
    expect(cards[1]?.querySelector(".tfl-status__line-name")?.textContent).toBe(
      "District",
    );
    expect(cards[1]?.querySelector(".tfl-status__badge")?.textContent).toBe(
      "Minor Delays",
    );
    expect(cards[1]?.querySelector(".tfl-status__reason")).toBeNull();
  });
});
