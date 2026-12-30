// @vitest-environment jsdom
import { cellToLatLng, latLngToCell } from "h3-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LocationSearch,
  buildLocalPlaces,
  matchLocalPlaces,
  searchPlaces,
  type SearchPlace,
} from "../src/ui/search";
import type { HexCommuteCell } from "../src/worker/types";

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => body,
  } as Response;
}

describe("searchPlaces", () => {
  const localPlaces = buildLocalPlaces();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("matches preset office hubs synchronously without network calls", () => {
    const soho = matchLocalPlaces("Soho", localPlaces);
    expect(soho[0]).toMatchObject({
      label: "Soho / Mayfair",
      hubId: "soho_mayfair",
      source: "hub",
    });

    const bank = matchLocalPlaces("Bank", localPlaces);
    expect(bank[0]).toMatchObject({
      label: "Bank",
      hubId: "bank_monument",
      source: "hub",
    });

    const kingsCross = matchLocalPlaces("kings cross", localPlaces);
    expect(kingsCross[0]).toMatchObject({
      label: "King's Cross",
      hubId: "kings_cross",
    });

    // Only the 6 core employment hubs are built as hub presets; local station
    // search matches stations from cells carrying nearestStationId/nearestStationName
    // (or routed bestStationId/bestStationName when nearestStation* is absent).
    const hubIds = localPlaces
      .filter((place) => place.source === "hub")
      .map((place) => place.hubId);
    expect(hubIds).toEqual([
      "bank_monument",
      "liverpool_street",
      "soho_mayfair",
      "canary_wharf",
      "kings_cross",
      "victoria",
    ]);

    const withStations = buildLocalPlaces([
      {
        h3Index: latLngToCell(51.5203, -0.1053, 9),
        scheduledMins: 15,
        p50Mins: 16,
        p90Mins: 19,
        satLateMins: 22,
        medianRentGbp: 2500,
        medianPriceKGbp: 700,
        bestStationId: "farringdon",
        bestStationName: "Farringdon",
        walkMins: 1,
      },
    ]);
    const farringdon = matchLocalPlaces("Farringdon", withStations);
    expect(farringdon[0]).toMatchObject({
      id: "station:farringdon",
      label: "Farringdon",
      source: "station",
    });
    expect(farringdon[0]?.hubId).toBeUndefined();
  });

  it("resolves a full UK postcode via postcodes.io", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toBe(
        "https://api.postcodes.io/postcodes/SE15%204QN",
      );
      return jsonResponse({
        status: 200,
        result: {
          postcode: "SE15 4QN",
          longitude: -0.0688,
          latitude: 51.4712,
          admin_ward: "Peckham",
          admin_district: "Southwark",
        },
      });
    });

    const results = await searchPlaces(
      "se15 4qn",
      localPlaces,
      fetchMock as typeof fetch,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(results).toEqual([
      {
        id: "postcode:SE15 4QN",
        label: "SE15 4QN",
        subtitle: "Peckham, Southwark",
        lng: -0.0688,
        lat: 51.4712,
        source: "postcode",
      },
    ]);
  });

  it("resolves a UK outward code via postcodes.io", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toBe("https://api.postcodes.io/outcodes/E14");
      return jsonResponse({
        status: 200,
        result: {
          outcode: "E14",
          longitude: -0.0172,
          latitude: 51.5074,
          admin_district: ["Tower Hamlets"],
        },
      });
    });

    const results = await searchPlaces(
      "e14",
      localPlaces,
      fetchMock as typeof fetch,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(results).toEqual([
      {
        id: "outcode:E14",
        label: "E14",
        subtitle: "Tower Hamlets",
        lng: -0.0172,
        lat: 51.5074,
        source: "outcode",
      },
    ]);
  });

  it("falls back from postcodes.io 404 to Photon for outcode-shaped landmarks like O2", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://api.postcodes.io/outcodes/O2") {
        return jsonResponse({ status: 404, error: "Outcode not found" }, false, 404);
      }
      expect(url).toBe(
        "https://photon.komoot.io/api/?q=O2&lat=51.509&lon=-0.118&bbox=-1.0,51.0,0.7,52.0&limit=5",
      );
      return jsonResponse({
        type: "FeatureCollection",
        features: [
          {
            geometry: { type: "Point", coordinates: [0.0032, 51.503] },
            properties: {
              osm_id: 909,
              name: "The O2",
              district: "Greenwich",
              city: "London",
            },
          },
        ],
      });
    });

    const results = await searchPlaces(
      "O2",
      localPlaces,
      fetchMock as typeof fetch,
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(results).toEqual([
      {
        id: "area:909",
        label: "The O2",
        subtitle: "Greenwich, London",
        lng: 0.0032,
        lat: 51.503,
        source: "area",
      },
    ]);
  });

  it("indexes live WASM nearestStation and coLocatedStations by entrance time invariantly across workplaces and skips bus clusters", () => {
    const farAngelHex = latLngToCell(51.536, -0.109, 9);
    const closeAngelHex = latLngToCell(51.5322, -0.1058, 9);
    const tieHexA = latLngToCell(51.5416, -0.0042, 9);
    const tieHexB = latLngToCell(51.5425, -0.0031, 9);
    const expectedTieHex = tieHexA < tieHexB ? tieHexA : tieHexB;
    const busHex = latLngToCell(51.5461, -0.0751, 9);

    // The closer Angel hex has a LONGER workplace commute than the farther hex
    // and a different routed bestStationId; buildLocalPlaces must still prefer
    // nearestStation* and pick the closer entrance hex.
    const workplaceACells: HexCommuteCell[] = [
      {
        h3Index: farAngelHex,
        scheduledMins: 18,
        p50Mins: 20,
        p90Mins: 24,
        satLateMins: 26,
        medianRentGbp: 2400,
        medianPriceKGbp: 680,
        bestStationId: "stn-other",
        bestStationName: "Other Station",
        walkMins: 1,
        nearestStationId: "stn-angel",
        nearestStationName: "Angel",
        nearestStationMins: 9,
      },
      {
        h3Index: closeAngelHex,
        scheduledMins: 35,
        p50Mins: 38,
        p90Mins: 44,
        satLateMins: 46,
        medianRentGbp: 2500,
        medianPriceKGbp: 700,
        nearestStationId: "stn-angel",
        nearestStationName: "Angel",
        nearestStationMins: 2,
        coLocatedStations: [
          { id: "stn-colocated", name: "Angel Annex", mins: 2 },
        ],
      },
      {
        h3Index: tieHexB,
        scheduledMins: 15,
        p50Mins: 17,
        p90Mins: 20,
        satLateMins: 22,
        medianRentGbp: 2100,
        medianPriceKGbp: 520,
        nearestStationId: "stn-stratford",
        nearestStationName: "Stratford",
        nearestStationMins: 4,
      },
      {
        h3Index: tieHexA,
        scheduledMins: 40,
        p50Mins: 42,
        p90Mins: 48,
        satLateMins: 50,
        medianRentGbp: 2100,
        medianPriceKGbp: 520,
        nearestStationId: "stn-stratford",
        nearestStationName: "Stratford",
        nearestStationMins: 4,
      },
      {
        h3Index: busHex,
        scheduledMins: 24,
        p50Mins: 26,
        p90Mins: 32,
        satLateMins: 34,
        medianRentGbp: 2200,
        medianPriceKGbp: 590,
        nearestStationId: "bus-dalston",
        nearestStationName: "Dalston Junction (Bus)",
        nearestStationMins: 1,
      },
    ];

    // Reversing workplace commutes and cell ordering leaves station coords identical.
    const workplaceBCells: HexCommuteCell[] = [...workplaceACells]
      .reverse()
      .map((cell) => ({
        ...cell,
        scheduledMins: cell.h3Index === closeAngelHex ? 12 : 45,
        p50Mins: cell.h3Index === closeAngelHex ? 14 : 48,
        p90Mins: cell.h3Index === closeAngelHex ? 17 : 54,
        satLateMins: cell.h3Index === closeAngelHex ? 19 : 56,
      }));

    const placesA = buildLocalPlaces(workplaceACells);
    const placesB = buildLocalPlaces(workplaceBCells);

    const angelA = matchLocalPlaces("Angel", placesA);
    const angelB = matchLocalPlaces("Angel", placesB);
    const [expectedLat, expectedLng] = cellToLatLng(closeAngelHex);
    expect(angelA[0]).toEqual({
      id: "station:stn-angel",
      label: "Angel",
      subtitle: "Station",
      lat: expectedLat,
      lng: expectedLng,
      source: "station",
    });
    expect(angelB[0]).toEqual(angelA[0]);

    const colocated = matchLocalPlaces("Angel Annex", placesA);
    expect(colocated[0]).toEqual({
      id: "station:stn-colocated",
      label: "Angel Annex",
      subtitle: "Station",
      lat: expectedLat,
      lng: expectedLng,
      source: "station",
    });

    const stratfordA = matchLocalPlaces("Stratford", placesA);
    const stratfordB = matchLocalPlaces("Stratford", placesB);
    const [tieLat, tieLng] = cellToLatLng(expectedTieHex);
    expect(stratfordA[0]).toMatchObject({
      id: "station:stn-stratford",
      label: "Stratford",
      source: "station",
      lat: tieLat,
      lng: tieLng,
    });
    expect(stratfordB[0]).toEqual(stratfordA[0]);

    expect(
      placesA.some((place) => place.label.includes("Dalston Junction")),
    ).toBe(false);
    expect(placesA.some((place) => place.id === "station:stn-other")).toBe(
      false,
    );
  });

  it("deduplicates stations in buildLocalPlaces using the minimum walkMins cell", () => {
    const farHex = latLngToCell(51.455, -0.118, 9);
    const closestHex = latLngToCell(51.4627, -0.1145, 9);
    const midHex = latLngToCell(51.459, -0.112, 9);

    const makeCell = (h3Index: string, walkMins: number): HexCommuteCell => ({
      h3Index,
      scheduledMins: 22,
      p50Mins: 24,
      p90Mins: 29,
      satLateMins: 31,
      medianRentGbp: 2000,
      medianPriceKGbp: 500,
      bestStationId: "stn-brixton",
      bestStationName: "Brixton",
      walkMins,
    });

    const places = buildLocalPlaces([
      makeCell(farHex, 14),
      makeCell(closestHex, 3),
      makeCell(midHex, 9),
    ]);

    const brixtonMatches = places.filter((place) => place.label === "Brixton");
    expect(brixtonMatches).toHaveLength(1);
    const [expectedLat, expectedLng] = cellToLatLng(closestHex);
    expect(brixtonMatches[0]).toMatchObject({
      id: "station:stn-brixton",
      label: "Brixton",
      source: "station",
      lat: expectedLat,
      lng: expectedLng,
    });
  });

  it("skips direct-walk cells without bestStationId in buildLocalPlaces", () => {
    const directWalkHex = latLngToCell(51.522, -0.095, 9);
    const stationHex = latLngToCell(51.4627, -0.1145, 9);

    const places = buildLocalPlaces([
      {
        h3Index: directWalkHex,
        scheduledMins: 8,
        p50Mins: 8,
        p90Mins: 8,
        satLateMins: 8,
        medianRentGbp: 2400,
        medianPriceKGbp: 650,
        bestStationId: undefined,
        bestStationName: "Pinned location (51.522, -0.095)",
        walkMins: 8,
      },
      {
        h3Index: stationHex,
        scheduledMins: 22,
        p50Mins: 24,
        p90Mins: 29,
        satLateMins: 31,
        medianRentGbp: 2000,
        medianPriceKGbp: 500,
        bestStationId: "stn-brixton",
        bestStationName: "Brixton",
        walkMins: 3,
      },
    ]);

    expect(
      places.some(
        (place) => place.label === "Pinned location (51.522, -0.095)",
      ),
    ).toBe(false);
    expect(places.some((place) => place.id === "station:stn-brixton")).toBe(
      true,
    );
  });

  it("resolves London neighbourhoods via Photon and filters out-of-London results", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toBe(
        "https://photon.komoot.io/api/?q=Peckham&lat=51.509&lon=-0.118&bbox=-1.0,51.0,0.7,52.0&limit=5",
      );
      return jsonResponse({
        type: "FeatureCollection",
        features: [
          {
            geometry: { type: "Point", coordinates: [-0.069, 51.473] },
            properties: {
              osm_id: 101,
              name: "Peckham",
              district: "London Borough of Southwark",
              city: "London",
            },
          },
          {
            geometry: { type: "Point", coordinates: [-2.2426, 53.4808] },
            properties: {
              osm_id: 202,
              name: "Peckham Street",
              city: "Manchester",
            },
          },
          {
            geometry: { type: "Point", coordinates: [0.85, 51.5] },
            properties: {
              osm_id: 303,
              name: "Too Far East",
              city: "Essex",
            },
          },
          {
            geometry: { type: "Point", coordinates: [-0.1, 50.82] },
            properties: {
              osm_id: 404,
              name: "Brighton",
              city: "Brighton",
            },
          },
        ],
      });
    });

    const results = await searchPlaces(
      "Peckham",
      localPlaces,
      fetchMock as typeof fetch,
    );

    expect(results).toEqual([
      {
        id: "area:101",
        label: "Peckham",
        subtitle: "London Borough of Southwark, London",
        lng: -0.069,
        lat: 51.473,
        source: "area",
      },
    ]);
  });

  it("deduplicates near-identical Photon matches against local hubs", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        type: "FeatureCollection",
        features: [
          {
            geometry: { type: "Point", coordinates: [-0.0885, 51.5134] },
            properties: { osm_id: 1, name: "Bank", city: "London" },
          },
          {
            geometry: { type: "Point", coordinates: [-0.11, 51.501] },
            properties: { osm_id: 2, name: "Bankside", city: "London" },
          },
        ],
      }),
    );

    const results = await searchPlaces(
      "Bank",
      localPlaces,
      fetchMock as typeof fetch,
    );

    expect(results.map((place) => place.label)).toEqual(["Bank", "Bankside"]);
    expect(results[0]?.source).toBe("hub");
    expect(results[1]?.source).toBe("area");
  });

  it("falls back cleanly to local matches on network or HTTP errors", async () => {
    const offlineFetch = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    const offlineResults = await searchPlaces(
      "Soho",
      localPlaces,
      offlineFetch as typeof fetch,
    );
    expect(offlineResults).toHaveLength(1);
    expect(offlineResults[0]?.label).toBe("Soho / Mayfair");

    const errorFetch = vi.fn(async () => jsonResponse({}, false, 503));
    const httpErrResults = await searchPlaces(
      "Bank",
      localPlaces,
      errorFetch as typeof fetch,
    );
    expect(httpErrResults).toHaveLength(1);
    expect(httpErrResults[0]?.label).toBe("Bank");
  });

  it("handles already-aborted signals and AbortError cleanly without throwing", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const fetchNeverCalled = vi.fn();

    const skipped = await searchPlaces(
      "Bank",
      localPlaces,
      fetchNeverCalled as typeof fetch,
      preAborted.signal,
    );
    expect(fetchNeverCalled).not.toHaveBeenCalled();
    expect(skipped[0]?.label).toBe("Bank");

    const liveController = new AbortController();
    const abortingFetch = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        expect(init?.signal).toBe(liveController.signal);
        throw new DOMException("Aborted", "AbortError");
      },
    );

    const aborted = await searchPlaces(
      "Soho",
      localPlaces,
      abortingFetch as typeof fetch,
      liveController.signal,
    );
    expect(abortingFetch).toHaveBeenCalledTimes(1);
    expect(aborted[0]?.label).toBe("Soho / Mayfair");
  });
});

describe("LocationSearch UI", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("debounces remote calls, aborts stale requests, and supports keyboard navigation", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const resolvers: Array<(res: Response) => void> = [];

    const fetchMock = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.signal) signals.push(init.signal);
        return new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        });
      },
    );

    const onInspectPlace = vi.fn((_place: SearchPlace) => {});
    const onSetWorkplace = vi.fn((_slot: "A" | "B", _place: SearchPlace) => {});

    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = new LocationSearch(
      host,
      { onInspectPlace, onSetWorkplace },
      { debounceMs: 220, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(
      'input[aria-label="Search location"]',
    )!;
    expect(input.type).toBe("text");
    expect(input.enterKeyHint).toBe("search");
    expect(input.placeholder).toBe("Search postcode, station or area...");

    // Instant local match appears before debounce fires.
    input.value = "Ba";
    input.dispatchEvent(new Event("input"));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(host.querySelectorAll(".search-result")).toHaveLength(1);
    expect(host.querySelector(".search-result__label")?.textContent).toBe(
      "Bank",
    );

    // First remote request starts after debounce, then gets aborted by a newer query.
    vi.advanceTimersByTime(220);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);

    input.value = "Peckham";
    input.dispatchEvent(new Event("input"));
    expect(signals[0]?.aborted).toBe(true);
    expect(host.querySelector(".search-status")?.textContent).toContain(
      "Searching",
    );

    vi.advanceTimersByTime(220);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    resolvers[1]!(
      jsonResponse({
        type: "FeatureCollection",
        features: [
          {
            geometry: { type: "Point", coordinates: [-0.069, 51.473] },
            properties: { osm_id: 1, name: "Peckham", city: "London" },
          },
          {
            geometry: { type: "Point", coordinates: [-0.07, 51.47] },
            properties: { osm_id: 2, name: "Peckham Rye", city: "London" },
          },
        ],
      }),
    );
    await vi.waitFor(() => {
      expect(host.querySelectorAll(".search-result")).toHaveLength(2);
    });

    const items = host.querySelectorAll(".search-result");
    expect(items).toHaveLength(2);
    expect(items[0]?.classList.contains("is-active")).toBe(true);

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" }));
    expect(
      host.querySelectorAll(".search-result")[1]?.classList.contains(
        "is-active",
      ),
    ).toBe(true);

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(onInspectPlace).toHaveBeenCalledWith(
      expect.objectContaining({ label: "Peckham Rye" }),
    );
    expect(host.querySelector<HTMLElement>(".search-results")!.hidden).toBe(
      true,
    );

    // Couple mode swaps "Set workplace" for "Office A" and "Office B".
    search.updateContext({ coupleMode: true });
    input.value = "Soho";
    input.dispatchEvent(new Event("input"));
    const actions = [
      ...host.querySelectorAll<HTMLButtonElement>(".search-result__action"),
    ].map((btn) => btn.textContent);
    expect(actions).toEqual(["Office A", "Office B"]);

    host
      .querySelectorAll<HTMLButtonElement>(".search-result__action")[1]!
      .click();
    expect(onSetWorkplace).toHaveBeenCalledWith(
      "B",
      expect.objectContaining({ label: "Soho / Mayfair" }),
    );

    search.dispose();
  });

  it("shows a clear empty status message when nothing matches", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () =>
      jsonResponse({ type: "FeatureCollection", features: [] }),
    );
    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = new LocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { debounceMs: 50, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    input.value = "zzznomatch";
    input.dispatchEvent(new Event("input"));
    await vi.advanceTimersByTimeAsync(50);

    expect(host.querySelector(".search-status")?.textContent).toBe(
      "No matching London locations found.",
    );

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(host.querySelector<HTMLElement>(".search-results")!.hidden).toBe(
      true,
    );

    search.dispose();
  });

  it("cancels pending timers and in-flight fetches on Escape and keeps results hidden", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const resolvers: Array<(res: Response) => void> = [];
    const fetchMock = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.signal) signals.push(init.signal);
        return new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        });
      },
    );

    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = new LocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { debounceMs: 220, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    const resultsList = host.querySelector<HTMLElement>(".search-results")!;

    // Escape during debounce cancels the scheduled fetch.
    input.value = "Peckham";
    input.dispatchEvent(new Event("input"));
    expect(resultsList.hidden).toBe(false);
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(resultsList.hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(220);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(resultsList.hidden).toBe(true);

    // Escape while fetch is in-flight aborts the request and ignores late resolution.
    input.value = "Brixton";
    input.dispatchEvent(new Event("input"));
    vi.advanceTimersByTime(220);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(signals[0]?.aborted).toBe(true);
    expect(resultsList.hidden).toBe(true);

    resolvers[0]!(
      jsonResponse({
        type: "FeatureCollection",
        features: [
          {
            geometry: { type: "Point", coordinates: [-0.1145, 51.4613] },
            properties: { osm_id: 10, name: "Brixton", city: "London" },
          },
        ],
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(resultsList.hidden).toBe(true);

    search.dispose();
  });

  it("cancels pending timers and in-flight fetches on outside click and keeps results hidden", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const resolvers: Array<(res: Response) => void> = [];
    const fetchMock = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.signal) signals.push(init.signal);
        return new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        });
      },
    );

    const host = document.createElement("div");
    const outside = document.createElement("div");
    document.body.append(host, outside);
    const search = new LocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { debounceMs: 220, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    const resultsList = host.querySelector<HTMLElement>(".search-results")!;

    // Outside pointerdown during debounce cancels the scheduled fetch.
    input.value = "Hackney";
    input.dispatchEvent(new Event("input"));
    expect(resultsList.hidden).toBe(false);
    outside.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(resultsList.hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(220);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(resultsList.hidden).toBe(true);

    // Outside pointerdown while fetch is in-flight aborts the request and ignores late resolution.
    input.value = "Clapham";
    input.dispatchEvent(new Event("input"));
    vi.advanceTimersByTime(220);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);

    outside.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(signals[0]?.aborted).toBe(true);
    expect(resultsList.hidden).toBe(true);

    resolvers[0]!(
      jsonResponse({
        type: "FeatureCollection",
        features: [
          {
            geometry: { type: "Point", coordinates: [-0.138, 51.461] },
            properties: { osm_id: 20, name: "Clapham", city: "London" },
          },
        ],
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(resultsList.hidden).toBe(true);

    search.dispose();
  });

  it("clears input, pending requests, feedback, and dropdown via .search-clear and clear()", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () =>
      jsonResponse({ type: "FeatureCollection", features: [] }),
    );
    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = new LocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { debounceMs: 220, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    const clearBtn = host.querySelector<HTMLButtonElement>(".search-clear")!;
    const resultsList = host.querySelector<HTMLElement>(".search-results")!;
    const feedback = host.querySelector<HTMLElement>(".search-feedback")!;

    expect(clearBtn.hidden).toBe(true);

    input.value = "Peckham";
    input.dispatchEvent(new Event("input"));
    search.setFeedback("No mapped station nearby.");
    expect(clearBtn.hidden).toBe(false);
    expect(resultsList.hidden).toBe(false);
    expect(feedback.hidden).toBe(false);

    clearBtn.click();
    expect(input.value).toBe("");
    expect(clearBtn.hidden).toBe(true);
    expect(resultsList.hidden).toBe(true);
    expect(feedback.hidden).toBe(true);
    expect(document.activeElement).toBe(input);

    await vi.advanceTimersByTimeAsync(220);
    expect(fetchMock).not.toHaveBeenCalled();

    // Direct clear() also resets state cleanly.
    input.value = "Bank";
    input.dispatchEvent(new Event("input"));
    search.setFeedback("Temporary notice");
    search.clear();
    expect(input.value).toBe("");
    expect(clearBtn.hidden).toBe(true);
    expect(resultsList.hidden).toBe(true);
    expect(feedback.hidden).toBe(true);

    search.dispose();
  });

  it("wraps ArrowUp navigation from the first result to the last", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        type: "FeatureCollection",
        features: [
          {
            geometry: { type: "Point", coordinates: [-0.069, 51.473] },
            properties: { osm_id: 1, name: "Peckham", city: "London" },
          },
          {
            geometry: { type: "Point", coordinates: [-0.07, 51.47] },
            properties: { osm_id: 2, name: "Peckham Rye", city: "London" },
          },
          {
            geometry: { type: "Point", coordinates: [-0.065, 51.475] },
            properties: { osm_id: 3, name: "Peckham Park", city: "London" },
          },
        ],
      }),
    );

    const onInspectPlace = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = new LocationSearch(
      host,
      { onInspectPlace, onSetWorkplace: vi.fn() },
      { debounceMs: 100, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    input.value = "Peckham";
    input.dispatchEvent(new Event("input"));
    await vi.advanceTimersByTimeAsync(100);

    expect(
      host.querySelectorAll(".search-result")[0]?.classList.contains(
        "is-active",
      ),
    ).toBe(true);

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp" }));
    expect(
      host.querySelectorAll(".search-result")[2]?.classList.contains(
        "is-active",
      ),
    ).toBe(true);

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp" }));
    expect(
      host.querySelectorAll(".search-result")[1]?.classList.contains(
        "is-active",
      ),
    ).toBe(true);

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(onInspectPlace).toHaveBeenCalledWith(
      expect.objectContaining({ label: "Peckham Rye" }),
    );

    search.dispose();
  });

  it("flushes a pending debounce on Enter when there are no local matches", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        type: "FeatureCollection",
        features: [
          {
            geometry: { type: "Point", coordinates: [-0.069, 51.473] },
            properties: { osm_id: 1, name: "Peckham", city: "London" },
          },
        ],
      }),
    );

    const onInspectPlace = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = new LocationSearch(
      host,
      { onInspectPlace, onSetWorkplace: vi.fn() },
      { debounceMs: 220, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    input.value = "Peckham";
    input.dispatchEvent(new Event("input"));
    expect(fetchMock).not.toHaveBeenCalled();

    // Pressing Enter before the debounce expires triggers remote lookup immediately.
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onInspectPlace).not.toHaveBeenCalled();

    await vi.waitFor(() => {
      expect(host.querySelectorAll(".search-result")).toHaveLength(1);
    });
    expect(host.querySelector(".search-result__label")?.textContent).toBe(
      "Peckham",
    );

    // Advancing past the original debounce window does not fire a duplicate fetch.
    await vi.advanceTimersByTimeAsync(220);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    search.dispose();
  });

  it("re-runs a dismissed pending search when Enter is pressed", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        type: "FeatureCollection",
        features: [
          {
            geometry: { type: "Point", coordinates: [-0.069, 51.473] },
            properties: { osm_id: 1, name: "Peckham", city: "London" },
          },
        ],
      }),
    );

    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = new LocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { debounceMs: 220, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    const resultsList = host.querySelector<HTMLElement>(".search-results")!;

    input.value = "Peckham";
    input.dispatchEvent(new Event("input"));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(resultsList.hidden).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(resultsList.hidden).toBe(false);
    expect(host.querySelector(".search-status")?.textContent).toContain(
      "Searching",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.waitFor(() => {
      expect(host.querySelectorAll(".search-result")).toHaveLength(1);
    });
    expect(host.querySelector(".search-result__label")?.textContent).toBe(
      "Peckham",
    );

    search.dispose();
  });

  it("closes dropdown, returns focus to input, and stops Escape propagation from focused result buttons", () => {
    const windowEscape = vi.fn();
    window.addEventListener("keydown", windowEscape);

    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = new LocationSearch(host, {
      onInspectPlace: vi.fn(),
      onSetWorkplace: vi.fn(),
    });

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    const resultsList = host.querySelector<HTMLElement>(".search-results")!;

    try {
      for (const selector of [
        ".search-result__main",
        ".search-result__action",
      ]) {
        input.value = "Bank";
        input.dispatchEvent(new Event("input"));
        expect(resultsList.hidden).toBe(false);

        const btn = host.querySelector<HTMLButtonElement>(selector)!;
        btn.focus();
        expect(document.activeElement).toBe(btn);

        btn.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
            cancelable: true,
          }),
        );

        expect(resultsList.hidden).toBe(true);
        expect(input.getAttribute("aria-expanded")).toBe("false");
        expect(document.activeElement).toBe(input);
        expect(windowEscape).not.toHaveBeenCalled();
      }

      // Pressing Escape again once the dropdown is closed propagates to window.
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
      expect(windowEscape).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", windowEscape);
      search.dispose();
    }
  });

  it("refreshes open dropdown local matches when updateContext delivers loaded stations without extra fetches", () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () =>
      jsonResponse({ type: "FeatureCollection", features: [] }),
    );
    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = new LocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { debounceMs: 220, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    input.value = "Angel";
    input.dispatchEvent(new Event("input"));
    expect(host.querySelectorAll(".search-result")).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();

    const angelHex = latLngToCell(51.5322, -0.1058, 9);
    const loadedPlaces = buildLocalPlaces([
      {
        h3Index: angelHex,
        scheduledMins: 18,
        p50Mins: 20,
        p90Mins: 24,
        satLateMins: 26,
        medianRentGbp: 2500,
        medianPriceKGbp: 700,
        nearestStationId: "stn-angel",
        nearestStationName: "Angel",
        nearestStationMins: 1,
      },
    ]);

    search.updateContext({ coupleMode: false, localPlaces: loadedPlaces });

    expect(host.querySelectorAll(".search-result")).toHaveLength(1);
    expect(host.querySelector(".search-result__label")?.textContent).toBe(
      "Angel",
    );
    expect(fetchMock).not.toHaveBeenCalled();

    search.dispose();
  });

  it("merges completed remote results with current localPlaces when updateContext lands mid-flight", async () => {
    vi.useFakeTimers();
    let resolveFetch!: (res: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = new LocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { debounceMs: 220, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    input.value = "Angel";
    input.dispatchEvent(new Event("input"));

    // Advance past debounce so the remote fetch is in-flight with the old localPlaces.
    vi.advanceTimersByTime(220);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Stations finish loading while the remote fetch is still pending.
    const angelHex = latLngToCell(51.5322, -0.1058, 9);
    const angelRoadHex = latLngToCell(51.6122, -0.0488, 9);
    const loadedPlaces = buildLocalPlaces([
      {
        h3Index: angelHex,
        scheduledMins: 18,
        p50Mins: 20,
        p90Mins: 24,
        satLateMins: 26,
        medianRentGbp: 2500,
        medianPriceKGbp: 700,
        nearestStationId: "stn-angel",
        nearestStationName: "Angel",
        nearestStationMins: 0,
      },
      {
        h3Index: angelRoadHex,
        scheduledMins: 28,
        p50Mins: 30,
        p90Mins: 35,
        satLateMins: 38,
        medianRentGbp: 1800,
        medianPriceKGbp: 450,
        nearestStationId: "stn-angel-road",
        nearestStationName: "Angel Road",
        nearestStationMins: 0,
      },
    ]);
    search.updateContext({ coupleMode: false, localPlaces: loadedPlaces });

    // Highlight the non-first local row ("Angel Road") before the remote fetch resolves.
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" }));
    const beforeItems = host.querySelectorAll<HTMLLIElement>(".search-result");
    expect(beforeItems).toHaveLength(2);
    expect(beforeItems[1]?.getAttribute("aria-selected")).toBe("true");

    // Remote fetch resolves with a remote feature; local stations and remote row
    // must merge while preserving the highlighted row without refetching.
    resolveFetch(
      jsonResponse({
        type: "FeatureCollection",
        features: [
          {
            geometry: { type: "Point", coordinates: [-0.097, 51.515] },
            properties: {
              osm_id: 201,
              name: "Angel Street",
              city: "London",
            },
          },
        ],
      }),
    );
    await vi.advanceTimersByTimeAsync(0);

    const afterItems = host.querySelectorAll<HTMLLIElement>(".search-result");
    expect(afterItems).toHaveLength(3);
    expect(
      [...afterItems].map(
        (item) => item.querySelector(".search-result__label")?.textContent,
      ),
    ).toEqual(["Angel", "Angel Road", "Angel Street"]);
    expect(afterItems[0]?.getAttribute("aria-selected")).toBe("false");
    expect(afterItems[1]?.getAttribute("aria-selected")).toBe("true");
    expect(afterItems[2]?.getAttribute("aria-selected")).toBe("false");
    expect(input.getAttribute("aria-activedescendant")).toBe("search-option-1");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    search.dispose();
  });

  it("preserves remote rows and the active selection when updateContext prepends matching local stations", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        type: "FeatureCollection",
        features: [
          {
            geometry: { type: "Point", coordinates: [-0.069, 51.473] },
            properties: { osm_id: 101, name: "Peckham", city: "London" },
          },
          {
            geometry: { type: "Point", coordinates: [-0.065, 51.475] },
            properties: { osm_id: 102, name: "Peckham Park", city: "London" },
          },
        ],
      }),
    );

    const onInspectPlace = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = new LocationSearch(
      host,
      { onInspectPlace, onSetWorkplace: vi.fn() },
      { debounceMs: 100, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    input.value = "Peckham";
    input.dispatchEvent(new Event("input"));
    await vi.advanceTimersByTimeAsync(100);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Highlight the second remote result ("Peckham Park") via ArrowDown.
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" }));
    const initialItems = host.querySelectorAll<HTMLLIElement>(".search-result");
    expect(initialItems).toHaveLength(2);
    expect(initialItems[1]?.getAttribute("aria-selected")).toBe("true");

    // New local station matching "Peckham" arrives and shifts remote rows down.
    const peckhamRyeHex = latLngToCell(51.47, -0.069, 9);
    const loadedPlaces = buildLocalPlaces([
      {
        h3Index: peckhamRyeHex,
        scheduledMins: 24,
        p50Mins: 26,
        p90Mins: 31,
        satLateMins: 35,
        medianRentGbp: 2100,
        medianPriceKGbp: 540,
        nearestStationId: "stn-peckham-rye",
        nearestStationName: "Peckham Rye",
        nearestStationMins: 0,
      },
    ]);
    search.updateContext({ coupleMode: false, localPlaces: loadedPlaces });

    const updatedItems = host.querySelectorAll<HTMLLIElement>(".search-result");
    expect(updatedItems).toHaveLength(3);
    expect(
      [...updatedItems].map(
        (item) => item.querySelector(".search-result__label")?.textContent,
      ),
    ).toEqual(["Peckham Rye", "Peckham", "Peckham Park"]);
    expect(updatedItems[0]?.getAttribute("aria-selected")).toBe("false");
    expect(updatedItems[1]?.getAttribute("aria-selected")).toBe("false");
    expect(updatedItems[2]?.getAttribute("aria-selected")).toBe("true");
    expect(input.getAttribute("aria-activedescendant")).toBe("search-option-2");

    // Pressing Enter selects the highlighted remote result with no extra fetch.
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(onInspectPlace).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "area:102",
        label: "Peckham Park",
        source: "area",
      }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);

    search.dispose();
  });

  it("preserves the keyboard highlight when a newly loaded local station replaces the active remote row via dedup", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        type: "FeatureCollection",
        features: [
          {
            geometry: { type: "Point", coordinates: [-0.069, 51.473] },
            properties: { osm_id: 201, name: "Peckham", city: "London" },
          },
          {
            geometry: { type: "Point", coordinates: [-0.0693, 51.4701] },
            properties: { osm_id: 202, name: "Peckham Rye", city: "London" },
          },
        ],
      }),
    );

    const onInspectPlace = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = new LocationSearch(
      host,
      { onInspectPlace, onSetWorkplace: vi.fn() },
      { debounceMs: 100, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    input.value = "Peckham";
    input.dispatchEvent(new Event("input"));
    await vi.advanceTimersByTimeAsync(100);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Highlight the second remote result ("Peckham Rye") via ArrowDown.
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" }));
    const initialItems = host.querySelectorAll<HTMLLIElement>(".search-result");
    expect(initialItems).toHaveLength(2);
    expect(initialItems[1]?.getAttribute("aria-selected")).toBe("true");

    // Local stations arrive: "Peckham Alpha" sorts first and "Peckham Rye"
    // deduplicates the highlighted remote row.
    const peckhamAlphaHex = latLngToCell(51.476, -0.064, 9);
    const peckhamRyeHex = latLngToCell(51.4701, -0.0693, 9);
    const loadedPlaces = buildLocalPlaces([
      {
        h3Index: peckhamAlphaHex,
        scheduledMins: 22,
        p50Mins: 24,
        p90Mins: 29,
        satLateMins: 33,
        medianRentGbp: 2050,
        medianPriceKGbp: 520,
        nearestStationId: "stn-peckham-alpha",
        nearestStationName: "Peckham Alpha",
        nearestStationMins: 0,
      },
      {
        h3Index: peckhamRyeHex,
        scheduledMins: 24,
        p50Mins: 26,
        p90Mins: 31,
        satLateMins: 35,
        medianRentGbp: 2100,
        medianPriceKGbp: 540,
        nearestStationId: "stn-peckham-rye",
        nearestStationName: "Peckham Rye",
        nearestStationMins: 0,
      },
    ]);
    search.updateContext({ coupleMode: false, localPlaces: loadedPlaces });

    const updatedItems = host.querySelectorAll<HTMLLIElement>(".search-result");
    expect(updatedItems).toHaveLength(3);
    expect(
      [...updatedItems].map(
        (item) => item.querySelector(".search-result__label")?.textContent,
      ),
    ).toEqual(["Peckham Alpha", "Peckham Rye", "Peckham"]);
    expect(updatedItems[0]?.getAttribute("aria-selected")).toBe("false");
    expect(updatedItems[1]?.getAttribute("aria-selected")).toBe("true");
    expect(updatedItems[2]?.getAttribute("aria-selected")).toBe("false");
    expect(input.getAttribute("aria-activedescendant")).toBe("search-option-1");

    // Pressing Enter inspects the local "Peckham Rye" station row.
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(onInspectPlace).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "station:stn-peckham-rye",
        label: "Peckham Rye",
        source: "station",
      }),
    );

    search.dispose();
  });

  it("preserves keyboard focus on matching result buttons across updateContext and falls back to input when the result disappears", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = new LocationSearch(host, {
      onInspectPlace: vi.fn(),
      onSetWorkplace: vi.fn(),
    });

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    input.value = "Bank";
    input.dispatchEvent(new Event("input"));

    const initialWorkplaceBtn = host.querySelector<HTMLButtonElement>(
      ".search-result__action",
    )!;
    initialWorkplaceBtn.focus();
    expect(document.activeElement).toBe(initialWorkplaceBtn);

    // Refresh localPlaces with an additional matching station; focus must stay on Bank's workplace button.
    const banksideHex = latLngToCell(51.507, -0.097, 9);
    const updatedPlaces = buildLocalPlaces([
      {
        h3Index: banksideHex,
        scheduledMins: 14,
        p50Mins: 16,
        p90Mins: 20,
        satLateMins: 22,
        medianRentGbp: 2900,
        medianPriceKGbp: 820,
        nearestStationId: "stn-bankside",
        nearestStationName: "Bankside",
        nearestStationMins: 0,
      },
    ]);
    search.updateContext({ coupleMode: false, localPlaces: updatedPlaces });

    const bankRow = [...host.querySelectorAll<HTMLLIElement>(".search-result")].find(
      (row) => row.querySelector(".search-result__label")?.textContent === "Bank",
    )!;
    const updatedBankWorkplaceBtn = bankRow.querySelector<HTMLButtonElement>(
      ".search-result__action",
    )!;
    expect(document.activeElement).toBe(updatedBankWorkplaceBtn);
    expect(document.activeElement).not.toBe(document.body);

    // Focus Bank's main inspect button, refresh localPlaces with a new array,
    // and assert focus moves to the rebuilt main button (not the workplace button).
    const bankMainBtn = bankRow.querySelector<HTMLButtonElement>(
      ".search-result__main",
    )!;
    bankMainBtn.focus();
    expect(document.activeElement).toBe(bankMainBtn);

    search.updateContext({
      coupleMode: false,
      localPlaces: [...updatedPlaces],
    });

    const refreshedBankRow = [
      ...host.querySelectorAll<HTMLLIElement>(".search-result"),
    ].find(
      (row) => row.querySelector(".search-result__label")?.textContent === "Bank",
    )!;
    const refreshedBankMainBtn = refreshedBankRow.querySelector<HTMLButtonElement>(
      ".search-result__main",
    )!;
    const refreshedBankWorkplaceBtn =
      refreshedBankRow.querySelector<HTMLButtonElement>(
        ".search-result__action",
      )!;
    expect(refreshedBankMainBtn).not.toBe(bankMainBtn);
    expect(document.activeElement).toBe(refreshedBankMainBtn);
    expect(document.activeElement).not.toBe(refreshedBankWorkplaceBtn);

    // Focus the station row, then remove it via updateContext; focus must return to the input.
    const banksideRow = [
      ...host.querySelectorAll<HTMLLIElement>(".search-result"),
    ].find(
      (row) =>
        row.querySelector(".search-result__label")?.textContent === "Bankside",
    )!;
    const banksideInspectBtn = banksideRow.querySelector<HTMLButtonElement>(
      ".search-result__main",
    )!;
    banksideInspectBtn.focus();
    expect(document.activeElement).toBe(banksideInspectBtn);

    search.updateContext({ coupleMode: false, localPlaces: buildLocalPlaces([]) });
    expect(document.activeElement).toBe(input);

    // When the focused station is the only result and disappears (empty list),
    // focus must also return to the input.
    const angelHex = latLngToCell(51.5322, -0.1058, 9);
    const angelPlaces = buildLocalPlaces([
      {
        h3Index: angelHex,
        scheduledMins: 18,
        p50Mins: 20,
        p90Mins: 24,
        satLateMins: 26,
        medianRentGbp: 2500,
        medianPriceKGbp: 700,
        nearestStationId: "stn-angel",
        nearestStationName: "Angel",
        nearestStationMins: 0,
      },
    ]);
    search.updateContext({ coupleMode: false, localPlaces: angelPlaces });
    input.value = "Angel";
    input.dispatchEvent(new Event("input"));

    const angelRows = host.querySelectorAll<HTMLLIElement>(".search-result");
    expect(angelRows).toHaveLength(1);
    const angelInspectBtn = angelRows[0]!.querySelector<HTMLButtonElement>(
      ".search-result__main",
    )!;
    angelInspectBtn.focus();
    expect(document.activeElement).toBe(angelInspectBtn);

    search.updateContext({ coupleMode: false, localPlaces: buildLocalPlaces([]) });
    expect(host.querySelectorAll(".search-result")).toHaveLength(0);
    expect(document.activeElement).toBe(input);

    search.dispose();
  });

  it("refreshes closed dropdown results on updateContext so refocusing shows newly loaded stations", () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () =>
      jsonResponse({ type: "FeatureCollection", features: [] }),
    );
    const host = document.createElement("div");
    const outside = document.createElement("div");
    document.body.append(host, outside);
    const search = new LocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { debounceMs: 220, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    const resultsList = host.querySelector<HTMLElement>(".search-results")!;
    input.value = "Angel";
    input.dispatchEvent(new Event("input"));
    expect(resultsList.hidden).toBe(false);
    expect(host.querySelectorAll(".search-result")).toHaveLength(0);

    // Dismiss the dropdown via an outside click while stations are still loading.
    outside.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(resultsList.hidden).toBe(true);

    const angelHex = latLngToCell(51.5322, -0.1058, 9);
    const loadedPlaces = buildLocalPlaces([
      {
        h3Index: angelHex,
        scheduledMins: 18,
        p50Mins: 20,
        p90Mins: 24,
        satLateMins: 26,
        medianRentGbp: 2500,
        medianPriceKGbp: 700,
        nearestStationId: "stn-angel",
        nearestStationName: "Angel",
        nearestStationMins: 0,
      },
    ]);
    search.updateContext({ coupleMode: false, localPlaces: loadedPlaces });
    expect(resultsList.hidden).toBe(true);

    // Refocusing the input immediately opens the dropdown with the loaded station.
    input.focus();
    expect(resultsList.hidden).toBe(false);
    expect(host.querySelectorAll(".search-result")).toHaveLength(1);
    expect(host.querySelector(".search-result__label")?.textContent).toBe(
      "Angel",
    );
    expect(fetchMock).not.toHaveBeenCalled();

    search.dispose();
  });
});
